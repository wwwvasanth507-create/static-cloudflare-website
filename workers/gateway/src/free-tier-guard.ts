import {
  AppError,
  DEFAULT_ZERO_COST_RULES,
  OFFICIAL_CLOUDFLARE_FREE_LIMITS,
  getIstDateKeys,
  type CloudflareFreeTierRules,
  type FreeTierUsageCounters,
} from '@vkshop/shared';
import type { VkshopEnv } from './env.ts';

const USAGE_R2_KEY = '_system/free-tier-usage.json';
const RAW_DB_KEY = Symbol('rawD1Database');
const RAW_STMT_KEY = Symbol('rawD1Statement');

export function unwrapD1(db: D1Database): D1Database {
  return (db as unknown as { [RAW_DB_KEY]?: D1Database })[RAW_DB_KEY] ?? db;
}

const STATE_BY_CONTROL = new WeakMap<
  D1Database,
  {
    counters: FreeTierUsageCounters;
    rules: CloudflareFreeTierRules;
    rulesLoadedAt: number;
    dirtyOps: number;
    hydratedFromR2: boolean;
  }
>();

function createEmptyCounters(): FreeTierUsageCounters {
  const { dayKey, monthKey } = getIstDateKeys();
  return {
    dayKey,
    monthKey,
    workersRequestsToday: 0,
    observabilityEventsToday: 0,
    d1RowsReadToday: 0,
    d1RowsWrittenToday: 0,
    kvReadsToday: 0,
    kvWritesToday: 0,
    r2ClassAOpsMonth: 0,
    r2ClassBOpsMonth: 0,
    r2CatalogHitsToday: 0,
    lastFlushedAt: new Date().toISOString(),
  };
}

function getBucketState(env: VkshopEnv) {
  const rawControl = unwrapD1(env.DB_CONTROL);
  let state = STATE_BY_CONTROL.get(rawControl);
  if (!state) {
    state = {
      counters: createEmptyCounters(),
      rules: { ...DEFAULT_ZERO_COST_RULES },
      rulesLoadedAt: 0,
      dirtyOps: 0,
      hydratedFromR2: false,
    };
    STATE_BY_CONTROL.set(rawControl, state);
  }
  // Rollover daily/monthly IST counters cleanly
  const { dayKey, monthKey } = getIstDateKeys();
  if (state.counters.dayKey !== dayKey) {
    state.counters.dayKey = dayKey;
    state.counters.workersRequestsToday = 0;
    state.counters.observabilityEventsToday = 0;
    state.counters.d1RowsReadToday = 0;
    state.counters.d1RowsWrittenToday = 0;
    state.counters.kvReadsToday = 0;
    state.counters.kvWritesToday = 0;
    state.counters.r2CatalogHitsToday = 0;
  }
  if (state.counters.monthKey !== monthKey) {
    state.counters.monthKey = monthKey;
    state.counters.r2ClassAOpsMonth = 0;
    state.counters.r2ClassBOpsMonth = 0;
  }
  return state;
}

export async function getFreeTierRules(env: VkshopEnv): Promise<CloudflareFreeTierRules> {
  const state = getBucketState(env);
  if (Date.now() - state.rulesLoadedAt < 5 * 60_000 && state.rulesLoadedAt > 0) {
    return state.rules;
  }
  try {
    const row = await env.DB_CONTROL.prepare(
      "SELECT setting_value_json FROM system_settings WHERE setting_key = 'free_tier_rules'"
    ).first<{ setting_value_json: string }>();
    if (row?.setting_value_json) {
      state.rules = { ...DEFAULT_ZERO_COST_RULES, ...JSON.parse(row.setting_value_json), totalProjectCostUsd: 0 };
    }
  } catch {
    // Table may not exist on uninitialized DB yet
  }
  state.rulesLoadedAt = Date.now();
  return state.rules;
}

export async function hydrateCountersFromR2(env: VkshopEnv): Promise<FreeTierUsageCounters> {
  const state = getBucketState(env);
  if (state.hydratedFromR2 || !env.R2_PRIMARY) return state.counters;
  state.hydratedFromR2 = true;
  try {
    const obj = await env.R2_PRIMARY.get(USAGE_R2_KEY);
    if (obj) {
      const saved = JSON.parse(await obj.text()) as Partial<FreeTierUsageCounters>;
      const { dayKey, monthKey } = getIstDateKeys();
      if (saved.dayKey === dayKey) {
        state.counters.workersRequestsToday = Math.max(state.counters.workersRequestsToday, saved.workersRequestsToday ?? 0);
        state.counters.d1RowsReadToday = Math.max(state.counters.d1RowsReadToday, saved.d1RowsReadToday ?? 0);
        state.counters.d1RowsWrittenToday = Math.max(state.counters.d1RowsWrittenToday, saved.d1RowsWrittenToday ?? 0);
        state.counters.kvReadsToday = Math.max(state.counters.kvReadsToday, saved.kvReadsToday ?? 0);
        state.counters.kvWritesToday = Math.max(state.counters.kvWritesToday, saved.kvWritesToday ?? 0);
        state.counters.r2CatalogHitsToday = Math.max(state.counters.r2CatalogHitsToday, saved.r2CatalogHitsToday ?? 0);
      }
      if (saved.monthKey === monthKey) {
        state.counters.r2ClassAOpsMonth = Math.max(state.counters.r2ClassAOpsMonth, saved.r2ClassAOpsMonth ?? 0);
        state.counters.r2ClassBOpsMonth = Math.max(state.counters.r2ClassBOpsMonth, saved.r2ClassBOpsMonth ?? 0);
      }
    }
  } catch {
    // ignore
  }
  return state.counters;
}

export async function flushCountersToR2(env: VkshopEnv, force = false): Promise<void> {
  const state = getBucketState(env);
  if (!env.R2_PRIMARY) return;
  if (!force && state.dirtyOps < 40) return;
  state.dirtyOps = 0;
  state.counters.lastFlushedAt = new Date().toISOString();
  try {
    await env.R2_PRIMARY.put(USAGE_R2_KEY, JSON.stringify(state.counters), {
      httpMetadata: { contentType: 'application/json' },
    });
  } catch {
    // non-fatal
  }
}

export function getFreeTierCountersSnapshot(env: VkshopEnv): FreeTierUsageCounters {
  return { ...getBucketState(env).counters };
}

export async function assertAndRecordWorkerRequest(env: VkshopEnv, path: string): Promise<void> {
  await hydrateCountersFromR2(env);
  const rules = await getFreeTierRules(env);
  const state = getBucketState(env);
  state.counters.workersRequestsToday += 1;
  state.dirtyOps += 1;

  const isExempt = path.startsWith('/api/v1/health') || path.startsWith('/api/v1/admin/free-tier');
  if (rules.enforceHardCaps && !isExempt && state.counters.workersRequestsToday > rules.workersDailyRequestsCap) {
    throw new AppError(
      `Daily Workers free-tier guardrail reached (${rules.workersDailyRequestsCap.toLocaleString()} requests/day) to keep total project cost at ₹0/$0.`,
      429,
      'FREE_TIER_WORKERS_LIMIT'
    );
  }
}

export async function assertD1WriteAllowed(env: VkshopEnv, estimatedRows = 1): Promise<void> {
  const rules = await getFreeTierRules(env);
  const state = getBucketState(env);
  if (rules.enforceHardCaps && state.counters.d1RowsWrittenToday + estimatedRows > rules.d1DailyRowsWrittenCap) {
    throw new AppError(
      `Daily D1 write free-tier cap reached (${rules.d1DailyRowsWrittenCap.toLocaleString()}/100,000 rows). Non-essential writes paused to preserve $0 billing.`,
      429,
      'FREE_TIER_D1_WRITE_LIMIT'
    );
  }
}

export async function assertD1ReadAllowed(env: VkshopEnv, estimatedRows = 1): Promise<void> {
  const rules = await getFreeTierRules(env);
  const state = getBucketState(env);
  if (rules.enforceHardCaps && state.counters.d1RowsReadToday + estimatedRows > rules.d1DailyRowsReadCap) {
    throw new AppError(
      `Daily D1 read free-tier cap reached (${rules.d1DailyRowsReadCap.toLocaleString()}/5,000,000 rows). R2 JSON catalog remains active.`,
      429,
      'FREE_TIER_D1_READ_LIMIT'
    );
  }
}

export async function assertR2UploadAllowed(env: VkshopEnv, incomingBytes: number): Promise<void> {
  const rules = await getFreeTierRules(env);
  const state = getBucketState(env);
  if (!rules.enforceHardCaps) return;

  if (state.counters.r2ClassAOpsMonth + 2 > rules.r2MonthlyClassAOpsCap) {
    throw new AppError(
      `Monthly R2 Class A free-tier cap reached (${rules.r2MonthlyClassAOpsCap.toLocaleString()}/1,000,000 ops). Upload blocked to keep cost at $0.`,
      429,
      'FREE_TIER_R2_CLASS_A_LIMIT'
    );
  }

  try {
    const totals = await env.DB_CONTROL.prepare(
      `SELECT COALESCE(SUM(used_bytes + reserved_bytes), 0) AS total_bytes,
              COALESCE(SUM(CASE WHEN is_enabled = 1 THEN MIN(max_capacity_bytes, ?) ELSE 0 END), 0) AS pooled_cap_bytes,
              COUNT(DISTINCT CASE WHEN is_enabled = 1 THEN account_uuid END) AS active_accounts
       FROM storage_buckets`
    )
      .bind(OFFICIAL_CLOUDFLARE_FREE_LIMITS.r2StorageBytes)
      .first<{ total_bytes: number; pooled_cap_bytes: number; active_accounts: number }>();
    const currentTotal = Number(totals?.total_bytes ?? 0);
    const activeAccounts = Math.max(1, Number(totals?.active_accounts ?? 1));
    const perAccountRuleCap = Number(rules.r2StorageBytesCap);
    const effectivePoolCap =
      Number(totals?.pooled_cap_bytes ?? 0) > 0
        ? Math.min(Number(totals!.pooled_cap_bytes), activeAccounts * perAccountRuleCap)
        : perAccountRuleCap;

    if (currentTotal + incomingBytes > effectivePoolCap) {
      throw new AppError(
        `R2 pooled free storage cap (${(effectivePoolCap / 1024 ** 3).toFixed(2)} GB across ${activeAccounts} account(s), max 9.5 GB/account) would be exceeded. Add another Cloudflare account (+9.5 GB) to expand at $0 cost.`,
        507,
        'FREE_TIER_R2_STORAGE_LIMIT'
      );
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
  }
}

export async function assertKvWriteAllowed(env: VkshopEnv): Promise<boolean> {
  const rules = await getFreeTierRules(env);
  const state = getBucketState(env);
  if (rules.enforceHardCaps && state.counters.kvWritesToday >= rules.kvDailyWritesCap) {
    return false;
  }
  state.counters.kvWritesToday += 1;
  state.dirtyOps += 1;
  return true;
}

export function recordMetric(
  env: VkshopEnv,
  metric: 'd1Read' | 'd1Write' | 'r2ClassA' | 'r2ClassB' | 'r2CatalogHit' | 'kvRead' | 'observabilityEvent',
  delta = 1
): void {
  const state = getBucketState(env);
  if (metric === 'd1Read') state.counters.d1RowsReadToday += delta;
  if (metric === 'd1Write') state.counters.d1RowsWrittenToday += delta;
  if (metric === 'r2ClassA') state.counters.r2ClassAOpsMonth += delta;
  if (metric === 'r2ClassB') state.counters.r2ClassBOpsMonth += delta;
  if (metric === 'r2CatalogHit') state.counters.r2CatalogHitsToday += delta;
  if (metric === 'kvRead') state.counters.kvReadsToday += delta;
  if (metric === 'observabilityEvent') state.counters.observabilityEventsToday = (state.counters.observabilityEventsToday ?? 0) + delta;
  state.dirtyOps += 1;
}

export async function updateFreeTierRules(
  env: VkshopEnv,
  patch: Partial<CloudflareFreeTierRules>,
  actorId: string
): Promise<CloudflareFreeTierRules> {
  const current = await getFreeTierRules(env);
  const next: CloudflareFreeTierRules = {
    ...current,
    ...patch,
    totalProjectCostUsd: 0, // Always strictly $0!
    d1DailyRowsReadCap: Math.min(OFFICIAL_CLOUDFLARE_FREE_LIMITS.d1DailyRowsRead, Math.max(1000, patch.d1DailyRowsReadCap ?? current.d1DailyRowsReadCap)),
    d1DailyRowsWrittenCap: Math.min(OFFICIAL_CLOUDFLARE_FREE_LIMITS.d1DailyRowsWritten, Math.max(500, patch.d1DailyRowsWrittenCap ?? current.d1DailyRowsWrittenCap)),
    r2StorageBytesCap: Math.min(OFFICIAL_CLOUDFLARE_FREE_LIMITS.r2StorageBytes, Math.max(10 * 1024 * 1024, patch.r2StorageBytesCap ?? current.r2StorageBytesCap)),
    r2MonthlyClassAOpsCap: Math.min(OFFICIAL_CLOUDFLARE_FREE_LIMITS.r2MonthlyClassAOps, Math.max(1000, patch.r2MonthlyClassAOpsCap ?? current.r2MonthlyClassAOpsCap)),
    workersDailyRequestsCap: Math.min(OFFICIAL_CLOUDFLARE_FREE_LIMITS.workersDailyRequests, Math.max(1000, patch.workersDailyRequestsCap ?? current.workersDailyRequestsCap)),
    kvDailyWritesCap: Math.min(OFFICIAL_CLOUDFLARE_FREE_LIMITS.kvDailyWrites, Math.max(50, patch.kvDailyWritesCap ?? current.kvDailyWritesCap)),
  };

  await env.DB_CONTROL.prepare(
    `INSERT INTO system_settings (setting_key, setting_value_json, updated_by, updated_at)
     VALUES ('free_tier_rules', ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
     ON CONFLICT(setting_key) DO UPDATE SET setting_value_json = excluded.setting_value_json, updated_by = excluded.updated_by, updated_at = excluded.updated_at`
  )
    .bind(JSON.stringify(next), actorId)
    .run();

  const state = getBucketState(env);
  state.rules = next;
  state.rulesLoadedAt = Date.now();
  return next;
}

/**
 * Lightweight D1 proxy that measures actual rows read & written per request
 * and enforces free-tier caps before executing SQL mutations.
 */
export function wrapD1WithGuard(
  db: D1Database,
  env: VkshopEnv,
  options: { bypassWriteCap?: boolean } = {}
): D1Database {
  const wrapStmt = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const isMutation = /^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)/i.test(sql);
    const wrappedStmt = {
      bind(...values: unknown[]) {
        return wrapStmt(stmt.bind(...values), sql);
      },
      async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
        await assertD1ReadAllowed(env, 1);
        const res = colName ? await stmt.first<T>(colName) : await stmt.first<T>();
        recordMetric(env, 'd1Read', 1);
        return res;
      },
      async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        await assertD1ReadAllowed(env, 1);
        const res = await stmt.all<T>();
        const count = Math.max(1, Number(res.meta?.rows_read || res.results?.length || 1));
        recordMetric(env, 'd1Read', count);
        return res;
      },
      async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        if (isMutation && !options.bypassWriteCap) {
          await assertD1WriteAllowed(env, 1);
        }
        const res = await stmt.run<T>();
        if (isMutation) {
          const written = Math.max(1, Number(res.meta?.rows_written || res.meta?.changes || 1));
          recordMetric(env, 'd1Write', written);
        } else {
          const read = Math.max(1, Number(res.meta?.rows_read || 1));
          recordMetric(env, 'd1Read', read);
        }
        return res;
      },
      raw: stmt.raw.bind(stmt),
    } as D1PreparedStatement;
    (wrappedStmt as unknown as Record<symbol, D1PreparedStatement>)[RAW_STMT_KEY] = stmt;
    return wrappedStmt;
  };

  const wrapped: D1Database = {
    prepare(query: string) {
      return wrapStmt(db.prepare(query), query);
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      if (!options.bypassWriteCap) {
        await assertD1WriteAllowed(env, Math.max(1, statements.length));
      }
      const rawStatements = statements.map(
        (s) => (s as unknown as { [RAW_STMT_KEY]?: D1PreparedStatement })[RAW_STMT_KEY] ?? s
      );
      const results = await db.batch<T>(rawStatements);
      let written = 0;
      for (const r of results) {
        written += Math.max(1, Number(r.meta?.rows_written || r.meta?.changes || 1));
      }
      recordMetric(env, 'd1Write', written);
      return results;
    },
    exec(query: string) {
      return db.exec(query);
    },
    withSession: db.withSession?.bind(db),
    dump: db.dump?.bind(db),
  };
  (wrapped as unknown as Record<symbol, D1Database>)[RAW_DB_KEY] = unwrapD1(db);
  return wrapped;
}
