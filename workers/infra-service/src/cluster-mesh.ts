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
const SELF_ANNOUNCED = new WeakSet<D1Database>();
const LAST_HEARTBEAT_REQ_COUNT = new WeakMap<D1Database, number>();
const LAST_DOMAIN_SYNC_AT = new WeakMap<D1Database, Map<string, number>>();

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
         AND name NOT IN ('migration_versions', 'd1_migrations')
       ORDER BY name ASC`
    )
    .all<{ name: string }>();
  return (res.results ?? []).map((r) => r.name).filter((n) => /^[a-z_][a-z0-9_]*$/i.test(n));
}

export async function getClusterConfig(env: VkshopEnv): Promise<ClusterConfig> {
  try {
    const row = await env.DB_CONTROL.prepare(
      "SELECT setting_value_json FROM system_settings WHERE setting_key = 'cluster_config'"
    ).first<{ setting_value_json: string }>();
    if (row?.setting_value_json) {
      return { ...DEFAULT_CLUSTER_CONFIG, ...(JSON.parse(row.setting_value_json) as Partial<ClusterConfig>) };
    }
  } catch {
    // ignore before table init
  }
  return { ...DEFAULT_CLUSTER_CONFIG };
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
    accountUuid = `acc_${crypto.randomUUID().slice(0, 12)}`;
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

  // Ensure primary local node exists in local DB_CONTROL
  if (!SELF_ANNOUNCED.has(rawControl)) {
    SELF_ANNOUNCED.add(rawControl);
    if (publicUrl || env.R2_PRIMARY) {
      await upsertClusterNode(env, {
        accountName: cfAccId === 'primary-worker-account' ? 'Primary Cloudflare Account' : `Cloudflare (${cfAccId.slice(0, 8)})`,
        cloudflareAccountId: cfAccId,
        serviceName,
        workerEndpoint: publicUrl || 'http://local-primary.internal',
        nodeKey: `self:${cfAccId}:${serviceName}`,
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

  // Periodically update local request counter & announce/heartbeat to Hub if separate worker
  const lastReported = LAST_HEARTBEAT_REQ_COUNT.get(rawControl) ?? 0;
  if (counters.workersRequestsToday - lastReported >= 20) {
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
    ROUTE_CACHE.set(rawControl, { expiresAt: Date.now() + 5000, payload: info });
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

  // Export Verifiable Domain D1 Snapshot for Cross-Worker Sharing
  app.get('/cluster/snapshot/:domain', async (c) => {
    await authorizePeerOrSuperAdmin(c, '');
    const domain = c.req.param('domain') as ShardDomain;
    const db = getLocalDomainDb(c.env, domain);
    if (!db) throw new AppError(`Invalid domain: ${domain}`, 400, 'INVALID_DOMAIN');

    const tables = await listDomainTableNames(db);
    const snapshot = await exportShardSnapshot(db, domain, tables);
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
      invalidateFirewallPolicyCache(unwrapD1(c.env.DB_CONTROL));
    }
    if (body.domain === 'catalog' || body.domain === 'control') {
      await syncCatalogToR2Snapshot(c.env).catch(() => {});
    }
    await c.env.DB_CONTROL.prepare(
      `INSERT INTO cluster_sync_log (id, node_id, domain_name, direction, rows_synced, checksum_sha256, status)
       VALUES (?, 'local', ?, 'pull', ?, ?, 'SUCCESS')`
    )
      .bind(`syn_${crypto.randomUUID()}`, body.domain, res.restoredRows, body.snapshot.checksumSha256)
      .run()
      .catch(() => {});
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
  options?: { domains?: ShardDomain[]; fetcher?: typeof fetch }
): Promise<{
  peersSynced: number;
  domainsSynced: number;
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
    return { peersSynced: 0, domainsSynced: domains.length, pullReport, syncReport };
  }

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
        const snapRes = await fetcher(`${endpoint}${snapPath}`, { headers: hdrs });
        if (!snapRes.ok) {
          pullReport.push({ peerId: peer.id, serviceName: peer.service_name, domain, status: 'FAILED' });
          continue;
        }
        const snapJson = (await snapRes.json()) as { data?: { snapshot?: BackupSnapshot } };
        if (!snapJson.data?.snapshot) continue;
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
    const snapshot = await exportShardSnapshot(db, domain, tables);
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

  return {
    peersSynced: externalPeers.length,
    domainsSynced: domains.length,
    pullReport,
    syncReport,
  };
}

/**
 * Replicates newly written domain tables asynchronously in waitUntil() so data stays live
 * between Hub and Peers in both directions without blocking user response latency.
 */
export async function replicateDomainMutationsInBackground(
  env: VkshopEnv,
  reqPath: string,
  fetcher: typeof fetch = fetch
): Promise<void> {
  const cfg = await getClusterConfig(env);
  if (!cfg.autoReplicateOnWrite) return;
  const secret = await resolveClusterSecret(env);
  if (!secret) return;

  const targetDomains = new Set<ShardDomain>();
  if (reqPath.startsWith('/api/v1/orders') || reqPath.startsWith('/api/v1/cart') || reqPath.startsWith('/api/v1/payments') || reqPath.startsWith('/api/v1/returns')) {
    targetDomains.add('orders');
    targetDomains.add('inventory');
    targetDomains.add('customers');
  } else if (reqPath.startsWith('/api/v1/auth') || reqPath.startsWith('/api/v1/customers')) {
    targetDomains.add('customers');
    targetDomains.add('control');
  } else if (reqPath.startsWith('/api/v1/products') || reqPath.startsWith('/api/v1/categories') || reqPath.startsWith('/api/v1/stores')) {
    targetDomains.add('catalog');
  } else if (reqPath.startsWith('/api/v1/sellers') || reqPath.startsWith('/api/v1/admin') || reqPath.startsWith('/api/v1/verifier')) {
    targetDomains.add('control');
    targetDomains.add('orders');
  } else {
    return;
  }

  const rawControl = unwrapD1(env.DB_CONTROL);
  let domainTimers = LAST_DOMAIN_SYNC_AT.get(rawControl);
  if (!domainTimers) {
    domainTimers = new Map();
    LAST_DOMAIN_SYNC_AT.set(rawControl, domainTimers);
  }

  const now = Date.now();
  const domainsToPush = [...targetDomains].filter((d) => now - (domainTimers!.get(d) ?? 0) > 2500);
  if (domainsToPush.length === 0) return;
  for (const d of domainsToPush) domainTimers.set(d, now);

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
  if (externalPeers.length === 0) return;

  for (const domain of domainsToPush) {
    const db = getLocalDomainDb(env, domain);
    if (!db) continue;
    const tables = await listDomainTableNames(db);
    const snapshot = await exportShardSnapshot(db, domain, tables);
    const bodyText = JSON.stringify({ domain, snapshot });
    await Promise.all(
      externalPeers.map(async (peer) => {
        const ep = peer.worker_endpoint.replace(/\/+$/, '');
        const hdrs = await signInternalHeaders({ secret, method: 'POST', path: '/api/v1/cluster/replicate', bodyText });
        await fetcher(`${ep}/api/v1/cluster/replicate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...hdrs },
          body: bodyText,
        }).catch(() => {});
      })
    );
  }
}
