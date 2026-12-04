import {
  applyMigrations,
  RemoteD1Database,
  listRemoteCloudflareAccountD1Databases,
  selectHealthyD1Shard,
  type D1ShardRecord,
} from '@vkshop/database';
import {
  AppError,
  STRICT_D1_MAX_DATABASES_PER_ACCOUNT,
  STRICT_R2_BUCKET_CAP_BYTES,
  okEnvelope,
  type ShardDomain,
} from '@vkshop/shared';
import { d1ShardRegisterSchema, workerNodeRegisterSchema } from '@vkshop/validation';
import { Hono } from 'hono';
import type { GatewayVariables, VkshopEnv } from '../../gateway/src/env.ts';
import { BUNDLED_MIGRATIONS } from '../../gateway/src/generated-migrations.ts';
import { createClusterMeshRoutes, getClusterConfig } from './cluster-mesh.ts';
import { createFirewallRoutes, getLocalFirewallStats, refreshFirewallPolicyFromDb } from './firewall-shield.ts';
import { unwrapD1 } from '../../gateway/src/free-tier-guard.ts';

function resolveCfApiToken(env: VkshopEnv, credentialRef: string): string | null {
  if (!env.CF_API_TOKENS) return null;
  try {
    const map = JSON.parse(env.CF_API_TOKENS) as Record<string, string>;
    return map[credentialRef] ?? null;
  } catch {
    return null;
  }
}

function getBoundLocalDb(env: VkshopEnv, bindingName: string): D1Database | null {
  if (bindingName === 'DB_CONTROL') return env.DB_CONTROL;
  if (bindingName === 'DB_CUSTOMERS') return env.DB_CUSTOMERS;
  if (bindingName === 'DB_CATALOG') return env.DB_CATALOG;
  if (bindingName === 'DB_ORDERS') return env.DB_ORDERS;
  if (bindingName === 'DB_INVENTORY') return env.DB_INVENTORY;
  if (bindingName === 'DB_ANALYTICS') return env.DB_ANALYTICS;
  return null;
}

function requireSuperAdmin(session: GatewayVariables['session']): NonNullable<GatewayVariables['session']> {
  if (!session || session.role !== 'super_admin') {
    throw new AppError('Only Super Admin can manage multi-account Cloudflare infrastructure.', 403, 'FORBIDDEN');
  }
  return session;
}

export function createInfraRoutes(deps?: { fetchFn?: typeof fetch }) {
  const app = new Hono<{ Bindings: VkshopEnv; Variables: GatewayVariables }>();
  const fetcher = deps?.fetchFn;

  // Unified Multi-Account Infrastructure Overview (Accounts + Shared R2 Buckets + D1 Databases + Workers)
  app.get('/admin/infra/overview', async (c) => {
    requireSuperAdmin(c.get('session'));
    const [accountsRes, bucketsRes, shardsRes, workersRes, clusterConfig, syncLogsRes, edgeFirewallPolicy] = await Promise.all([
      c.env.DB_CONTROL.prepare('SELECT * FROM cloudflare_accounts ORDER BY priority ASC, created_at ASC').all(),
      c.env.DB_CONTROL.prepare(
        `SELECT b.*, a.account_name, a.cloudflare_account_id
         FROM storage_buckets b JOIN cloudflare_accounts a ON a.id = b.account_uuid
         ORDER BY b.priority ASC`
      ).all(),
      c.env.DB_CONTROL.prepare(
        `SELECT s.*, a.account_name, a.cloudflare_account_id, a.credential_ref
         FROM database_shards s JOIN cloudflare_accounts a ON a.id = s.account_uuid
         ORDER BY s.domain_name ASC, s.priority ASC`
      ).all(),
      c.env.DB_CONTROL.prepare(
        `SELECT sr.*, a.account_name, a.cloudflare_account_id
         FROM service_registry sr JOIN cloudflare_accounts a ON a.id = sr.account_uuid
         WHERE sr.resource_type = 'worker'
         ORDER BY sr.priority ASC`
      ).all(),
      getClusterConfig(c.env),
      c.env.DB_CONTROL.prepare('SELECT * FROM cluster_sync_log ORDER BY synced_at DESC LIMIT 25')
        .all()
        .catch(() => ({ results: [] })),
      refreshFirewallPolicyFromDb(unwrapD1(c.env.DB_CONTROL)),
    ]);

    const accounts = accountsRes.results ?? [];
    const buckets = bucketsRes.results ?? [];
    const d1Shards = shardsRes.results ?? [];
    const workers = workersRes.results ?? [];

    const totalR2CapacityBytes = buckets.reduce(
      (s, b) => s + (b.is_enabled ? Math.min(Number(b.max_capacity_bytes ?? 0), STRICT_R2_BUCKET_CAP_BYTES) : 0),
      0
    );
    const totalR2UsedBytes = buckets.reduce((s, b) => s + Number(b.used_bytes ?? 0), 0);
    const totalD1ReadCapacityDaily = d1Shards.reduce(
      (s, d) => s + (d.is_enabled ? Number(d.max_rows_read_daily ?? 4_500_000) : 0),
      0
    );
    const totalD1WriteCapacityDaily = d1Shards.reduce(
      (s, d) => s + (d.is_enabled ? Number(d.max_rows_written_daily ?? 85_000) : 0),
      0
    );
    const pooledWorkersDailyRequestsCap = workers.reduce(
      (s, w) => s + (w.is_enabled !== 0 && w.health_status !== 'offline' ? Number(w.max_requests_daily ?? 95_000) : 0),
      0
    );
    const pooledWorkersRequestsToday = workers.reduce(
      (s, w) => s + Number(w.requests_today ?? 0),
      0
    );
    const pooledWorkersObsCap = workers.reduce(
      (s, w) => s + (w.is_enabled !== 0 && w.health_status !== 'offline' ? Number(w.max_observability_daily ?? 180_000) : 0),
      0
    );
    const pooledWorkersObsToday = workers.reduce(
      (s, w) => s + Number(w.observability_events_today ?? 0),
      0
    );

    return c.json(
      okEnvelope(
        {
          accounts,
          buckets,
          d1Shards,
          workers,
          clusterConfig,
          edgeFirewallPolicy,
          localFirewallStats: getLocalFirewallStats(unwrapD1(c.env.DB_CONTROL)),
          recentSyncLogs: syncLogsRes.results ?? [],
          strictRules: {
            maxR2BytesPerBucket: STRICT_R2_BUCKET_CAP_BYTES,
            maxR2BucketsPerAccount: 1,
            maxD1PerAccount: STRICT_D1_MAX_DATABASES_PER_ACCOUNT,
            totalProjectCostUsd: 0,
          },
          pooledTotals: {
            totalAccounts: accounts.length,
            totalBuckets: buckets.length,
            totalR2CapacityBytes,
            totalR2UsedBytes,
            totalD1Databases: d1Shards.length,
            totalD1ReadCapacityDaily,
            totalD1WriteCapacityDaily,
            totalWorkers: workers.length,
            pooledWorkersDailyRequestsCap,
            pooledWorkersRequestsToday,
            pooledWorkersObsCap,
            pooledWorkersObsToday,
          },
        },
        c.get('requestId')
      )
    );
  });

  // Verify a Cloudflare Account via CF REST API & list its available D1 databases
  app.post('/admin/infra/accounts/:id/verify', async (c) => {
    requireSuperAdmin(c.get('session'));
    const acc = await c.env.DB_CONTROL.prepare('SELECT * FROM cloudflare_accounts WHERE id = ?')
      .bind(c.req.param('id'))
      .first<{ id: string; cloudflare_account_id: string; credential_ref: string }>();
    if (!acc) throw new AppError('Cloudflare account not found.', 404, 'ACCOUNT_NOT_FOUND');

    const token = resolveCfApiToken(c.env, acc.credential_ref);
    if (!token) {
      throw new AppError(
        `API token for credential_ref "${acc.credential_ref}" is not set in CF_API_TOKENS secret.`,
        400,
        'CF_API_TOKEN_MISSING'
      );
    }

    const remoteDbs = await listRemoteCloudflareAccountD1Databases({
      accountId: acc.cloudflare_account_id,
      apiToken: token,
      fetchFn: fetcher,
    });

    await c.env.DB_CONTROL.prepare(
      `UPDATE cloudflare_accounts SET health_status = 'healthy', last_checked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
    )
      .bind(acc.id)
      .run();

    return c.json(
      okEnvelope(
        {
          verified: true,
          accountId: acc.id,
          discoveredD1Count: remoteDbs.length,
          discoveredD1Databases: remoteDbs,
        },
        c.get('requestId')
      )
    );
  });

  // Connect N Shared D1 SQL Databases across ANY registered Cloudflare Account
  app.post('/admin/infra/d1-shards', async (c) => {
    const actor = requireSuperAdmin(c.get('session'));
    const body = d1ShardRegisterSchema.parse(await c.req.json());

    const acc = await c.env.DB_CONTROL.prepare('SELECT id, max_d1_databases FROM cloudflare_accounts WHERE id = ?')
      .bind(body.accountUuid)
      .first<{ id: string; max_d1_databases: number }>();
    if (!acc) throw new AppError('Cloudflare account not found.', 404, 'ACCOUNT_NOT_FOUND');

    const countRow = await c.env.DB_CONTROL.prepare(
      'SELECT COUNT(*) AS cnt FROM database_shards WHERE account_uuid = ?'
    )
      .bind(body.accountUuid)
      .first<{ cnt: number }>();
    const maxPerAcc = Math.min(STRICT_D1_MAX_DATABASES_PER_ACCOUNT, acc.max_d1_databases || 10);
    if ((countRow?.cnt ?? 0) >= maxPerAcc) {
      throw new AppError(
        `Free-tier D1 limit reached for this Cloudflare account (${maxPerAcc} databases max). Connect another Cloudflare account to add more D1 databases at $0 cost.`,
        409,
        'ACCOUNT_D1_LIMIT_REACHED'
      );
    }

    const id = `shard_${crypto.randomUUID()}`;
    const isExternal = getBoundLocalDb(c.env, body.bindingName) ? 0 : 1;

    await c.env.DB_CONTROL.batch([
      c.env.DB_CONTROL.prepare(
        `INSERT INTO database_shards (
          id, account_uuid, domain_name, d1_database_id, binding_name, is_primary, verified_primary,
          health_status, priority, max_rows_read_daily, max_rows_written_daily, max_storage_bytes, is_external_api, is_enabled
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'healthy', ?, ?, ?, ?, ?, 1)`
      ).bind(
        id,
        body.accountUuid,
        body.domainName,
        body.d1DatabaseId,
        body.bindingName,
        body.isPrimary ? 1 : 0,
        body.isPrimary ? 1 : 0,
        body.priority,
        body.maxRowsReadDaily,
        body.maxRowsWrittenDaily,
        body.maxStorageBytes,
        isExternal
      ),
      c.env.DB_CONTROL.prepare(
        `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json)
         VALUES (?, ?, ?, 'D1_SHARD_CONNECTED', 'database_shard', ?, ?)`
      ).bind(
        `aud_${crypto.randomUUID()}`,
        actor.sub,
        actor.role,
        id,
        JSON.stringify({ domainName: body.domainName, d1DatabaseId: body.d1DatabaseId, accountUuid: body.accountUuid })
      ),
    ]);

    return c.json(okEnvelope({ id, ...body, isExternalApi: Boolean(isExternal) }, c.get('requestId')), 201);
  });

  app.patch('/admin/infra/d1-shards/:id', async (c) => {
    const actor = requireSuperAdmin(c.get('session'));
    const shardId = c.req.param('id');
    const body = (await c.req.json()) as {
      isEnabled?: boolean;
      isPrimary?: boolean;
      priority?: number;
      maxRowsReadDaily?: number;
      maxRowsWrittenDaily?: number;
      healthStatus?: 'healthy' | 'degraded' | 'offline';
    };

    const existing = await c.env.DB_CONTROL.prepare('SELECT id, domain_name FROM database_shards WHERE id = ?')
      .bind(shardId)
      .first<{ id: string; domain_name: string }>();
    if (!existing) throw new AppError('D1 shard not found.', 404, 'SHARD_NOT_FOUND');

    const stmts: D1PreparedStatement[] = [];
    if (body.isPrimary) {
      stmts.push(
        c.env.DB_CONTROL.prepare('UPDATE database_shards SET is_primary = 0 WHERE domain_name = ?').bind(
          existing.domain_name
        )
      );
    }
    stmts.push(
      c.env.DB_CONTROL.prepare(
        `UPDATE database_shards
         SET is_enabled = COALESCE(?, is_enabled),
             is_primary = COALESCE(?, is_primary),
             verified_primary = COALESCE(?, verified_primary),
             priority = COALESCE(?, priority),
             max_rows_read_daily = COALESCE(?, max_rows_read_daily),
             max_rows_written_daily = COALESCE(?, max_rows_written_daily),
             health_status = COALESCE(?, health_status)
         WHERE id = ?`
      ).bind(
        typeof body.isEnabled === 'boolean' ? (body.isEnabled ? 1 : 0) : null,
        typeof body.isPrimary === 'boolean' ? (body.isPrimary ? 1 : 0) : null,
        typeof body.isPrimary === 'boolean' ? (body.isPrimary ? 1 : 0) : null,
        body.priority ?? null,
        body.maxRowsReadDaily ?? null,
        body.maxRowsWrittenDaily ?? null,
        body.healthStatus ?? null,
        shardId
      ),
      c.env.DB_CONTROL.prepare(
        `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json)
         VALUES (?, ?, ?, 'D1_SHARD_UPDATED', 'database_shard', ?, ?)`
      ).bind(`aud_${crypto.randomUUID()}`, actor.sub, actor.role, shardId, JSON.stringify(body))
    );

    await c.env.DB_CONTROL.batch(stmts);
    return c.json(okEnvelope({ updated: true, shardId }, c.get('requestId')));
  });

  // Live Health Check on Local or Remote Multi-Account D1 Database
  app.post('/admin/infra/d1-shards/:id/health-check', async (c) => {
    requireSuperAdmin(c.get('session'));
    const shard = await c.env.DB_CONTROL.prepare(
      `SELECT s.*, a.cloudflare_account_id, a.credential_ref
       FROM database_shards s JOIN cloudflare_accounts a ON a.id = s.account_uuid
       WHERE s.id = ?`
    )
      .bind(c.req.param('id'))
      .first<D1ShardRecord>();
    if (!shard) throw new AppError('D1 shard not found.', 404, 'SHARD_NOT_FOUND');

    const start = Date.now();
    let health: 'healthy' | 'offline' = 'healthy';
    let errMsg: string | null = null;

    try {
      const localDb = getBoundLocalDb(c.env, shard.binding_name);
      if (localDb) {
        await localDb.prepare('SELECT 1 AS ok').first();
      } else {
        const token = resolveCfApiToken(c.env, shard.credential_ref);
        if (!token) throw new Error(`Missing CF_API_TOKENS entry for credential_ref "${shard.credential_ref}"`);
        const remote = new RemoteD1Database({
          accountId: shard.cloudflare_account_id,
          databaseId: shard.d1_database_id,
          apiToken: token,
          fetchFn: fetcher,
        });
        await remote.prepare('SELECT 1 AS ok').first();
      }
    } catch (e) {
      health = 'offline';
      errMsg = e instanceof Error ? e.message : 'Health check failed';
    }

    const latencyMs = Math.max(1, Date.now() - start);
    await c.env.DB_CONTROL.batch([
      c.env.DB_CONTROL.prepare(
        `UPDATE database_shards SET health_status = ?, last_checked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
      ).bind(health, shard.id),
      c.env.DB_CONTROL.prepare(
        `INSERT INTO service_health (id, resource_id, resource_kind, status, latency_ms, error_message)
         VALUES (?, ?, 'd1', ?, ?, ?)`
      ).bind(`hlth_${crypto.randomUUID()}`, shard.id, health, latencyMs, errMsg),
    ]);

    return c.json(
      okEnvelope({ shardId: shard.id, status: health, latencyMs, errorMessage: errMsg }, c.get('requestId'))
    );
  });

  // Apply Domain SQL Migrations onto a Remote Secondary Cloudflare D1 Database via D1 HTTP API
  app.post('/admin/infra/d1-shards/:id/migrate', async (c) => {
    const actor = requireSuperAdmin(c.get('session'));
    const shard = await c.env.DB_CONTROL.prepare(
      `SELECT s.*, a.cloudflare_account_id, a.credential_ref
       FROM database_shards s JOIN cloudflare_accounts a ON a.id = s.account_uuid
       WHERE s.id = ?`
    )
      .bind(c.req.param('id'))
      .first<D1ShardRecord>();
    if (!shard) throw new AppError('D1 shard not found.', 404, 'SHARD_NOT_FOUND');

    const localDb = getBoundLocalDb(c.env, shard.binding_name);
    let targetDb: D1Database;
    if (localDb) {
      targetDb = localDb;
    } else {
      const token = resolveCfApiToken(c.env, shard.credential_ref);
      if (!token) {
        throw new AppError(
          `Missing API token for credential_ref "${shard.credential_ref}" in CF_API_TOKENS.`,
          400,
          'CF_API_TOKEN_MISSING'
        );
      }
      targetDb = new RemoteD1Database({
        accountId: shard.cloudflare_account_id,
        databaseId: shard.d1_database_id,
        apiToken: token,
        fetchFn: fetcher,
      });
    }

    const migs = BUNDLED_MIGRATIONS[shard.domain_name as ShardDomain];
    if (!migs) throw new AppError('Unsupported D1 shard domain.', 400, 'INVALID_DOMAIN');

    const res = await applyMigrations(targetDb, migs);
    await c.env.DB_CONTROL.prepare(
      `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json)
       VALUES (?, ?, ?, 'D1_SHARD_MIGRATED', 'database_shard', ?, ?)`
    )
      .bind(`aud_${crypto.randomUUID()}`, actor.sub, actor.role, shard.id, JSON.stringify(res))
      .run();

    return c.json(okEnvelope({ shardId: shard.id, domain: shard.domain_name, ...res }, c.get('requestId')));
  });

  // Select Active Healthy D1 Route for a Domain (demonstrates live failover when primary approaches free limit)
  app.get('/admin/infra/d1-route/:domain/:op', async (c) => {
    requireSuperAdmin(c.get('session'));
    const domain = c.req.param('domain');
    const op = c.req.param('op') === 'write' ? 'write' : 'read';
    const shardsRes = await c.env.DB_CONTROL.prepare(
      `SELECT s.*, a.cloudflare_account_id, a.credential_ref
       FROM database_shards s JOIN cloudflare_accounts a ON a.id = s.account_uuid
       WHERE s.domain_name = ?`
    )
      .bind(domain)
      .all<D1ShardRecord>();
    const chosen = selectHealthyD1Shard(shardsRes.results ?? [], domain, op);
    if (!chosen) {
      throw new AppError(
        `All D1 databases for "${domain}" have reached their $0 free-tier cap or are offline. Attach another Cloudflare account + D1 database.`,
        503,
        'NO_HEALTHY_D1_SHARD'
      );
    }
    return c.json(okEnvelope({ selectedShard: chosen, operation: op }, c.get('requestId')));
  });

  // Connect & Health-Ping External Worker Nodes across Multiple Cloudflare Accounts
  app.post('/admin/infra/workers', async (c) => {
    const actor = requireSuperAdmin(c.get('session'));
    const body = workerNodeRegisterSchema.parse(await c.req.json());
    const id = `wrk_${crypto.randomUUID()}`;
    await c.env.DB_CONTROL.batch([
      c.env.DB_CONTROL.prepare(
        `INSERT INTO service_registry (id, account_uuid, service_name, resource_type, worker_endpoint, credential_ref, priority)
         VALUES (?, ?, ?, 'worker', ?, ?, ?)`
      ).bind(id, body.accountUuid, body.serviceName, body.workerEndpoint, body.credentialRef, body.priority),
      c.env.DB_CONTROL.prepare(
        `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json)
         VALUES (?, ?, ?, 'WORKER_NODE_CONNECTED', 'service_registry', ?, ?)`
      ).bind(`aud_${crypto.randomUUID()}`, actor.sub, actor.role, id, JSON.stringify(body)),
    ]);
    return c.json(okEnvelope({ id, ...body }, c.get('requestId')), 201);
  });

  app.post('/admin/infra/workers/:id/ping', async (c) => {
    requireSuperAdmin(c.get('session'));
    const wrk = await c.env.DB_CONTROL.prepare(
      "SELECT * FROM service_registry WHERE id = ? AND resource_type = 'worker'"
    )
      .bind(c.req.param('id'))
      .first<{ id: string; worker_endpoint: string | null }>();
    if (!wrk || !wrk.worker_endpoint) throw new AppError('Worker node not found.', 404, 'WORKER_NOT_FOUND');

    const start = Date.now();
    let health: 'healthy' | 'degraded' | 'offline' = 'healthy';
    let statusCode = 0;
    try {
      const target = `${wrk.worker_endpoint.replace(/\/+$/, '')}/api/v1/health`;
      const res = await (fetcher ?? fetch)(target);
      statusCode = res.status;
      if (!res.ok) health = res.status >= 500 ? 'offline' : 'degraded';
    } catch {
      health = 'offline';
    }
    const latencyMs = Math.max(1, Date.now() - start);
    await c.env.DB_CONTROL.prepare(
      `UPDATE service_registry SET health_status = ?, last_checked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
    )
      .bind(health, wrk.id)
      .run();
    return c.json(okEnvelope({ id: wrk.id, status: health, statusCode, latencyMs }, c.get('requestId')));
  });

  app.delete('/admin/infra/workers/:id', async (c) => {
    requireSuperAdmin(c.get('session'));
    await c.env.DB_CONTROL.prepare('DELETE FROM service_registry WHERE id = ?').bind(c.req.param('id')).run();
    return c.json(okEnvelope({ deleted: true }, c.get('requestId')));
  });

  app.route('/', createClusterMeshRoutes(deps));
  app.route('/', createFirewallRoutes(deps));

  return app;
}
