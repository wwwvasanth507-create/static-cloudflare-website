import { splitSqlStatements } from './index.ts';

export interface RemoteD1Config {
  accountId: string;
  databaseId: string;
  apiToken: string;
  fetchFn?: typeof fetch;
}

interface CfD1QueryApiResult {
  results?: Record<string, unknown>[];
  success: boolean;
  meta?: {
    duration?: number;
    size_after?: number;
    rows_read?: number;
    rows_written?: number;
    last_row_id?: number;
    changed_db?: boolean;
    changes?: number;
  };
}

interface CfD1ApiResponse {
  success: boolean;
  errors?: Array<{ code: number; message: string }>;
  result?: CfD1QueryApiResult[];
}

class RemotePreparedStatement implements D1PreparedStatement {
  private readonly cfg: RemoteD1Config;
  private readonly sql: string;
  private readonly params: unknown[];

  constructor(cfg: RemoteD1Config, sql: string, params: unknown[] = []) {
    this.cfg = cfg;
    this.sql = sql;
    this.params = params;
  }

  bind(...values: unknown[]): D1PreparedStatement {
    return new RemotePreparedStatement(
      this.cfg,
      this.sql,
      values.map((v) => (v === undefined ? null : v))
    );
  }

  private async execute(): Promise<CfD1QueryApiResult> {
    const fetcher = this.cfg.fetchFn ?? fetch;
    const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(this.cfg.accountId)}/d1/database/${encodeURIComponent(this.cfg.databaseId)}/query`;
    const res = await fetcher(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.cfg.apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        sql: this.sql,
        params: this.params,
      }),
    });

    const json = (await res.json()) as CfD1ApiResponse;
    if (!res.ok || !json.success || !json.result?.[0]) {
      const msg = json.errors?.[0]?.message || `Cloudflare D1 HTTP API failed with status ${res.status}`;
      throw new Error(msg);
    }
    return json.result[0];
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const r = await this.execute();
    const row = r.results?.[0];
    if (!row) return null;
    if (colName) return (row[colName] as T) ?? null;
    return row as T;
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const r = await this.execute();
    return {
      results: (r.results ?? []) as T[],
      success: true,
      meta: {
        duration: r.meta?.duration ?? 0,
        size_after: r.meta?.size_after ?? 0,
        rows_read: r.meta?.rows_read ?? (r.results?.length ?? 0),
        rows_written: r.meta?.rows_written ?? 0,
        last_row_id: r.meta?.last_row_id ?? 0,
        changed_db: Boolean(r.meta?.changed_db),
        changes: r.meta?.changes ?? 0,
      },
    };
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.all<T>();
  }

  async raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  async raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[] | [string[], ...T[]]> {
    const r = await this.execute();
    const rows = r.results ?? [];
    if (options?.columnNames) {
      const cols = rows.length > 0 ? Object.keys(rows[0]) : [];
      return [cols, ...rows.map((row) => Object.values(row) as T)] as [string[], ...T[]];
    }
    return rows.map((row) => Object.values(row) as T);
  }
}

/**
 * Standard D1Database adapter backed by Cloudflare's D1 REST API so a single Super Admin
 * Worker platform can migrate, query, and failover across N secondary Cloudflare accounts.
 */
export class RemoteD1Database implements D1Database {
  private readonly cfg: RemoteD1Config;

  constructor(cfg: RemoteD1Config) {
    this.cfg = cfg;
  }

  prepare(query: string): D1PreparedStatement {
    return new RemotePreparedStatement(this.cfg, query);
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    const out: D1Result<T>[] = [];
    for (const stmt of statements) {
      out.push(await stmt.run<T>());
    }
    return out;
  }

  async exec(query: string): Promise<D1ExecResult> {
    const stmts = splitSqlStatements(query).filter((s) => !/^PRAGMA\s+/i.test(s));
    for (const sql of stmts) {
      await this.prepare(sql).run();
    }
    return { count: stmts.length, duration: 0 };
  }

  withSession(): D1DatabaseSession {
    return {
      prepare: (q: string) => this.prepare(q),
      batch: <T = unknown>(stmts: D1PreparedStatement[]) => this.batch<T>(stmts),
      getBookmark: () => null,
    };
  }

  async dump(): Promise<ArrayBuffer> {
    return new ArrayBuffer(0);
  }
}

export interface D1ShardRecord {
  id: string;
  account_uuid: string;
  cloudflare_account_id: string;
  credential_ref: string;
  domain_name: string;
  d1_database_id: string;
  binding_name: string;
  is_primary: number;
  health_status: string;
  priority: number;
  rows_read_today: number;
  rows_written_today: number;
  storage_bytes_used: number;
  max_rows_read_daily: number;
  max_rows_written_daily: number;
  max_storage_bytes: number;
  is_external_api: number;
  is_enabled: number;
}

/**
 * Selects the highest-priority enabled healthy D1 shard for a domain whose daily read/write
 * and storage counters are still safely within that account's free-tier limits.
 */
export function selectHealthyD1Shard(
  shards: D1ShardRecord[],
  domainName: string,
  operation: 'read' | 'write'
): D1ShardRecord | null {
  const candidates = shards
    .filter((s) => s.domain_name === domainName && s.is_enabled === 1 && s.health_status !== 'offline')
    .sort((a, b) => {
      if (a.health_status === 'healthy' && b.health_status !== 'healthy') return -1;
      if (b.health_status === 'healthy' && a.health_status !== 'healthy') return 1;
      if (a.priority !== b.priority) return a.priority - b.priority;
      return b.is_primary - a.is_primary;
    });

  for (const s of candidates) {
    if (s.storage_bytes_used >= s.max_storage_bytes) continue;
    if (operation === 'read' && s.rows_read_today >= s.max_rows_read_daily) continue;
    if (operation === 'write' && s.rows_written_today >= s.max_rows_written_daily) continue;
    return s;
  }
  return null;
}

export async function listRemoteCloudflareAccountD1Databases(params: {
  accountId: string;
  apiToken: string;
  fetchFn?: typeof fetch;
}): Promise<Array<{ uuid: string; name: string; file_size?: number; num_tables?: number }>> {
  const fetcher = params.fetchFn ?? fetch;
  const res = await fetcher(
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(params.accountId)}/d1/database`,
    {
      headers: {
        Authorization: `Bearer ${params.apiToken}`,
        'Content-Type': 'application/json',
      },
    }
  );
  const json = (await res.json()) as {
    success: boolean;
    errors?: Array<{ message: string }>;
    result?: Array<{ uuid: string; name: string; file_size?: number; num_tables?: number }>;
  };
  if (!res.ok || !json.success) {
    throw new Error(json.errors?.[0]?.message || `Cloudflare D1 list API returned ${res.status}`);
  }
  return json.result ?? [];
}
