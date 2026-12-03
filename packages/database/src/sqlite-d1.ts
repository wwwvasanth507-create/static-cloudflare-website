// @ts-expect-error Node 24 built-in module node:sqlite may lack ambient types in older @types/node
import { DatabaseSync } from 'node:sqlite';
import { splitSqlStatements } from './index.ts';

class SqlitePreparedStatement implements D1PreparedStatement {
  private db: DatabaseSync;
  private sql: string;
  private params: unknown[] = [];

  constructor(db: DatabaseSync, sql: string, params: unknown[] = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }

  bind(...values: unknown[]): D1PreparedStatement {
    return new SqlitePreparedStatement(
      this.db,
      this.sql,
      values.map((v) => (v === undefined ? null : v))
    );
  }

  private get sqlParams(): Array<string | number | Uint8Array | null> {
    return this.params.map((v) => {
      if (v === null || v === undefined) return null;
      if (typeof v === 'boolean') return v ? 1 : 0;
      if (typeof v === 'string' || typeof v === 'number' || v instanceof Uint8Array) return v;
      return JSON.stringify(v);
    });
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const stmt = this.db.prepare(this.sql);
    const row = stmt.get(...this.sqlParams) as Record<string, unknown> | undefined;
    if (!row) return null;
    const plain = { ...row };
    if (colName) return (plain[colName] as T) ?? null;
    return plain as T;
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const stmt = this.db.prepare(this.sql);
    const info = stmt.run(...this.sqlParams);
    return {
      results: [],
      success: true,
      meta: {
        duration: 0,
        size_after: 0,
        rows_read: 0,
        rows_written: Number(info.changes ?? 0),
        last_row_id: Number(info.lastInsertRowid ?? 0),
        changed_db: Number(info.changes ?? 0) > 0,
        changes: Number(info.changes ?? 0),
      },
    };
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const stmt = this.db.prepare(this.sql);
    const rows = (stmt.all(...this.sqlParams) as Record<string, unknown>[]).map((r) => ({ ...r })) as T[];
    return {
      results: rows,
      success: true,
      meta: {
        duration: 0,
        size_after: 0,
        rows_read: rows.length,
        rows_written: 0,
        last_row_id: 0,
        changed_db: false,
        changes: 0,
      },
    };
  }

  async raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  async raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[] | [string[], ...T[]]> {
    const stmt = this.db.prepare(this.sql);
    const rows = stmt.all(...this.sqlParams) as Record<string, unknown>[];
    if (options?.columnNames) {
      const cols = rows.length > 0 ? Object.keys(rows[0]) : [];
      return [cols, ...rows.map((r) => Object.values(r) as T)] as [string[], ...T[]];
    }
    return rows.map((r) => Object.values(r) as T);
  }
}

/**
 * Node.js SQLite-backed D1Database implementation for Vitest integration tests & offline migration verification.
 * Enforces PRAGMA foreign_keys = ON and transactional D1 batch() semantics with full rollback on error.
 */
export class SqliteD1Database implements D1Database {
  readonly sqlite: DatabaseSync;

  constructor(filePath = ':memory:') {
    this.sqlite = new DatabaseSync(filePath);
    this.sqlite.exec('PRAGMA foreign_keys = ON;');
  }

  prepare(query: string): D1PreparedStatement {
    return new SqlitePreparedStatement(this.sqlite, query);
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    this.sqlite.exec('BEGIN IMMEDIATE');
    try {
      const results: D1Result<T>[] = [];
      for (const stmt of statements) {
        if (!(stmt instanceof SqlitePreparedStatement)) {
          throw new TypeError('D1_TYPE_ERROR: batch() requires native D1PreparedStatement instances');
        }
        const res = await stmt.run<T>();
        results.push(res);
      }
      this.sqlite.exec('COMMIT');
      return results;
    } catch (err) {
      this.sqlite.exec('ROLLBACK');
      throw err;
    }
  }

  async exec(query: string): Promise<D1ExecResult> {
    const stmts = splitSqlStatements(query);
    for (const s of stmts) {
      this.sqlite.exec(s);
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

  close(): void {
    this.sqlite.close();
  }
}
