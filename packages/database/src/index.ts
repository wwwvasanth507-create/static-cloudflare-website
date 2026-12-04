import { sha256Hex } from '@vkshop/auth';

export interface SqlMigration {
  version: string;
  description: string;
  sql: string;
}

export interface BackupSnapshot {
  shardDomain: string;
  exportedAt: string;
  checksumSha256: string;
  tables: Record<string, Record<string, unknown>[]>;
}

/**
 * Strips SQL comments and splits statements cleanly on top-level semicolons
 * (ignoring semicolons inside single-quoted string literals).
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let inSingleQuote = false;

  const lines = sql.split(/\r?\n/);
  const cleaned = lines
    .map((line) => (line.trimStart().startsWith('--') ? '' : line))
    .join('\n');

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (ch === "'") {
      if (inSingleQuote && cleaned[i + 1] === "'") {
        current += "''";
        i += 1;
        continue;
      }
      inSingleQuote = !inSingleQuote;
      current += ch;
      continue;
    }
    if (ch === ';' && !inSingleQuote) {
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = '';
    } else {
      current += ch;
    }
  }
  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

export async function applyMigrations(
  db: D1Database,
  migrations: SqlMigration[]
): Promise<{ applied: string[]; skipped: string[] }> {
  const applied: string[] = [];
  const skipped: string[] = [];

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS migration_versions (
        version TEXT PRIMARY KEY,
        description TEXT NOT NULL,
        checksum TEXT NOT NULL,
        applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      )`
    )
    .run();

  for (const mig of migrations) {
    const checksum = await sha256Hex(mig.sql);
    const checksumLf = await sha256Hex(mig.sql.replace(/\r\n/g, '\n'));
    const existing = await db
      .prepare('SELECT version, checksum FROM migration_versions WHERE version = ?')
      .bind(mig.version)
      .first<{ version: string; checksum: string }>();

    if (existing) {
      if (existing.checksum !== checksum && existing.checksum !== checksumLf) {
        throw new Error(
          `Migration checksum mismatch for version "${mig.version}". Never alter an already-applied migration.`
        );
      }
      skipped.push(mig.version);
      continue;
    }

    const stmts = splitSqlStatements(mig.sql).filter((s) => !/^PRAGMA\s+/i.test(s));
    for (const stmt of stmts) {
      try {
        await db.prepare(stmt).run();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Idempotent recovery if an ADD COLUMN already ran in a concurrent isolate or partial migration
        if (/^\s*ALTER\s+TABLE\s+[\s\S]*?\s+ADD\s+COLUMN\b/i.test(stmt) && /duplicate column name|already exists/i.test(msg)) {
          continue;
        }
        throw err;
      }
    }

    await db
      .prepare('INSERT OR IGNORE INTO migration_versions (version, description, checksum) VALUES (?, ?, ?)')
      .bind(mig.version, mig.description, checksum)
      .run();

    applied.push(mig.version);
  }

  return { applied, skipped };
}

export async function runIdempotent<T>(params: {
  db: D1Database;
  idempotencyKey: string;
  route: string;
  actorId: string;
  requestBodyJson: string;
  execute: () => Promise<{ status: number; body: T }>;
}): Promise<{ status: number; body: T; replayed: boolean }> {
  const reqHash = await sha256Hex(params.requestBodyJson);
  const existing = await params.db
    .prepare('SELECT request_hash, response_status, response_body_json FROM idempotency_records WHERE idempotency_key = ?')
    .bind(params.idempotencyKey)
    .first<{ request_hash: string; response_status: number; response_body_json: string }>();

  if (existing) {
    if (existing.request_hash !== reqHash) {
      throw new Error('Idempotency key reused with different request payload.');
    }
    return {
      status: existing.response_status,
      body: JSON.parse(existing.response_body_json) as T,
      replayed: true,
    };
  }

  const result = await params.execute();
  await params.db
    .prepare(
      `INSERT INTO idempotency_records (idempotency_key, route, actor_id, request_hash, response_status, response_body_json)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(
      params.idempotencyKey,
      params.route,
      params.actorId,
      reqHash,
      result.status,
      JSON.stringify(result.body)
    )
    .run();

  return { ...result, replayed: false };
}

export async function enqueueOutboxEvent(
  db: D1Database,
  params: {
    aggregateType: string;
    aggregateId: string;
    eventType: string;
    payload: unknown;
  }
): Promise<string> {
  const id = `evt_${crypto.randomUUID()}`;
  await db
    .prepare(
      `INSERT INTO outbox_events (id, aggregate_type, aggregate_id, event_type, payload_json, status)
       VALUES (?, ?, ?, ?, ?, 'PENDING')`
    )
    .bind(id, params.aggregateType, params.aggregateId, params.eventType, JSON.stringify(params.payload))
    .run();
  return id;
}

export async function exportShardSnapshot(
  db: D1Database,
  shardDomain: string,
  tableNames: string[],
  options?: { sinceIso?: string }
): Promise<BackupSnapshot> {
  const tables: Record<string, Record<string, unknown>[]> = {};
  const sinceIso = options?.sinceIso?.trim();
  for (const table of tableNames) {
    if (!/^[a-z_][a-z0-9_]*$/i.test(table)) {
      throw new Error(`Invalid table name "${table}"`);
    }
    if (!sinceIso) {
      const res = await db.prepare(`SELECT * FROM ${table}`).all<Record<string, unknown>>();
      tables[table] = res.results ?? [];
      continue;
    }

    const info = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>().catch(() => ({ results: [] }));
    const colSet = new Set((info.results ?? []).map((r) => r.name));
    const tsPredicates: string[] = [];
    const tsBindings: string[] = [];
    for (const tsCol of ['updated_at', 'created_at', 'revoked_at', 'last_checked_at']) {
      if (colSet.has(tsCol)) {
        tsPredicates.push(`${tsCol} >= ?`);
        tsBindings.push(sinceIso);
      }
    }
    if (tsPredicates.length > 0) {
      const res = await db
        .prepare(`SELECT * FROM ${table} WHERE ${tsPredicates.join(' OR ')}`)
        .bind(...tsBindings)
        .all<Record<string, unknown>>();
      tables[table] = res.results ?? [];
    } else {
      tables[table] = [];
    }
  }
  const canonical = JSON.stringify({ shardDomain, tables });
  const checksumSha256 = await sha256Hex(canonical);
  return {
    shardDomain,
    exportedAt: new Date().toISOString(),
    checksumSha256,
    tables,
  };
}

export async function verifyAndRestoreSnapshot(params: {
  targetDb: D1Database;
  migrations: SqlMigration[];
  snapshot: BackupSnapshot;
  skipMigrations?: boolean;
  mergeNewerOnly?: boolean;
}): Promise<{ verified: boolean; restoredRows: number }> {
  const recomputed = await sha256Hex(
    JSON.stringify({ shardDomain: params.snapshot.shardDomain, tables: params.snapshot.tables })
  );
  if (recomputed !== params.snapshot.checksumSha256) {
    throw new Error('Backup snapshot checksum verification failed.');
  }

  if (!params.skipMigrations) {
    await applyMigrations(params.targetDb, params.migrations);
  }
  let restoredRows = 0;

  // Put core business & parent tables first so FK constraints succeed cleanly on the first batch pass
  const PRIORITY_ORDER = [
    'cloudflare_accounts',
    'admin_roles',
    'admin_users',
    'admin_sessions',
    'store_profiles',
    'portal_sessions',
    'seller_verifiers',
    'system_settings',
    'payment_provider_configs',
    'banners',
    'customers',
    'customer_addresses',
    'categories',
    'brands',
    'products',
    'product_variants',
    'orders',
    'order_items',
    'warehouses',
    'inventory',
    'storage_buckets',
    'database_shards',
    'service_registry',
    'storage_objects',
  ];
  const entries = Object.entries(params.snapshot.tables).sort(([a], [b]) => {
    const ia = PRIORITY_ORDER.indexOf(a);
    const ib = PRIORITY_ORDER.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
  });

  let pending: Array<{ table: string; sql: string; ignoreSql: string; values: unknown[] }> = [];
  for (const [table, rows] of entries) {
    if (!/^[a-z_][a-z0-9_]*$/i.test(table)) continue;
    for (const row of rows) {
      const cols = Object.keys(row);
      if (cols.length === 0) continue;
      const placeholders = cols.map(() => '?').join(', ');
      const values = cols.map((c) => row[c]);
      const conflictCol = cols.includes('id')
        ? 'id'
        : cols.includes('setting_key')
          ? 'setting_key'
          : null;
      const nonKeyCols = conflictCol ? cols.filter((c) => c !== conflictCol) : [];
      const ignoreSql = `INSERT OR IGNORE INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`;
      const whereClause = (() => {
        if (!params.mergeNewerOnly || nonKeyCols.length === 0) return '';
        const diffExpr = nonKeyCols.map((c) => `${table}.${c} IS NOT excluded.${c}`).join(' OR ');
        if (cols.includes('updated_at')) {
          return ` WHERE (${table}.updated_at IS NULL OR excluded.updated_at > ${table}.updated_at OR (excluded.updated_at = ${table}.updated_at AND (${diffExpr})))`;
        }
        return ` WHERE (${diffExpr})`;
      })();
      const sql =
        conflictCol && nonKeyCols.length > 0
          ? `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders}) ON CONFLICT(${conflictCol}) DO UPDATE SET ${nonKeyCols
              .map((c) => `${c} = excluded.${c}`)
              .join(', ')}${whereClause}`
          : ignoreSql;
      pending.push({ table, sql, ignoreSql, values });
    }
  }

  for (let pass = 0; pass < 4 && pending.length > 0; pass += 1) {
    const nextPending: typeof pending = [];
    for (let i = 0; i < pending.length; i += 25) {
      const chunk = pending.slice(i, i + 25);
      try {
        const batchResults = await params.targetDb.batch(
          chunk.map((item) => params.targetDb.prepare(item.sql).bind(...item.values))
        );
        if (params.mergeNewerOnly) {
          for (const br of batchResults) {
            restoredRows += Number((br as { meta?: { changes?: number } }).meta?.changes ?? 0);
          }
        } else {
          restoredRows += chunk.length;
        }
      } catch {
        // Fallback batch with INSERT OR IGNORE first to stay within Cloudflare Free subrequest limits
        try {
          const ignResults = await params.targetDb.batch(
            chunk.map((item) => params.targetDb.prepare(item.ignoreSql).bind(...item.values))
          );
          if (params.mergeNewerOnly) {
            for (const ir of ignResults) {
              restoredRows += Number((ir as { meta?: { changes?: number } }).meta?.changes ?? 0);
            }
          } else {
            restoredRows += chunk.length;
          }
          continue;
        } catch {
          // If even INSERT OR IGNORE fails on an FK ordering mismatch in this chunk, defer/handle rows individually
          for (const item of chunk) {
            try {
              const singleRes = await params.targetDb.prepare(item.sql).bind(...item.values).run();
              restoredRows += params.mergeNewerOnly
                ? Number((singleRes as { meta?: { changes?: number } }).meta?.changes ?? 0)
                : 1;
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (/FOREIGN KEY constraint failed/i.test(msg)) {
                if (pass < 3) nextPending.push(item);
                continue;
              }
              if (/UNIQUE constraint failed/i.test(msg)) {
                await params.targetDb.prepare(item.ignoreSql).bind(...item.values).run().catch(() => {});
                continue;
              }
              throw err;
            }
          }
        }
      }
    }
    pending = nextPending;
  }

  return { verified: true, restoredRows };
}

export * from './remote-d1.ts';
