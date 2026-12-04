import { signInternalHeaders, verifyInternalHeaders } from '@vkshop/auth';
import {
  applyMigrations,
  exportShardSnapshot,
  verifyAndRestoreSnapshot,
  type BackupSnapshot,
} from '@vkshop/database';
import {
  AppError,
  OFFICIAL_CLOUDFLARE_FREE_LIMITS,
  STRICT_D1_MAX_DATABASES_PER_ACCOUNT,
  STRICT_R2_BUCKET_CAP_BYTES,
  getIstDateKeys,
  okEnvelope,
  selectHealthyWorkerNode,
  type ShardDomain,
  type WorkerClusterNode,
} from '@vkshop/shared';
import { Hono, type Context } from 'hono';
import { syncCatalogToR2Snapshot } from '../../catalog-service/src/r2-catalog.ts';
import { publishRealtimeEvent } from '../../notification-service/src/index.ts';
import type { GatewayVariables, VkshopEnv } from '../../gateway/src/env.ts';
import { getFreeTierCountersSnapshot, unwrapD1 } from '../../gateway/src/free-tier-guard.ts';
import { BUNDLED_MIGRATIONS } from '../../gateway/src/generated-migrations.ts';
import { resolveSessionSecret } from '../../gateway/src/session-secret.ts';
import { invalidateFirewallPolicyCache } from './firewall-shield.ts';

export interface ClusterConfig {
  primaryDomain: string;
  autoFailoverEnabled: boolean;
  autoSwitchThresholdPct: number;
  loadBalanceStrategy: 'least_used' | 'priority';
  autoReplicateOnWrite: boolean;
}

const DEFAULT_CLUSTER_CONFIG: ClusterConfig = {
  primaryDomain: '',
  autoFailoverEnabled: true,
  autoSwitchThresholdPct: 85,
  loadBalanceStrategy: 'least_used',
  autoReplicateOnWrite: true,
};

const ROUTE_CACHE = new WeakMap<D1Database, { expiresAt: number; payload: unknown }>();
const CLUSTER_CFG_CACHE = new WeakMap<D1Database, { cfg: ClusterConfig; loadedAt: number }>();
const SELF_ANNOUNCED = new WeakSet<D1Database>();
const LAST_HEARTBEAT_REQ_COUNT = new WeakMap<D1Database, number>();
const IN_FLIGHT_DOMAIN_SYNC = new WeakMap<D1Database, Set<string>>();
const DIRTY_DOMAIN_REQUEUE = new WeakMap<D1Database, Set<string>>();

export interface DeleteTombstone {
  domain: ShardDomain;
  table: string;
  column: string;
  value: string;
  deletedAt?: string;
}

export function getLocalDomainDb(env: VkshopEnv, domain: string): D1Database | null {
  if (domain === 'control') return env.DB_CONTROL;
  if (domain === 'customers') return env.DB_CUSTOMERS;
  if (domain === 'catalog') return env.DB_CATALOG;
  if (domain === 'orders') return env.DB_ORDERS;
  if (domain === 'inventory') return env.DB_INVENTORY;
  if (domain === 'analytics') return env.DB_ANALYTICS;
  return null;
}

export async function listDomainTableNames(db: D1Database): Promise<string[]> {
  const res = await db
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'table'
         AND name NOT LIKE 'sqlite_%'
         AND name NOT LIKE '_cf_%'
         AND name NOT LIKE '_d1_%'
         AND name NOT IN ('migration_versions', 'd1_migrations', 'cluster_sync_log', 'service_health')
       ORDER BY name ASC`
    )
    .all<{ name: string }>();
  return (res.results ?? []).map((r) => r.name).filter((n) => /^[a-z_][a-z0-9_]*$/i.test(n));
}

export async function getClusterConfig(env: VkshopEnv): Promise<ClusterConfig> {
  const rawControl = unwrapD1(env.DB_CONTROL);
  const cached = CLUSTER_CFG_CACHE.get(rawControl);
  if (cached && Date.now() - cached.loadedAt < 60_000) {
    return cached.cfg;
  }
  try {
    const row = await env.DB_CONTROL.prepare(
      "SELECT setting_value_json FROM system_settings WHERE setting_key = 'cluster_config'"
    ).first<{ setting_value_json: string }>();
    const cfg = row?.setting_value_json
      ? { ...DEFAULT_CLUSTER_CONFIG, ...(JSON.parse(row.setting_value_json) as Partial<ClusterConfig>) }
      : { ...DEFAULT_CLUSTER_CONFIG };
    CLUSTER_CFG_CACHE.set(rawControl, { cfg, loadedAt: Date.now() });
    return cfg;
  } catch {
    return { ...DEFAULT_CLUSTER_CONFIG };
  }
}

export async function resolveClusterSecret(env: VkshopEnv): Promise<string> {
  if (typeof env.INTERNAL_SERVICE_SIGNING_SECRET === 'string' && env.INTERNAL_SERVICE_SIGNING_SECRET.trim()) {
    return env.INTERNAL_SERVICE_SIGNING_SECRET.trim();
  }
  if (typeof env.CLUSTER_JOIN_SECRET === 'string' && env.CLUSTER_JOIN_SECRET.trim()) {
    return env.CLUSTER_JOIN_SECRET.trim();
  }
  return (await resolveSessionSecret(env)) || '';
}

async function authorizePeerOrSuperAdmin(
  c: Context<{ Bindings: VkshopEnv; Variables: GatewayVariables }>,
  bodyText = ''
): Promise<{ actorId: string; mode: 'super_admin' | 'cluster_peer' }> {
  const session = c.get('session');
  if (session && session.role === 'super_admin') {
    return { actorId: session.sub, mode: 'super_admin' };
  }

  const secret = await resolveClusterSecret(c.env);
  if (!secret) {
    throw new AppError('Cluster secret not initialized.', 401, 'UNAUTHORIZED');
  }

  const joinHdr = c.req.header('X-VKSHOP-Cluster-Key');
  if (joinHdr && joinHdr === secret) {
    return { actorId: 'cluster-key-peer', mode: 'cluster_peer' };
  }

  const url = new URL(c.req.url);
  const verified = await verifyInternalHeaders({
    secret,
    method: c.req.method,
    path: url.pathname,
    bodyText,
    timestampHeader: c.req.header('X-VKShop-Timestamp') ?? null,
    signatureHeader: c.req.header('X-VKShop-Signature') ?? null,
  });
  if (!verified) {
    throw new AppError('Cluster peer signature or Super Admin session required.', 403, 'CLUSTER_FORBIDDEN');
  }
  return { actorId: 'cluster-hmac-peer', mode: 'cluster_peer' };
}

export interface AnnouncePayload {
  accountName: string;
  cloudflareAccountId: string;
  credentialRef?: string;
  serviceName: string;
  workerEndpoint: string;
  nodeKey?: string;
  clusterRole?: 'hub' | 'peer';
  isPrimaryHub?: boolean;
  priority?: number;
  maxRequestsDaily?: number;
  maxObservabilityDaily?: number;
  requestsToday?: number;
  observabilityEventsToday?: number;
  r2Bucket?: {
    bucketName: string;
    endpointUrl?: string;
    maxCapacityBytes?: number;
    usedBytes?: number;
  };
  d1Databases?: Array<{
    domainName: ShardDomain;
    d1DatabaseId: string;
    bindingName: string;
    priority?: number;
    maxRowsReadDaily?: number;
    maxRowsWrittenDaily?: number;
  }>;
}

/**
 * Idempotently connects ANY deployed Cloudflare Worker, its Cloudflare Account,
 * its 1 R2 bucket (<= 9.5 GB), and its local D1 databases (<= 10/account) into the unified cluster pool.
 */
export async function upsertClusterNode(
  env: VkshopEnv,
  payload: AnnouncePayload
): Promise<{ nodeId: string; accountUuid: string; bucketId: string | null; d1Count: number }> {
  const { dayKey } = getIstDateKeys();
  const cleanEndpoint = payload.workerEndpoint.trim().replace(/\/+$/, '');
  const nodeKey = (payload.nodeKey || `${payload.cloudflareAccountId}:${payload.serviceName}`).trim();
  const credRef = (payload.credentialRef || `acc_${payload.cloudflareAccountId.slice(0, 12)}`).trim();

  // 1. Upsert Cloudflare Account (if Primary Hub, always adopt & upgrade 'acc-primary' in place to avoid 3rd phantom account!)
  let accountUuid: string;
  const primaryAcc = await env.DB_CONTROL.prepare(
    "SELECT id, account_name, cloudflare_account_id FROM cloudflare_accounts WHERE id = 'acc-primary'"
  ).first<{ id: string; account_name: string; cloudflare_account_id: string }>();

  let acc = await env.DB_CONTROL.prepare(
    'SELECT id FROM cloudflare_accounts WHERE cloudflare_account_id = ? OR account_name = ?'
  )
    .bind(payload.cloudflareAccountId.trim(), payload.accountName.trim())
    .first<{ id: string }>();

  if (
    (payload.isPrimaryHub || payload.clusterRole === 'hub') &&
    primaryAcc &&
    payload.cloudflareAccountId.trim() !== 'primary-worker-account'
  ) {
    // If a duplicate row was previously created for the hub's real CF account ID, merge it back into 'acc-primary' cleanly
    if (acc && acc.id !== 'acc-primary') {
      const dupId = acc.id;
      const dupBkt = await env.DB_CONTROL.prepare('SELECT id FROM storage_buckets WHERE account_uuid = ? LIMIT 1')
        .bind(dupId)
        .first<{ id: string }>();
      if (dupBkt) {
        await env.DB_CONTROL.prepare("UPDATE storage_objects SET bucket_id = 'bkt-primary' WHERE bucket_id = ?")
          .bind(dupBkt.id)
          .run()
          .catch(() => {});
        await env.DB_CONTROL.prepare("UPDATE storage_reservations SET bucket_id = 'bkt-primary' WHERE bucket_id = ?")
          .bind(dupBkt.id)
          .run()
          .catch(() => {});
        await env.DB_CONTROL.prepare('DELETE FROM storage_buckets WHERE id = ?').bind(dupBkt.id).run().catch(() => {});
      }
      await env.DB_CONTROL.prepare('DELETE FROM database_shards WHERE account_uuid = ?').bind(dupId).run().catch(() => {});
      await env.DB_CONTROL.prepare("UPDATE service_registry SET account_uuid = 'acc-primary' WHERE account_uuid = ?")
        .bind(dupId)
        .run()
        .catch(() => {});
      await env.DB_CONTROL.prepare('DELETE FROM cloudflare_accounts WHERE id = ?').bind(dupId).run().catch(() => {});
    }

    accountUuid = 'acc-primary';
    await env.DB_CONTROL.prepare(
      `UPDATE cloudflare_accounts
       SET account_name = ?, cloudflare_account_id = ?, credential_ref = 'primary_binding',
           worker_url = ?, health_status = 'healthy', priority = COALESCE(?, priority),
           last_checked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = 'acc-primary'`
    )
      .bind(payload.accountName.trim(), payload.cloudflareAccountId.trim(), cleanEndpoint, payload.priority ?? 1)
      .run();
  } else if (acc) {
    accountUuid = acc.id;
    await env.DB_CONTROL.prepare(
      `UPDATE cloudflare_accounts
       SET worker_url = ?, health_status = 'healthy', priority = COALESCE(?, priority),
           last_checked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ?`
    )
      .bind(cleanEndpoint, payload.priority ?? null, accountUuid)
      .run();
  } else {
    accountUuid = `cf_${payload.cloudflareAccountId.trim().slice(0, 16)}`;
    await env.DB_CONTROL.prepare(
      `INSERT INTO cloudflare_accounts
       (id, account_name, cloudflare_account_id, credential_ref, worker_url, health_status, priority, last_checked_at)
       VALUES (?, ?, ?, ?, ?, 'healthy', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`
    )
      .bind(
        accountUuid,
        payload.accountName.trim(),
        payload.cloudflareAccountId.trim(),
        credRef,
        cleanEndpoint,
        payload.priority ?? 100
      )
      .run();
  }

  // 2. Upsert the Account's 1 Shared R2 Bucket (strictly <= 9.5 GB cap)
  let bucketId: string | null = null;
  if (payload.r2Bucket?.bucketName?.trim()) {
    const existingBkt = await env.DB_CONTROL.prepare(
      'SELECT id FROM storage_buckets WHERE account_uuid = ? LIMIT 1'
    )
      .bind(accountUuid)
      .first<{ id: string }>();
    const safeCap = Math.min(
      STRICT_R2_BUCKET_CAP_BYTES,
      Math.max(10 * 1024 * 1024, Number(payload.r2Bucket.maxCapacityBytes ?? STRICT_R2_BUCKET_CAP_BYTES))
    );
    const bktEndpoint = payload.r2Bucket.endpointUrl?.trim() || `${cleanEndpoint}/api/v1/cluster/media`;
    if (existingBkt) {
      bucketId = existingBkt.id;
      await env.DB_CONTROL.prepare(
        `UPDATE storage_buckets
         SET bucket_name = ?, endpoint_url = ?, max_capacity_bytes = ?,
             used_bytes = COALESCE(?, used_bytes), health_status = 'healthy',
             last_checked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?`
      )
        .bind(
          payload.r2Bucket.bucketName.trim(),
          bktEndpoint,
          safeCap,
          payload.r2Bucket.usedBytes ?? null,
          bucketId
        )
        .run();
    } else {
      bucketId = `bkt_${crypto.randomUUID().slice(0, 12)}`;
      await env.DB_CONTROL.prepare(
        `INSERT INTO storage_buckets
         (id, account_uuid, bucket_name, endpoint_url, credential_ref, max_capacity_bytes, used_bytes, priority, health_status, is_enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'healthy', 1)`
      )
        .bind(
          bucketId,
          accountUuid,
          payload.r2Bucket.bucketName.trim(),
          bktEndpoint,
          credRef,
          safeCap,
          Number(payload.r2Bucket.usedBytes ?? 0),
          payload.priority ?? 100
        )
        .run();
    }
  }

  // 3. Upsert Account's D1 SQL Databases (respecting max 10 per free Cloudflare account)
  let d1Count = 0;
  for (const d of payload.d1Databases ?? []) {
    const existingShard = await env.DB_CONTROL.prepare(
      'SELECT id FROM database_shards WHERE d1_database_id = ?'
    )
      .bind(d.d1DatabaseId.trim())
      .first<{ id: string }>();
    if (existingShard) {
      await env.DB_CONTROL.prepare(
        `UPDATE database_shards
         SET health_status = 'healthy', is_enabled = 1, last_checked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?`
      )
        .bind(existingShard.id)
        .run();
      d1Count += 1;
      continue;
    }

    if (accountUuid === 'acc-primary') {
      const placeholderShard = await env.DB_CONTROL.prepare(
        "SELECT id FROM database_shards WHERE id = ? AND account_uuid = 'acc-primary'"
      )
        .bind(`shard-${d.domainName}-primary`)
        .first<{ id: string }>();
      if (placeholderShard) {
        await env.DB_CONTROL.prepare(
          `UPDATE database_shards
           SET d1_database_id = ?, binding_name = ?, health_status = 'healthy', is_enabled = 1,
               last_checked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           WHERE id = ?`
        )
          .bind(d.d1DatabaseId.trim(), d.bindingName, placeholderShard.id)
          .run();
        d1Count += 1;
        continue;
      }
    }

    const accCountRow = await env.DB_CONTROL.prepare(
      'SELECT COUNT(*) AS cnt FROM database_shards WHERE account_uuid = ?'
    )
      .bind(accountUuid)
      .first<{ cnt: number }>();
    if ((accCountRow?.cnt ?? 0) >= STRICT_D1_MAX_DATABASES_PER_ACCOUNT) {
      continue;
    }

    await env.DB_CONTROL.prepare(
      `INSERT INTO database_shards (
        id, account_uuid, domain_name, d1_database_id, binding_name, is_primary, verified_primary,
        health_status, priority, max_rows_read_daily, max_rows_written_daily, is_external_api, is_enabled
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'healthy', ?, ?, ?, ?, 1)`
    )
      .bind(
        `shard_${crypto.randomUUID().slice(0, 12)}`,
        accountUuid,
        d.domainName,
        d.d1DatabaseId.trim(),
        d.bindingName,
        accountUuid === 'acc-primary' ? 1 : 0,
        accountUuid === 'acc-primary' ? 1 : 0,
        d.priority ?? payload.priority ?? 100,
        Math.min(OFFICIAL_CLOUDFLARE_FREE_LIMITS.d1DailyRowsRead, d.maxRowsReadDaily ?? 4_500_000),
        Math.min(OFFICIAL_CLOUDFLARE_FREE_LIMITS.d1DailyRowsWritten, d.maxRowsWrittenDaily ?? 85_000),
        accountUuid === 'acc-primary' ? 0 : 1
      )
      .run();
    d1Count += 1;
  }

  // 4. Upsert Worker Node in service_registry
  const existingWrk = await env.DB_CONTROL.prepare(
    "SELECT id FROM service_registry WHERE resource_type = 'worker' AND (node_key = ? OR worker_endpoint = ?)"
  )
    .bind(nodeKey, cleanEndpoint)
    .first<{ id: string }>();

  const maxReqs = Math.min(OFFICIAL_CLOUDFLARE_FREE_LIMITS.workersDailyRequests, payload.maxRequestsDaily ?? 95_000);
  const maxObs = Math.min(OFFICIAL_CLOUDFLARE_FREE_LIMITS.workersDailyObservabilityEvents, payload.maxObservabilityDaily ?? 180_000);
  const role = payload.clusterRole === 'hub' ? 'hub' : 'peer';
  const hubFlag = payload.isPrimaryHub ? 1 : 0;

  let nodeId: string;
  if (existingWrk) {
    nodeId = existingWrk.id;
    await env.DB_CONTROL.prepare(
      `UPDATE service_registry
       SET account_uuid = ?, service_name = ?, worker_endpoint = ?, node_key = ?,
           priority = COALESCE(?, priority), max_requests_daily = ?, max_observability_daily = ?,
           requests_today = CASE WHEN ? IS NOT NULL THEN ? ELSE requests_today END,
           observability_events_today = CASE WHEN ? IS NOT NULL THEN ? ELSE observability_events_today END,
           usage_date_ist = ?, is_enabled = 1, health_status = 'healthy',
           is_primary_hub = CASE WHEN ? = 1 THEN 1 ELSE is_primary_hub END,
           cluster_role = ?, r2_bucket_id = COALESCE(?, r2_bucket_id),
           d1_shards_json = ?, last_checked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ?`
    )
      .bind(
        accountUuid,
        payload.serviceName.trim(),
        cleanEndpoint,
        nodeKey,
        payload.priority ?? null,
        maxReqs,
        maxObs,
        payload.requestsToday ?? null,
        payload.requestsToday ?? 0,
        payload.observabilityEventsToday ?? null,
        payload.observabilityEventsToday ?? 0,
        dayKey,
        hubFlag,
        role,
        bucketId,
        JSON.stringify((payload.d1Databases ?? []).map((x) => ({ domain: x.domainName, id: x.d1DatabaseId }))),
        nodeId
      )
      .run();
  } else {
    nodeId = `wrk_${crypto.randomUUID().slice(0, 12)}`;
    await env.DB_CONTROL.prepare(
      `INSERT INTO service_registry (
        id, account_uuid, service_name, resource_type, worker_endpoint, credential_ref,
        health_status, priority, node_key, requests_today, max_requests_daily,
        observability_events_today, max_observability_daily, usage_date_ist,
        is_enabled, is_primary_hub, cluster_role, r2_bucket_id, d1_shards_json, last_checked_at
      ) VALUES (?, ?, ?, 'worker', ?, ?, 'healthy', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`
    )
      .bind(
        nodeId,
        accountUuid,
        payload.serviceName.trim(),
        cleanEndpoint,
        credRef,
        payload.priority ?? 100,
        nodeKey,
        payload.requestsToday ?? 0,
        maxReqs,
        payload.observabilityEventsToday ?? 0,
        maxObs,
        dayKey,
        hubFlag,
        role,
        bucketId,
        JSON.stringify((payload.d1Databases ?? []).map((x) => ({ domain: x.domainName, id: x.d1DatabaseId })))
      )
      .run();
  }

  ROUTE_CACHE.delete(unwrapD1(env.DB_CONTROL));
  return { nodeId, accountUuid, bucketId, d1Count };
}

export async function getActiveClusterRouteInfo(
  env: VkshopEnv,
  excludeEndpoints: string[] = []
): Promise<{
  config: ClusterConfig;
  activeWorkerUrl: string | null;
  nodes: Array<Record<string, unknown>>;
  capacitySummary: {
    totalWorkers: number;
    healthyWorkers: number;
    pooledDailyRequestsCap: number;
    totalRequestsToday: number;
    pooledObservabilityCap: number;
    totalObsToday: number;
  };
}> {
  const rawControl = unwrapD1(env.DB_CONTROL);
  const [cfg, wrkRes] = await Promise.all([
    getClusterConfig(env),
    env.DB_CONTROL.prepare(
      `SELECT sr.*, a.account_name, a.cloudflare_account_id
       FROM service_registry sr
       JOIN cloudflare_accounts a ON a.id = sr.account_uuid
       WHERE sr.resource_type = 'worker'
       ORDER BY sr.priority ASC, sr.created_at ASC`
    ).all<WorkerClusterNode>(),
  ]);

  const rawNodes = wrkRes.results ?? [];
  const selected = selectHealthyWorkerNode(rawNodes, {
    excludeEndpoints,
    softSwitchThresholdPct: cfg.autoSwitchThresholdPct,
    strategy: cfg.loadBalanceStrategy,
  });

  const { dayKey } = getIstDateKeys();
  let pooledReqCap = 0;
  let totalReqsToday = 0;
  let pooledObsCap = 0;
  let totalObsToday = 0;
  let healthyCount = 0;

  const publicNodes = rawNodes
    .filter((n) => n.is_enabled === 1 && n.worker_endpoint)
    .map((n) => {
      const sameDay = !n.usage_date_ist || n.usage_date_ist === dayKey;
      const reqs = sameDay ? Number(n.requests_today || 0) : 0;
      const obs = sameDay ? Number(n.observability_events_today || 0) : 0;
      const maxReqs = Number(n.max_requests_daily || 95000);
      const maxObs = Number(n.max_observability_daily || 180000);
      if (n.health_status !== 'offline') {
        healthyCount += 1;
        pooledReqCap += maxReqs;
        totalReqsToday += reqs;
        pooledObsCap += maxObs;
        totalObsToday += obs;
      }
      return {
        id: n.id,
        serviceName: n.service_name,
        workerEndpoint: n.worker_endpoint,
        priority: n.priority,
        healthStatus: n.health_status,
        requestsToday: reqs,
        maxRequestsDaily: maxReqs,
        remainingRequests: Math.max(0, maxReqs - reqs),
        observabilityEventsToday: obs,
        maxObservabilityDaily: maxObs,
        usageRatio: Number((reqs / Math.max(1, maxReqs)).toFixed(4)),
        latencyMs: n.last_latency_ms || 0,
        clusterRole: n.cluster_role || 'peer',
      };
    });

  return {
    config: cfg,
    activeWorkerUrl: selected?.node.worker_endpoint ?? null,
    nodes: publicNodes,
    capacitySummary: {
      totalWorkers: publicNodes.length,
      healthyWorkers: healthyCount,
      pooledDailyRequestsCap: pooledReqCap,
      totalRequestsToday: totalReqsToday,
      pooledObservabilityCap: pooledObsCap,
      totalObsToday: totalObsToday,
    },
  };
}

/**
 * Automatically ensures this running Worker is registered locally and, if configured with
 * CLUSTER_HUB_URL, announces + syncs telemetry silently in the background.
 */
export async function maybeSelfAnnounceAndHeartbeat(env: VkshopEnv, reqOrigin: string): Promise<void> {
  const rawControl = unwrapD1(env.DB_CONTROL);
  const counters = getFreeTierCountersSnapshot(env);
  const { dayKey } = getIstDateKeys();

  const publicUrl =
    (typeof env.NODE_PUBLIC_URL === 'string' && env.NODE_PUBLIC_URL.trim()) ||
    (reqOrigin && !reqOrigin.includes('localhost') && !reqOrigin.includes('127.0.0.1') ? reqOrigin : '');
  const hubUrl = typeof env.CLUSTER_HUB_URL === 'string' ? env.CLUSTER_HUB_URL.trim().replace(/\/+$/, '') : '';
  const serviceName = (typeof env.NODE_SERVICE_NAME === 'string' && env.NODE_SERVICE_NAME.trim()) || 'vkshop-primary-edge';
  const cfAccId = (typeof env.CF_ACCOUNT_ID === 'string' && env.CF_ACCOUNT_ID.trim()) || 'primary-worker-account';
  const isHub = !hubUrl || hubUrl === publicUrl.replace(/\/+$/, '');

  // Ensure primary local node exists in local DB_CONTROL (single-row read check to avoid 6-query cold-start writes)
  if (!SELF_ANNOUNCED.has(rawControl)) {
    SELF_ANNOUNCED.add(rawControl);
    if (publicUrl || env.R2_PRIMARY) {
      const targetEndpoint = publicUrl || 'http://local-primary.internal';
      const targetKey = `self:${cfAccId}:${serviceName}`;
      const existingSelf = await env.DB_CONTROL.prepare(
        'SELECT id, worker_endpoint, is_primary_hub FROM service_registry WHERE node_key = ? LIMIT 1'
      )
        .bind(targetKey)
        .first<{ id: string; worker_endpoint: string; is_primary_hub: number }>()
        .catch(() => null);
      if (
        !existingSelf ||
        existingSelf.worker_endpoint !== targetEndpoint ||
        Boolean(existingSelf.is_primary_hub) !== isHub
      ) {
        await upsertClusterNode(env, {
          accountName: cfAccId === 'primary-worker-account' ? 'Primary Cloudflare Account' : `Cloudflare (${cfAccId.slice(0, 8)})`,
          cloudflareAccountId: cfAccId,
          serviceName,
          workerEndpoint: targetEndpoint,
          nodeKey: targetKey,
          clusterRole: isHub ? 'hub' : 'peer',
          isPrimaryHub: isHub,
          priority: isHub ? 1 : 20,
          requestsToday: counters.workersRequestsToday,
          observabilityEventsToday: counters.observabilityEventsToday ?? 0,
          r2Bucket: {
            bucketName: (typeof env.R2_BUCKET_NAME === 'string' && env.R2_BUCKET_NAME.trim()) || 'vkshop-media-primary',
            maxCapacityBytes: STRICT_R2_BUCKET_CAP_BYTES,
          },
        }).catch(() => {});
      }
    }
  }

  // Periodically update local request counter & announce/heartbeat to Hub if separate worker
  const lastReported = LAST_HEARTBEAT_REQ_COUNT.get(rawControl) ?? 0;
  if (counters.workersRequestsToday - lastReported >= 200) {
    LAST_HEARTBEAT_REQ_COUNT.set(rawControl, counters.workersRequestsToday);
    await env.DB_CONTROL.prepare(
      `UPDATE service_registry
       SET requests_today = ?, observability_events_today = ?, usage_date_ist = ?,
           last_checked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE node_key = ?`
    )
      .bind(
        counters.workersRequestsToday,
        counters.observabilityEventsToday ?? 0,
        dayKey,
        `self:${cfAccId}:${serviceName}`
      )
      .run()
      .catch(() => {});

    if (hubUrl && publicUrl && hubUrl !== publicUrl.replace(/\/+$/, '')) {
      const secret = await resolveClusterSecret(env);
      if (secret) {
        const body = JSON.stringify({
          nodeKey: `self:${cfAccId}:${serviceName}`,
          accountName: `Cloudflare (${cfAccId.slice(0, 8)})`,
          cloudflareAccountId: cfAccId,
          serviceName,
          workerEndpoint: publicUrl,
          requestsToday: counters.workersRequestsToday,
          observabilityEventsToday: counters.observabilityEventsToday ?? 0,
          r2Bucket: {
            bucketName: (typeof env.R2_BUCKET_NAME === 'string' && env.R2_BUCKET_NAME.trim()) || `vkshop-media-${cfAccId.slice(0, 6)}`,
            maxCapacityBytes: STRICT_R2_BUCKET_CAP_BYTES,
          },
        });
        const headers = await signInternalHeaders({
          secret,
          method: 'POST',
          path: '/api/v1/cluster/announce',
          bodyText: body,
        });
        await fetch(`${hubUrl}/api/v1/cluster/announce`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body,
        }).catch(() => {});
      }
    }
  }
}

export function createClusterMeshRoutes(deps?: { fetchFn?: typeof fetch }) {
  const app = new Hono<{ Bindings: VkshopEnv; Variables: GatewayVariables }>();
  const fetcher = deps?.fetchFn ?? fetch;

  // Public Cluster Router: returns optimal worker & fallback list for single-domain auto-switching
  app.get('/cluster/route', async (c) => {
    const rawControl = unwrapD1(c.env.DB_CONTROL);
    const cached = ROUTE_CACHE.get(rawControl);
    if (cached && cached.expiresAt > Date.now()) {
      return c.json(okEnvelope(cached.payload, c.get('requestId')));
    }
    const info = await getActiveClusterRouteInfo(c.env);
    ROUTE_CACHE.set(rawControl, { expiresAt: Date.now() + 30_000, payload: info });
    return c.json(okEnvelope(info, c.get('requestId')));
  });

  // Auto-Announce Endpoint: automatically connects any Worker + Cloudflare Account + 1 R2 Bucket + D1 Shards
  app.post('/cluster/announce', async (c) => {
    const bodyText = await c.req.text();
    await authorizePeerOrSuperAdmin(c, bodyText);
    const body = JSON.parse(bodyText) as AnnouncePayload;
    if (!body.cloudflareAccountId?.trim() || !body.workerEndpoint?.trim() || !body.serviceName?.trim()) {
      throw new AppError('cloudflareAccountId, serviceName, and workerEndpoint are required.', 400, 'INVALID_ANNOUNCE');
    }
    const res = await upsertClusterNode(c.env, body);
    const routeInfo = await getActiveClusterRouteInfo(c.env);
    return c.json(okEnvelope({ connected: true, ...res, cluster: routeInfo }, c.get('requestId')), 201);
  });

  // Live Worker Heartbeat Telemetry (Requests Today / Observability Events / Latency)
  app.post('/cluster/heartbeat', async (c) => {
    const bodyText = await c.req.text();
    await authorizePeerOrSuperAdmin(c, bodyText);
    const body = JSON.parse(bodyText) as {
      nodeId?: string;
      nodeKey?: string;
      workerEndpoint?: string;
      requestsToday: number;
      observabilityEventsToday?: number;
      latencyMs?: number;
      healthStatus?: 'healthy' | 'degraded' | 'offline';
    };
    const { dayKey } = getIstDateKeys();
    const target = await c.env.DB_CONTROL.prepare(
      "SELECT id FROM service_registry WHERE resource_type = 'worker' AND (id = ? OR node_key = ? OR worker_endpoint = ?) LIMIT 1"
    )
      .bind(body.nodeId ?? '', body.nodeKey ?? '', (body.workerEndpoint ?? '').replace(/\/+$/, ''))
      .first<{ id: string }>();
    if (!target) throw new AppError('Worker node not found in registry.', 404, 'WORKER_NOT_FOUND');

    await c.env.DB_CONTROL.prepare(
      `UPDATE service_registry
       SET requests_today = ?, observability_events_today = COALESCE(?, observability_events_today),
           usage_date_ist = ?, last_latency_ms = COALESCE(?, last_latency_ms),
           health_status = COALESCE(?, health_status),
           last_checked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ?`
    )
      .bind(
        Math.max(0, Number(body.requestsToday ?? 0)),
        body.observabilityEventsToday ?? null,
        dayKey,
        body.latencyMs ?? null,
        body.healthStatus ?? 'healthy',
        target.id
      )
      .run();

    ROUTE_CACHE.delete(unwrapD1(c.env.DB_CONTROL));
    return c.json(okEnvelope({ updated: true, nodeId: target.id }, c.get('requestId')));
  });

  // Export Verifiable Domain D1 Snapshot for Cross-Worker Sharing (supports ?since= ISO delta)
  app.get('/cluster/snapshot/:domain', async (c) => {
    await authorizePeerOrSuperAdmin(c, '');
    const domain = c.req.param('domain') as ShardDomain;
    const db = getLocalDomainDb(c.env, domain);
    if (!db) throw new AppError(`Invalid domain: ${domain}`, 400, 'INVALID_DOMAIN');

    const sinceIso = c.req.query('since');
    const tables = await listDomainTableNames(db);
    const snapshot = await exportShardSnapshot(db, domain, tables, sinceIso ? { sinceIso } : undefined);
    return c.json(okEnvelope({ domain, snapshot }, c.get('requestId')));
  });

  // Apply / Merge Snapshot into This Worker's Own Local D1 Database + Catalog R2 Cache
  app.post('/cluster/replicate', async (c) => {
    const bodyText = await c.req.text();
    await authorizePeerOrSuperAdmin(c, bodyText);
    const body = JSON.parse(bodyText) as { domain: ShardDomain; snapshot: BackupSnapshot };
    const db = getLocalDomainDb(c.env, body.domain);
    const migs = BUNDLED_MIGRATIONS[body.domain];
    if (!db || !migs) throw new AppError(`Unsupported domain: ${body.domain}`, 400, 'INVALID_DOMAIN');

    const res = await verifyAndRestoreSnapshot({
      targetDb: db,
      migrations: migs,
      snapshot: body.snapshot,
      skipMigrations: true,
      mergeNewerOnly: true,
    });
    if (body.domain === 'control') {
      CLUSTER_CFG_CACHE.delete(unwrapD1(c.env.DB_CONTROL));
      ROUTE_CACHE.delete(unwrapD1(c.env.DB_CONTROL));
      invalidateFirewallPolicyCache(unwrapD1(c.env.DB_CONTROL));
      // Replay any pending delete tombstones carried in cluster_delete_log
      const delRow = await c.env.DB_CONTROL.prepare(
        "SELECT setting_value_json FROM system_settings WHERE setting_key = 'cluster_delete_log'"
      )
        .first<{ setting_value_json: string }>()
        .catch(() => null);
      if (delRow?.setting_value_json) {
        try {
          const parsed = JSON.parse(delRow.setting_value_json) as { deletes?: DeleteTombstone[]; r2Keys?: string[] };
          await applyTombstoneDeletes(c.env, parsed.deletes ?? [], parsed.r2Keys ?? []);
        } catch {
          // ignore malformed log
        }
      }
    }
    const ctrlCatalogTables = ['banners', 'store_profiles', 'system_settings', 'payment_provider_configs'];
    const hasCtrlCatalogChanges =
      body.domain === 'control' &&
      ctrlCatalogTables.some((tbl) => (body.snapshot.tables[tbl]?.length ?? 0) > 0);
    if (res.restoredRows > 0 && (body.domain === 'catalog' || hasCtrlCatalogChanges)) {
      await syncCatalogToR2Snapshot(c.env).catch(() => {});
    }
    if (res.restoredRows > 0) {
      await publishClusterSyncEvents(c.env, body.domain);
      await c.env.DB_CONTROL.batch([
        c.env.DB_CONTROL.prepare(
          `INSERT INTO cluster_sync_log (id, node_id, domain_name, direction, rows_synced, checksum_sha256, status)
           VALUES (?, 'local', ?, 'pull', ?, ?, 'SUCCESS')`
        ).bind(`syn_${crypto.randomUUID()}`, body.domain, res.restoredRows, body.snapshot.checksumSha256),
        c.env.DB_CONTROL.prepare(
          `DELETE FROM cluster_sync_log
           WHERE id NOT IN (SELECT id FROM cluster_sync_log ORDER BY synced_at DESC LIMIT 30)`
        ),
      ]).catch(() => {});
    }
    return c.json(okEnvelope({ domain: body.domain, ...res }, c.get('requestId')));
  });

  // Cross-Worker R2 Object Media Bridge (serves local R2 object to Peer Workers without requiring S3 creds!)
  app.get('/cluster/media/:objectId', async (c) => {
    await authorizePeerOrSuperAdmin(c, '');
    const objectId = c.req.param('objectId');
    const obj = await c.env.DB_CONTROL.prepare(
      'SELECT id, object_key, mime_type, category FROM storage_objects WHERE id = ? AND status = ?'
    )
      .bind(objectId, 'ACTIVE')
      .first<{ id: string; object_key: string; mime_type: string; category: string }>();
    if (!obj || !c.env.R2_PRIMARY) {
      throw new AppError('Media object not available on this node.', 404, 'OBJECT_NOT_FOUND');
    }
    const r2Obj = await c.env.R2_PRIMARY.get(obj.object_key);
    if (!r2Obj) throw new AppError('Object key missing in local R2.', 404, 'OBJECT_NOT_FOUND');

    return new Response(r2Obj.body, {
      status: 200,
      headers: {
        'Content-Type': obj.mime_type || 'application/octet-stream',
        'Cache-Control': 'private, no-store',
        'X-VKSHOP-Media-Node': 'peer-r2',
      },
    });
  });

  // Cross-Worker R2 Object Upload Bridge (lets Peer Worker accept uploads into its own <=9.5 GB R2 bucket!)
  app.post('/cluster/media-upload', async (c) => {
    const form = await c.req.formData();
    const objectKey = String(form.get('objectKey') || '').trim();
    const mimeType = String(form.get('mimeType') || 'application/octet-stream');
    const file = form.get('file');
    const ts = c.req.header('X-VKShop-Timestamp') ?? null;
    const sig = c.req.header('X-VKShop-Signature') ?? null;
    const secret = await resolveClusterSecret(c.env);
    const okSig = secret
      ? await verifyInternalHeaders({
          secret,
          method: 'POST',
          path: new URL(c.req.url).pathname,
          bodyText: '',
          timestampHeader: ts,
          signatureHeader: sig,
        })
      : false;
    const session = c.get('session');
    if (!okSig && session?.role !== 'super_admin') {
      throw new AppError('Cluster peer signature required.', 403, 'CLUSTER_FORBIDDEN');
    }
    if (!c.env.R2_PRIMARY || !objectKey || !(file instanceof File)) {
      throw new AppError('objectKey, file, and local R2_PRIMARY are required.', 400, 'INVALID_UPLOAD');
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    await c.env.R2_PRIMARY.put(objectKey, bytes, { httpMetadata: { contentType: mimeType } });
    return c.json(okEnvelope({ stored: true, objectKey, sizeBytes: bytes.byteLength }, c.get('requestId')), 201);
  });

  // Check which R2 keys are missing locally on this node (0 redundant file uploads)
  app.post('/cluster/media-sync-check', async (c) => {
    const bodyText = await c.req.text();
    await authorizePeerOrSuperAdmin(c, bodyText);
    const parsed = JSON.parse(bodyText || '{}') as { keys?: string[] };
    const keys = Array.isArray(parsed.keys) ? parsed.keys.slice(0, 200) : [];
    const missingKeys: string[] = [];
    if (c.env.R2_PRIMARY) {
      for (const k of keys) {
        if (!k) continue;
        const head = await c.env.R2_PRIMARY.head(k).catch(() => null);
        if (!head) missingKeys.push(k);
      }
    }
    return c.json(okEnvelope({ missingKeys }, c.get('requestId')));
  });

  // Apply tombstone deletions (store/product/cart/address removal & R2 object wipe) cleanly on Peer
  app.post('/cluster/apply-deletes', async (c) => {
    const bodyText = await c.req.text();
    await authorizePeerOrSuperAdmin(c, bodyText);
    const parsed = JSON.parse(bodyText || '{}') as { deletes?: DeleteTombstone[]; r2Keys?: string[] };
    const applied = await applyTombstoneDeletes(c.env, parsed.deletes ?? [], parsed.r2Keys ?? []);
    if ((parsed.deletes ?? []).some((d) => d.domain === 'catalog' || d.domain === 'control')) {
      await syncCatalogToR2Snapshot(c.env).catch(() => {});
      await publishClusterSyncEvents(c.env, 'catalog');
    }
    return c.json(okEnvelope({ applied }, c.get('requestId')));
  });

  // Trigger bidirectional R2 file mirroring across Hub & Peers
  app.post('/cluster/sync-r2', async (c) => {
    const bodyText = await c.req.text().catch(() => '');
    await authorizePeerOrSuperAdmin(c, bodyText);
    const mirrored = await syncMissingR2ObjectsBetweenNodes(c.env, fetcher);
    return c.json(okEnvelope({ r2ObjectsMirrored: mirrored }, c.get('requestId')));
  });

  // Super Admin: Configure Single Entry Domain & Auto-Switch Free-Tier Thresholds
  app.put('/admin/infra/cluster/config', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'super_admin') {
      throw new AppError('Super Admin required.', 403, 'FORBIDDEN');
    }
    const body = (await c.req.json()) as Partial<ClusterConfig>;
    const current = await getClusterConfig(c.env);
    const next: ClusterConfig = {
      primaryDomain: typeof body.primaryDomain === 'string' ? body.primaryDomain.trim().replace(/\/+$/, '') : current.primaryDomain,
      autoFailoverEnabled: typeof body.autoFailoverEnabled === 'boolean' ? body.autoFailoverEnabled : current.autoFailoverEnabled,
      autoSwitchThresholdPct: Math.min(99, Math.max(50, Number(body.autoSwitchThresholdPct ?? current.autoSwitchThresholdPct))),
      loadBalanceStrategy: body.loadBalanceStrategy === 'priority' ? 'priority' : 'least_used',
      autoReplicateOnWrite: typeof body.autoReplicateOnWrite === 'boolean' ? body.autoReplicateOnWrite : current.autoReplicateOnWrite,
    };
    await c.env.DB_CONTROL.prepare(
      `INSERT INTO system_settings (setting_key, setting_value_json, updated_by, updated_at)
       VALUES ('cluster_config', ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       ON CONFLICT(setting_key) DO UPDATE SET setting_value_json = excluded.setting_value_json, updated_by = excluded.updated_by, updated_at = excluded.updated_at`
    )
      .bind(JSON.stringify(next), session.sub)
      .run();
    ROUTE_CACHE.delete(unwrapD1(c.env.DB_CONTROL));
    CLUSTER_CFG_CACHE.delete(unwrapD1(c.env.DB_CONTROL));
    return c.json(okEnvelope({ saved: true, clusterConfig: next }, c.get('requestId')));
  });

  // Super Admin: Ping ALL Connected Edge Workers in Parallel (Latency + Health + Auto-Failover Readiness)
  app.post('/admin/infra/workers/health-all', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'super_admin') {
      throw new AppError('Super Admin required.', 403, 'FORBIDDEN');
    }
    const wrks = await c.env.DB_CONTROL.prepare(
      "SELECT id, service_name, worker_endpoint FROM service_registry WHERE resource_type = 'worker' AND worker_endpoint IS NOT NULL"
    ).all<{ id: string; service_name: string; worker_endpoint: string }>();

    const results = await Promise.all(
      (wrks.results ?? []).map(async (w) => {
        if (w.worker_endpoint.startsWith('http://local-')) {
          return { id: w.id, serviceName: w.service_name, status: 'healthy', latencyMs: 1 };
        }
        const start = Date.now();
        let status: 'healthy' | 'degraded' | 'offline' = 'healthy';
        try {
          const res = await fetcher(`${w.worker_endpoint.replace(/\/+$/, '')}/api/v1/health`);
          if (!res.ok) status = res.status >= 500 ? 'offline' : 'degraded';
        } catch {
          status = 'offline';
        }
        const latencyMs = Math.max(1, Date.now() - start);
        await c.env.DB_CONTROL.prepare(
          `UPDATE service_registry SET health_status = ?, last_latency_ms = ?, last_checked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
        )
          .bind(status, latencyMs, w.id)
          .run();
        return { id: w.id, serviceName: w.service_name, status, latencyMs };
      })
    );
    ROUTE_CACHE.delete(unwrapD1(c.env.DB_CONTROL));
    return c.json(okEnvelope({ checked: results.length, results }, c.get('requestId')));
  });

  // Super Admin: Bidirectional Live Data Sync Across All Separate Worker D1 Databases (Peer <-> Hub Merge)
  app.post('/admin/infra/cluster/sync-all', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'super_admin') {
      throw new AppError('Super Admin required.', 403, 'FORBIDDEN');
    }
    const body = (await c.req.json().catch(() => ({}))) as { domains?: ShardDomain[] };
    const result = await runBidirectionalClusterSync(c.env, { domains: body.domains, fetcher });
    return c.json(okEnvelope(result, c.get('requestId')));
  });

  return app;
}

/**
 * Bidirectional Cluster D1 Merge Sync (Peer -> Hub first, then merged Hub -> Peer).
 * Preserves newer updated_at rows everywhere so orders/registrations written on Peer 2
 * during Hub outage/100k limit are never lost when syncing.
 */
export async function runBidirectionalClusterSync(
  env: VkshopEnv,
  options?: { domains?: ShardDomain[]; fetcher?: typeof fetch; sinceIso?: string }
): Promise<{
  peersSynced: number;
  domainsSynced: number;
  r2ObjectsMirrored: number;
  pullReport: Array<{ peerId: string; serviceName: string; domain: string; status: string; rowsSynced?: number }>;
  syncReport: Array<{ peerId: string; serviceName: string; domain: string; status: string; rowsSynced?: number }>;
}> {
  const fetcher = options?.fetcher ?? fetch;
  const domains: ShardDomain[] = options?.domains?.length
    ? options.domains
    : ['control', 'catalog', 'customers', 'orders', 'inventory'];

  const secret = await resolveClusterSecret(env);
  const selfName = typeof env.NODE_SERVICE_NAME === 'string' ? env.NODE_SERVICE_NAME.trim() : '';
  const peers = await env.DB_CONTROL.prepare(
    "SELECT id, service_name, worker_endpoint FROM service_registry WHERE resource_type = 'worker' AND is_enabled = 1 AND health_status != 'offline' AND worker_endpoint IS NOT NULL"
  )
    .all<{ id: string; service_name: string; worker_endpoint: string }>()
    .catch(() => ({ results: [] }));

  const externalPeers = (peers.results ?? []).filter(
    (p) =>
      p.worker_endpoint.startsWith('https://') &&
      !p.worker_endpoint.startsWith('http://local-') &&
      (!selfName || p.service_name !== selfName)
  );

  const pullReport: Array<{ peerId: string; serviceName: string; domain: string; status: string; rowsSynced?: number }> = [];
  const syncReport: Array<{ peerId: string; serviceName: string; domain: string; status: string; rowsSynced?: number }> = [];
  if (!secret || externalPeers.length === 0) {
    return { peersSynced: 0, domainsSynced: domains.length, r2ObjectsMirrored: 0, pullReport, syncReport };
  }

  const sinceIso = options?.sinceIso?.trim();
  const snapQuery = sinceIso ? `?since=${encodeURIComponent(sinceIso)}` : '';

  // Phase 1: Pull newer rows FROM Peers -> Local (Hub)
  for (const peer of externalPeers) {
    const endpoint = peer.worker_endpoint.replace(/\/+$/, '');
    for (const domain of domains) {
      const db = getLocalDomainDb(env, domain);
      const migs = BUNDLED_MIGRATIONS[domain];
      if (!db || !migs) continue;
      try {
        const snapPath = `/api/v1/cluster/snapshot/${domain}`;
        const hdrs = await signInternalHeaders({ secret, method: 'GET', path: snapPath });
        const snapRes = await fetcher(`${endpoint}${snapPath}${snapQuery}`, { headers: hdrs });
        if (!snapRes.ok) {
          pullReport.push({ peerId: peer.id, serviceName: peer.service_name, domain, status: 'FAILED' });
          continue;
        }
        const snapJson = (await snapRes.json()) as { data?: { snapshot?: BackupSnapshot } };
        if (!snapJson.data?.snapshot) continue;
        const hasAnyRows = Object.values(snapJson.data.snapshot.tables).some((r) => r.length > 0);
        if (!hasAnyRows) {
          pullReport.push({ peerId: peer.id, serviceName: peer.service_name, domain, status: 'SUCCESS', rowsSynced: 0 });
          continue;
        }
        const merged = await verifyAndRestoreSnapshot({
          targetDb: db,
          migrations: migs,
          snapshot: snapJson.data.snapshot,
          skipMigrations: true,
          mergeNewerOnly: true,
        });
        pullReport.push({
          peerId: peer.id,
          serviceName: peer.service_name,
          domain,
          status: 'SUCCESS',
          rowsSynced: merged.restoredRows,
        });
      } catch {
        pullReport.push({ peerId: peer.id, serviceName: peer.service_name, domain, status: 'FAILED' });
      }
    }
  }

  // Phase 2: Push unified merged Local -> all Peers
  for (const domain of domains) {
    const db = getLocalDomainDb(env, domain);
    if (!db) continue;
    const tables = await listDomainTableNames(db);
    const snapshot = await exportShardSnapshot(db, domain, tables, sinceIso ? { sinceIso } : undefined);
    const hasPushRows = Object.values(snapshot.tables).some((r) => r.length > 0);
    if (!hasPushRows) {
      for (const peer of externalPeers) {
        syncReport.push({ peerId: peer.id, serviceName: peer.service_name, domain, status: 'SUCCESS', rowsSynced: 0 });
      }
      continue;
    }
    const payloadStr = JSON.stringify({ domain, snapshot });

    for (const peer of externalPeers) {
      const endpoint = peer.worker_endpoint.replace(/\/+$/, '');
      try {
        const headers = await signInternalHeaders({
          secret,
          method: 'POST',
          path: '/api/v1/cluster/replicate',
          bodyText: payloadStr,
        });
        const res = await fetcher(`${endpoint}/api/v1/cluster/replicate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: payloadStr,
        });
        const json = (await res.json().catch(() => ({}))) as { data?: { restoredRows?: number } };
        const rowsSynced = Number(json.data?.restoredRows ?? 0);
        syncReport.push({
          peerId: peer.id,
          serviceName: peer.service_name,
          domain,
          status: res.ok ? 'SUCCESS' : 'FAILED',
          rowsSynced,
        });
        await env.DB_CONTROL.prepare(
          `UPDATE service_registry SET last_synced_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
        )
          .bind(peer.id)
          .run()
          .catch(() => {});
      } catch {
        syncReport.push({ peerId: peer.id, serviceName: peer.service_name, domain, status: 'FAILED' });
      }
    }
  }

  const r2Synced = await syncMissingR2ObjectsBetweenNodes(env, fetcher).catch(() => 0);

  return {
    peersSynced: externalPeers.length,
    domainsSynced: domains.length,
    r2ObjectsMirrored: r2Synced,
    pullReport,
    syncReport,
  };
}

const SAFE_IDENT_RE = /^[a-z_][a-z0-9_]*$/i;

export async function applyTombstoneDeletes(
  env: VkshopEnv,
  deletes: DeleteTombstone[],
  r2Keys: string[] = []
): Promise<number> {
  let count = 0;
  for (const d of deletes) {
    if (!SAFE_IDENT_RE.test(d.table) || !SAFE_IDENT_RE.test(d.column) || !d.value) continue;
    const db = getLocalDomainDb(env, d.domain);
    if (!db) continue;
    try {
      await db.prepare(`DELETE FROM ${d.table} WHERE ${d.column} = ?`).bind(d.value).run();
      count += 1;
    } catch {
      // ignore FK/missing table cleanly
    }
  }
  if (env.R2_PRIMARY && r2Keys.length > 0) {
    for (const k of r2Keys) {
      if (!k) continue;
      await env.R2_PRIMARY.delete(k).catch(() => {});
      await env.DB_CONTROL.prepare('DELETE FROM storage_objects WHERE object_key = ? OR id = ?')
        .bind(k, k)
        .run()
        .catch(() => {});
      count += 1;
    }
  }
  return count;
}

function isExternalLiveEndpoint(endpoint: string, selfName: string, serviceName: string): boolean {
  if (!endpoint.startsWith('https://')) return false;
  if (selfName && serviceName === selfName) return false;
  if (/\.(?:test|example|invalid|localhost)(?::|\/|$)|\.acc\d+\.workers\.dev/i.test(endpoint)) return false;
  return true;
}

function peerTimeoutSignal(): AbortSignal | undefined {
  return typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(5000) : undefined;
}

export async function broadcastDeletesToPeers(
  env: VkshopEnv,
  deletes: DeleteTombstone[],
  r2Keys: string[] = [],
  fetcher: typeof fetch = fetch
): Promise<void> {
  if (deletes.length === 0 && r2Keys.length === 0) return;

  // Persist compact ring buffer of recent tombstones in system_settings so offline/cold nodes catch up too
  try {
    const existing = await env.DB_CONTROL.prepare(
      "SELECT setting_value_json FROM system_settings WHERE setting_key = 'cluster_delete_log'"
    ).first<{ setting_value_json: string }>();
    const prev = existing?.setting_value_json
      ? (JSON.parse(existing.setting_value_json) as { deletes?: DeleteTombstone[]; r2Keys?: string[] })
      : {};
    const nowIso = new Date().toISOString();
    const mergedDeletes = [
      ...(prev.deletes ?? []),
      ...deletes.map((d) => ({ ...d, deletedAt: d.deletedAt ?? nowIso })),
    ].slice(-150);
    const mergedR2 = Array.from(new Set([...(prev.r2Keys ?? []), ...r2Keys])).slice(-150);
    await env.DB_CONTROL.prepare(
      `INSERT INTO system_settings (setting_key, setting_value_json, updated_by, updated_at)
       VALUES ('cluster_delete_log', ?, 'cluster-sync', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       ON CONFLICT(setting_key) DO UPDATE SET setting_value_json = excluded.setting_value_json, updated_at = excluded.updated_at`
    )
      .bind(JSON.stringify({ deletes: mergedDeletes, r2Keys: mergedR2 }))
      .run();
  } catch {
    // non-fatal
  }

  const secret = await resolveClusterSecret(env);
  if (!secret) return;
  const selfName = typeof env.NODE_SERVICE_NAME === 'string' ? env.NODE_SERVICE_NAME.trim() : '';
  const peers = await env.DB_CONTROL.prepare(
    "SELECT service_name, worker_endpoint FROM service_registry WHERE resource_type = 'worker' AND is_enabled = 1 AND health_status != 'offline' AND worker_endpoint IS NOT NULL"
  )
    .all<{ service_name: string; worker_endpoint: string }>()
    .catch(() => ({ results: [] }));
  const externalPeers = (peers.results ?? []).filter((p) => isExternalLiveEndpoint(p.worker_endpoint, selfName, p.service_name));
  if (externalPeers.length === 0) return;

  const bodyText = JSON.stringify({ deletes, r2Keys });
  await Promise.all(
    externalPeers.map(async (peer) => {
      const ep = peer.worker_endpoint.replace(/\/+$/, '');
      const hdrs = await signInternalHeaders({ secret, method: 'POST', path: '/api/v1/cluster/apply-deletes', bodyText });
      await fetcher(`${ep}/api/v1/cluster/apply-deletes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...hdrs },
        body: bodyText,
        signal: peerTimeoutSignal(),
      }).catch(() => {});
    })
  );
}

async function publishClusterSyncEvents(env: VkshopEnv, domain: ShardDomain): Promise<void> {
  const evtMap: Record<ShardDomain, Array<[string, string]>> = {
    catalog: [
      ['public', 'STORES_UPDATED'],
      ['admin:all', 'CATALOG_UPDATED'],
    ],
    control: [
      ['public', 'STORES_UPDATED'],
      ['public', 'PLATFORM_FEATURES_UPDATED'],
      ['admin', 'WHATSAPP_ACTIVITY'],
      ['admin:all', 'COMPLAINT_UPDATED'],
    ],
    orders: [
      ['admin', 'NEW_ORDER'],
      ['verifier', 'NEW_ORDER'],
      ['public', 'ORDER_STATUS_UPDATED'],
      ['public', 'CART_UPDATED'],
    ],
    customers: [
      ['admin', 'CUSTOMER_UPDATED'],
      ['public', 'WALLET_UPDATED'],
    ],
    inventory: [['public', 'CATALOG_UPDATED']],
    analytics: [['admin:all', 'ANALYTICS_UPDATED']],
  };
  const pairs = evtMap[domain] ?? [['public', 'CLUSTER_SYNC_UPDATED']];
  await Promise.all([
    ...pairs.map(([ch, ev]) => publishRealtimeEvent(env, ch, ev, { domain, syncedAt: new Date().toISOString() })),
    publishRealtimeEvent(env, 'public', 'CLUSTER_SYNC_UPDATED', { domain }),
  ]);
}

export async function replicateR2ObjectToPeers(
  env: VkshopEnv,
  opts: { objectKey: string; mimeType: string; bytes: Uint8Array },
  fetcher: typeof fetch = fetch
): Promise<void> {
  const secret = await resolveClusterSecret(env);
  if (!secret || opts.bytes.byteLength > 25 * 1024 * 1024) return;
  const selfName = typeof env.NODE_SERVICE_NAME === 'string' ? env.NODE_SERVICE_NAME.trim() : '';
  const peers = await env.DB_CONTROL.prepare(
    "SELECT service_name, worker_endpoint FROM service_registry WHERE resource_type = 'worker' AND is_enabled = 1 AND health_status != 'offline' AND worker_endpoint IS NOT NULL"
  )
    .all<{ service_name: string; worker_endpoint: string }>()
    .catch(() => ({ results: [] }));
  const externalPeers = (peers.results ?? []).filter((p) => isExternalLiveEndpoint(p.worker_endpoint, selfName, p.service_name));
  if (externalPeers.length === 0) return;

  await Promise.all(
    externalPeers.map(async (peer) => {
      const ep = peer.worker_endpoint.replace(/\/+$/, '');
      const copyBuf = new Uint8Array(opts.bytes).buffer;
      const form = new FormData();
      form.set('objectKey', opts.objectKey);
      form.set('mimeType', opts.mimeType || 'application/octet-stream');
      form.set('file', new File([copyBuf], opts.objectKey.split('/').pop() || 'asset.bin', { type: opts.mimeType }));
      const hdrs = await signInternalHeaders({
        secret,
        method: 'POST',
        path: '/api/v1/cluster/media-upload',
        bodyText: '',
      });
      await fetcher(`${ep}/api/v1/cluster/media-upload`, {
        method: 'POST',
        headers: hdrs,
        body: form,
        signal: peerTimeoutSignal(),
      }).catch(() => {});
    })
  );
}

export async function syncMissingR2ObjectsBetweenNodes(env: VkshopEnv, fetcher: typeof fetch = fetch): Promise<number> {
  if (!env.R2_PRIMARY) return 0;
  const secret = await resolveClusterSecret(env);
  if (!secret) return 0;

  const selfName = typeof env.NODE_SERVICE_NAME === 'string' ? env.NODE_SERVICE_NAME.trim() : '';
  const peers = await env.DB_CONTROL.prepare(
    "SELECT service_name, worker_endpoint FROM service_registry WHERE resource_type = 'worker' AND is_enabled = 1 AND health_status != 'offline' AND worker_endpoint IS NOT NULL"
  )
    .all<{ service_name: string; worker_endpoint: string }>()
    .catch(() => ({ results: [] }));
  const externalPeers = (peers.results ?? []).filter(
    (p) =>
      p.worker_endpoint.startsWith('https://') &&
      !p.worker_endpoint.startsWith('http://local-') &&
      (!selfName || p.service_name !== selfName)
  );
  if (externalPeers.length === 0) return 0;

  const activeObjs = await env.DB_CONTROL.prepare(
    "SELECT id, object_key, mime_type FROM storage_objects WHERE status = 'ACTIVE' ORDER BY created_at DESC LIMIT 120"
  )
    .all<{ id: string; object_key: string; mime_type: string }>()
    .catch(() => ({ results: [] }));
  const objs = activeObjs.results ?? [];
  if (objs.length === 0) return 0;

  let mirrored = 0;

  // 1. Pull objects present on Peer but missing in local R2_PRIMARY
  for (const obj of objs) {
    const localHead = await env.R2_PRIMARY.head(obj.object_key).catch(() => null);
    if (localHead) continue;
    for (const peer of externalPeers) {
      const ep = peer.worker_endpoint.replace(/\/+$/, '');
      const mediaPath = `/api/v1/cluster/media/${encodeURIComponent(obj.id)}`;
      const hdrs = await signInternalHeaders({ secret, method: 'GET', path: mediaPath });
      const res = await fetcher(`${ep}${mediaPath}`, { headers: hdrs }).catch(() => null);
      if (res && res.ok) {
        const buf = await res.arrayBuffer();
        await env.R2_PRIMARY.put(obj.object_key, buf, { httpMetadata: { contentType: obj.mime_type } });
        mirrored += 1;
        break;
      }
    }
  }

  // 2. Push objects present in local R2_PRIMARY that any Peer is missing
  const allKeys = objs.map((o) => o.object_key);
  for (const peer of externalPeers) {
    const ep = peer.worker_endpoint.replace(/\/+$/, '');
    const chkBody = JSON.stringify({ keys: allKeys });
    const chkHdrs = await signInternalHeaders({ secret, method: 'POST', path: '/api/v1/cluster/media-sync-check', bodyText: chkBody });
    const chkRes = await fetcher(`${ep}/api/v1/cluster/media-sync-check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...chkHdrs },
      body: chkBody,
    }).catch(() => null);
    if (!chkRes || !chkRes.ok) continue;
    const chkJson = (await chkRes.json().catch(() => null)) as { data?: { missingKeys?: string[] } } | null;
    const missingSet = new Set(chkJson?.data?.missingKeys ?? []);
    for (const obj of objs) {
      if (!missingSet.has(obj.object_key)) continue;
      const localObj = await env.R2_PRIMARY.get(obj.object_key).catch(() => null);
      if (!localObj) continue;
      const buf = await localObj.arrayBuffer();
      const form = new FormData();
      form.set('objectKey', obj.object_key);
      form.set('mimeType', obj.mime_type || 'application/octet-stream');
      form.set('file', new File([buf], obj.object_key.split('/').pop() || 'asset.bin', { type: obj.mime_type }));
      const upHdrs = await signInternalHeaders({ secret, method: 'POST', path: '/api/v1/cluster/media-upload', bodyText: '' });
      const upRes = await fetcher(`${ep}/api/v1/cluster/media-upload`, {
        method: 'POST',
        headers: upHdrs,
        body: form,
      }).catch(() => null);
      if (upRes?.ok) mirrored += 1;
    }
  }

  return mirrored;
}

function detectMutationDomains(reqPath: string): ShardDomain[] {
  if (reqPath.startsWith('/api/v1/cart')) {
    return ['orders'];
  }
  if (reqPath.startsWith('/api/v1/orders') || reqPath.startsWith('/api/v1/payments') || reqPath.startsWith('/api/v1/returns')) {
    return ['orders', 'inventory', 'customers', 'control'];
  }
  if (reqPath.startsWith('/api/v1/verifier')) {
    return ['orders', 'customers', 'control'];
  }
  if (reqPath.startsWith('/api/v1/auth') || reqPath.startsWith('/api/v1/customers')) {
    return ['customers', 'control'];
  }
  if (reqPath.startsWith('/api/v1/seller') || reqPath.startsWith('/api/v1/sellers') || reqPath.startsWith('/api/v1/stores')) {
    return ['control', 'catalog', 'inventory', 'orders'];
  }
  if (reqPath.startsWith('/api/v1/products') || reqPath.startsWith('/api/v1/categories')) {
    return ['catalog', 'inventory'];
  }
  if (reqPath.startsWith('/api/v1/storage/reserve') || reqPath.startsWith('/api/v1/storage/upload') || reqPath.startsWith('/api/v1/storage/commit')) {
    return ['control'];
  }
  if (
    reqPath.startsWith('/api/v1/admin/infra/workers/health-all') ||
    reqPath.startsWith('/api/v1/admin/infra/cluster/sync-all') ||
    reqPath.startsWith('/api/v1/admin/backups')
  ) {
    return [];
  }
  if (reqPath.startsWith('/api/v1/admin')) {
    return ['control', 'catalog', 'customers', 'orders', 'inventory'];
  }
  return [];
}

function detectDeleteTombstone(method: string, reqPath: string): DeleteTombstone | null {
  if (method.toUpperCase() !== 'DELETE') return null;
  const match = (rx: RegExp) => reqPath.match(rx)?.[1];
  let id: string | undefined;
  if ((id = match(/^\/api\/v1\/(?:admin|seller)\/products\/([^/]+)$/))) {
    return { domain: 'catalog', table: 'products', column: 'id', value: id };
  }
  if ((id = match(/^\/api\/v1\/cart\/items\/([^/]+)$/))) {
    return { domain: 'orders', table: 'cart_items', column: 'id', value: id };
  }
  if ((id = match(/^\/api\/v1\/customers\/addresses\/([^/]+)$/))) {
    return { domain: 'customers', table: 'customer_addresses', column: 'id', value: id };
  }
  if ((id = match(/^\/api\/v1\/admin\/banners\/([^/]+)$/))) {
    return { domain: 'control', table: 'banners', column: 'id', value: id };
  }
  if ((id = match(/^\/api\/v1\/admin\/brands\/([^/]+)$/))) {
    return { domain: 'catalog', table: 'brands', column: 'id', value: id };
  }
  if ((id = match(/^\/api\/v1\/admin\/notices\/([^/]+)$/))) {
    return { domain: 'control', table: 'seller_notices', column: 'id', value: id };
  }
  if ((id = match(/^\/api\/v1\/seller\/verifiers\/([^/]+)$/))) {
    return { domain: 'control', table: 'seller_verifiers', column: 'id', value: id };
  }
  return null;
}

/**
 * Replicates newly written domain tables & deletes asynchronously in waitUntil()
 * using per-domain coalescing so rapid sequential writes never get dropped and
 * users/sellers/verifiers see changes live across ALL websites.
 */
export async function replicateDomainMutationsInBackground(
  env: VkshopEnv,
  method: string,
  reqPath: string,
  fetcher: typeof fetch = fetch
): Promise<void> {
  const cfg = await getClusterConfig(env);
  if (!cfg.autoReplicateOnWrite) return;
  const secret = await resolveClusterSecret(env);
  if (!secret) return;

  const tombstone = detectDeleteTombstone(method, reqPath);
  if (tombstone) {
    await broadcastDeletesToPeers(env, [tombstone], [], fetcher).catch(() => {});
  }

  const targetDomains = detectMutationDomains(reqPath);
  if (targetDomains.length === 0) return;

  const rawControl = unwrapD1(env.DB_CONTROL);
  let inFlight = IN_FLIGHT_DOMAIN_SYNC.get(rawControl);
  if (!inFlight) {
    inFlight = new Set();
    IN_FLIGHT_DOMAIN_SYNC.set(rawControl, inFlight);
  }
  let dirtyQueue = DIRTY_DOMAIN_REQUEUE.get(rawControl);
  if (!dirtyQueue) {
    dirtyQueue = new Set();
    DIRTY_DOMAIN_REQUEUE.set(rawControl, dirtyQueue);
  }

  const selfName = typeof env.NODE_SERVICE_NAME === 'string' ? env.NODE_SERVICE_NAME.trim() : '';
  const peers = await env.DB_CONTROL.prepare(
    "SELECT service_name, worker_endpoint FROM service_registry WHERE resource_type = 'worker' AND is_enabled = 1 AND health_status != 'offline' AND worker_endpoint IS NOT NULL"
  )
    .all<{ service_name: string; worker_endpoint: string }>()
    .catch(() => ({ results: [] }));

  const externalPeers = (peers.results ?? []).filter((p) => isExternalLiveEndpoint(p.worker_endpoint, selfName, p.service_name));
  if (externalPeers.length === 0) return;

  for (const domain of targetDomains) {
    if (inFlight.has(domain)) {
      dirtyQueue.add(domain);
      continue;
    }
    inFlight.add(domain);
    try {
      do {
        dirtyQueue.delete(domain);
        const db = getLocalDomainDb(env, domain);
        if (!db) break;
        const tables = await listDomainTableNames(db);
        const sinceIso = new Date(Date.now() - 5 * 60_000).toISOString();
        const snapshot = await exportShardSnapshot(db, domain, tables, { sinceIso });
        const hasAnyRows = Object.values(snapshot.tables).some((rows) => rows.length > 0);
        if (!hasAnyRows) continue;
        const bodyText = JSON.stringify({ domain, snapshot });
        await Promise.all(
          externalPeers.map(async (peer) => {
            const ep = peer.worker_endpoint.replace(/\/+$/, '');
            const hdrs = await signInternalHeaders({ secret, method: 'POST', path: '/api/v1/cluster/replicate', bodyText });
            await fetcher(`${ep}/api/v1/cluster/replicate`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...hdrs },
              body: bodyText,
              signal: peerTimeoutSignal(),
            }).catch(() => {});
          })
        );
      } while (dirtyQueue.has(domain));
    } finally {
      inFlight.delete(domain);
    }
  }
}
