import fs from 'node:fs';
import path from 'node:path';
import { applyMigrations, type SqlMigration } from '@vkshop/database';
import { SqliteD1Database } from '@vkshop/database/sqlite-d1';
import { createGatewayApp } from '../../workers/gateway/src/index.ts';
import type { VkshopEnv } from '../../workers/gateway/src/env.ts';

const ROOT_DIR = path.resolve(__dirname, '../..');

export class MemoryR2Bucket {
  store = new Map<string, { body: Uint8Array; contentType: string }>();

  async put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
    options?: R2PutOptions
  ): Promise<R2Object> {
    let bytes: Uint8Array;
    if (value === null) bytes = new Uint8Array(0);
    else if (typeof value === 'string') bytes = new TextEncoder().encode(value);
    else if (value instanceof ArrayBuffer) bytes = new Uint8Array(value);
    else if (ArrayBuffer.isView(value)) bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    else if (value instanceof Blob) bytes = new Uint8Array(await value.arrayBuffer());
    else bytes = new Uint8Array(await new Response(value).arrayBuffer());

    const meta = options?.httpMetadata as R2HTTPMetadata | undefined;
    const contentType = meta?.contentType || 'application/octet-stream';
    this.store.set(key, { body: bytes, contentType });
    return { key, size: bytes.byteLength, httpMetadata: { contentType } } as unknown as R2Object;
  }

  async get(key: string): Promise<R2ObjectBody | null> {
    const item = this.store.get(key);
    if (!item) return null;
    const copy = new Uint8Array(item.body);
    return {
      key,
      size: copy.byteLength,
      httpMetadata: { contentType: item.contentType },
      body: new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(copy);
          ctrl.close();
        },
      }),
      async arrayBuffer() {
        return copy.buffer;
      },
      async text() {
        return new TextDecoder().decode(copy);
      },
      async json<T = unknown>() {
        return JSON.parse(new TextDecoder().decode(copy)) as T;
      },
    } as unknown as R2ObjectBody;
  }

  async delete(keys: string | string[]): Promise<void> {
    for (const k of Array.isArray(keys) ? keys : [keys]) this.store.delete(k);
  }
}

export class MemoryKvNamespace {
  private map = new Map<string, string>();
  async get(key: string, type?: 'text' | 'json'): Promise<unknown> {
    const v = this.map.get(key);
    if (v === undefined) return null;
    return type === 'json' ? JSON.parse(v) : v;
  }
  async put(key: string, value: string): Promise<void> {
    this.map.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
}

export function loadDomainMigrations(domain: string): SqlMigration[] {
  const dir = path.join(ROOT_DIR, 'migrations', domain);
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  return files.map((file) => ({
    version: file.replace(/\.sql$/, ''),
    description: `${domain} ${file}`,
    sql: fs.readFileSync(path.join(dir, file), 'utf8'),
  }));
}

export async function createVkshopTestHarness(overrides: Partial<VkshopEnv> = {}) {
  const control = new SqliteD1Database();
  const customers = new SqliteD1Database();
  const catalog = new SqliteD1Database();
  const orders = new SqliteD1Database();
  const inventory = new SqliteD1Database();
  const analytics = new SqliteD1Database();

  await Promise.all([
    applyMigrations(control, loadDomainMigrations('control')),
    applyMigrations(customers, loadDomainMigrations('customers')),
    applyMigrations(catalog, loadDomainMigrations('catalog')),
    applyMigrations(orders, loadDomainMigrations('orders')),
    applyMigrations(inventory, loadDomainMigrations('inventory')),
    applyMigrations(analytics, loadDomainMigrations('analytics')),
  ]);

  const env: VkshopEnv = {
    DB_CONTROL: control,
    DB_CUSTOMERS: customers,
    DB_CATALOG: catalog,
    DB_ORDERS: orders,
    DB_INVENTORY: inventory,
    DB_ANALYTICS: analytics,
    R2_PRIMARY: new MemoryR2Bucket() as unknown as R2Bucket,
    KV_CACHE: new MemoryKvNamespace() as unknown as KVNamespace,
    APP_NAME: 'VKSHOP',
    APP_BASE_URL: 'https://vkshop.test',
    SESSION_SIGNING_SECRET: 'vkshop-test-session-signing-secret-32chars',
    INTERNAL_SERVICE_SIGNING_SECRET: 'vkshop-test-internal-signing-secret-32chars',
    RAZORPAY_KEY_ID: 'rzp_test_vkshop',
    RAZORPAY_KEY_SECRET: 'rzp_test_secret_123456',
    RAZORPAY_WEBHOOK_SECRET: 'rzp_webhook_secret_123',
    CASHFREE_APP_ID: 'cf_test_app',
    CASHFREE_SECRET_KEY: 'cf_test_secret_123456',
    CASHFREE_WEBHOOK_SECRET: 'cf_webhook_secret_123',
    CASHFREE_ENV: 'sandbox',
    ...overrides,
  };

  const app = createGatewayApp();
  const request = (urlPath: string, init?: RequestInit) =>
    app.fetch(new Request(`https://vkshop.test${urlPath}`, init), env);

  return { app, env, request };
}
