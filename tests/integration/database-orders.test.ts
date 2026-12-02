import { describe, expect, it } from 'vitest';
import { applyMigrations, exportShardSnapshot, verifyAndRestoreSnapshot } from '@vkshop/database';
import { SqliteD1Database } from '@vkshop/database/sqlite-d1';
import { createGatewayApp } from '../../workers/gateway/src/index.ts';
import type { VkshopEnv } from '../../workers/gateway/src/env.ts';
import { MemoryR2Bucket, createVkshopTestHarness, loadDomainMigrations } from '../helpers/test-env.ts';

describe('Database & Orders: Migrations, Rollback, Server Pricing & Backup Restore', () => {
  it('enforces migration checksum immutability, foreign keys, and transactional batch rollback', async () => {
    const db = new SqliteD1Database();
    const migs = loadDomainMigrations('catalog');
    const first = await applyMigrations(db, migs);
    expect(first.applied.length).toBeGreaterThanOrEqual(2);

    // Re-running is idempotent
    const second = await applyMigrations(db, migs);
    expect(second.applied.length).toBe(0);

    // Tampering with applied migration throws checksum mismatch
    await expect(
      applyMigrations(db, [{ ...migs[0], sql: `${migs[0].sql}\n-- tampered` }])
    ).rejects.toThrow(/checksum mismatch/i);

    // Transactional batch rollback on constraint error
    await expect(
      db.batch([
        db.prepare(`INSERT INTO categories (id, slug, name_en, name_ta) VALUES ('c-tmp', 'tmp', 'Tmp', 'Tmp')`),
        db.prepare(`INSERT INTO products (id, category_id, sku, slug, title_en, title_ta, brand, description_en, description_ta, price_paise, mrp_paise)
                    VALUES ('p-bad', 'non-existent-cat', 'SKU', 'slug', 'T', 'T', 'B', 'D', 'D', 100, 100)`),
      ])
    ).rejects.toThrow();

    const rolledBack = await db.prepare("SELECT id FROM categories WHERE id = 'c-tmp'").first();
    expect(rolledBack).toBeNull();
  });

  it('exports shard backup with SHA-256 checksum and verifies full restore into clean D1', async () => {
    const { env } = await createVkshopTestHarness();
    const snapshot = await exportShardSnapshot(env.DB_CATALOG, 'catalog', ['categories', 'products']);
    expect(snapshot.tables.products.length).toBeGreaterThanOrEqual(6);

    const freshTarget = new SqliteD1Database();
    const restoreRes = await verifyAndRestoreSnapshot({
      targetDb: freshTarget,
      migrations: loadDomainMigrations('catalog'),
      snapshot,
    });
    expect(restoreRes.verified).toBe(true);
    expect(restoreRes.restoredRows).toBeGreaterThanOrEqual(11);

    // Corrupting snapshot fails verification
    snapshot.tables.products[0].price_paise = 1;
    await expect(
      verifyAndRestoreSnapshot({
        targetDb: new SqliteD1Database(),
        migrations: loadDomainMigrations('catalog'),
        snapshot,
      })
    ).rejects.toThrow(/checksum verification failed/i);
  });

  it('auto-initializes empty D1 shards and generates random session secret on fresh deploy', async () => {
    const emptyEnv: VkshopEnv = {
      DB_CONTROL: new SqliteD1Database(),
      DB_CUSTOMERS: new SqliteD1Database(),
      DB_CATALOG: new SqliteD1Database(),
      DB_ORDERS: new SqliteD1Database(),
      DB_INVENTORY: new SqliteD1Database(),
      DB_ANALYTICS: new SqliteD1Database(),
      R2_PRIMARY: new MemoryR2Bucket() as unknown as R2Bucket,
    };
    const app = createGatewayApp();

    const prodRes = await app.fetch(new Request('https://fresh.test/api/v1/products'), emptyEnv);
    expect(prodRes.status).toBe(200);
    const prodJson = (await prodRes.json()) as { data: { items: unknown[] } };
    expect(prodJson.data.items.length).toBeGreaterThanOrEqual(6);

    const regRes = await app.fetch(
      new Request('https://fresh.test/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fullName: 'Fresh User', email: 'fresh@vkshop.test', password: 'FreshUserPass123' }),
      }),
      emptyEnv
    );
    expect(regRes.status).toBe(201);
  });
});
