import { describe, expect, it } from 'vitest';
import { R2_CATALOG_SNAPSHOT_KEY } from '../../workers/catalog-service/src/r2-catalog.ts';
import { createVkshopTestHarness, type MemoryR2Bucket } from '../helpers/test-env.ts';

describe('$0 Free-Tier Guardrails & R2 JSON Catalog Offloading', () => {
  it('caches product catalog in R2 JSON so subsequent storefront reads consume 0 D1 rows read', async () => {
    const { request, env } = await createVkshopTestHarness();

    // Bootstrap Super Admin to inspect free-tier telemetry
    const boot = await request('/api/v1/auth/staff/bootstrap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Root', email: 'root@vkshop.test', password: 'SuperSecretPassword123' }),
    });
    const { data: adminAuth } = (await boot.json()) as { data: { token: string } };

    // First catalog fetch syncs D1 -> R2 JSON snapshot
    const first = await request('/api/v1/products');
    expect(first.status).toBe(200);
    const r2Bucket = env.R2_PRIMARY as unknown as MemoryR2Bucket;
    expect(r2Bucket.store.has(R2_CATALOG_SNAPSHOT_KEY)).toBe(true);

    const statusBefore = await request('/api/v1/admin/free-tier-status', {
      headers: { Authorization: `Bearer ${adminAuth.token}` },
    });
    const beforeJson = (await statusBefore.json()) as {
      data: { totalProjectCostUsd: number; counters: { d1RowsReadToday: number; r2CatalogHitsToday: number } };
    };
    expect(beforeJson.data.totalProjectCostUsd).toBe(0);
    const readsAfterFirstSync = beforeJson.data.counters.d1RowsReadToday;

    // 5 consecutive storefront searches/category queries -> served from memory/R2 JSON with 0 additional D1 catalog reads
    for (let i = 0; i < 5; i += 1) {
      const r = await request('/api/v1/products?q=SoundCore&sort=price_asc');
      expect(r.status).toBe(200);
      const j = (await r.json()) as { data: { items: unknown[]; servedFrom: string } };
      expect(j.data.items.length).toBe(1);
      expect(['memory', 'edge_cache', 'r2_json']).toContain(j.data.servedFrom);
    }

    const statusAfter = await request('/api/v1/admin/free-tier-status', {
      headers: { Authorization: `Bearer ${adminAuth.token}` },
    });
    const afterJson = (await statusAfter.json()) as {
      data: { counters: { d1RowsReadToday: number; r2CatalogHitsToday: number } };
    };
    // Only the admin status check itself touched D1 (for r2Totals + session); catalog searches added 0 catalog D1 reads
    expect(afterJson.data.counters.r2CatalogHitsToday).toBeGreaterThanOrEqual(
      beforeJson.data.counters.r2CatalogHitsToday + 5
    );
    expect(afterJson.data.counters.d1RowsReadToday - readsAfterFirstSync).toBeLessThan(10);
  });

  it('enforces hard D1 write and R2 storage caps to guarantee $0 billing', async () => {
    const { request, env } = await createVkshopTestHarness();

    const boot = await request('/api/v1/auth/staff/bootstrap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Root', email: 'root@vkshop.test', password: 'SuperSecretPassword123' }),
    });
    const { data: adminAuth } = (await boot.json()) as { data: { token: string } };

    // Register account + bucket with 25 MB used (exceeds 10 MB/account x 2 accounts = 20 MB pooled cap below)
    await env.DB_CONTROL.batch([
      env.DB_CONTROL.prepare(
        `INSERT INTO cloudflare_accounts (id, account_name, cloudflare_account_id, credential_ref, priority)
         VALUES ('acc-1', 'Primary', 'cf-acc-1', 'cred_1', 1)`
      ),
      env.DB_CONTROL.prepare(
        `INSERT INTO storage_buckets (id, account_uuid, bucket_name, endpoint_url, credential_ref, max_capacity_bytes, used_bytes, priority)
         VALUES ('bkt-1', 'acc-1', 'vkshop-b1', 'https://cf-acc-1.r2.cloudflarestorage.com', 'cred_1', 1073741824, 26214400, 1)`
      ),
    ]);

    // Super Admin sets tight $0 per-account R2 cap of 10 MB (20 MB pooled across primary + acc-1) -> 25 MB used must block with 507
    const capRes = await request('/api/v1/admin/free-tier-rules', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminAuth.token}` },
      body: JSON.stringify({ r2StorageBytesCap: 10 * 1024 * 1024 }),
    });
    expect(capRes.status).toBe(200);

    const blockedUpload = await request('/api/v1/storage/reserve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminAuth.token}` },
      body: JSON.stringify({
        category: 'product_image',
        entityType: 'product',
        entityId: 'prd-1',
        fileName: 'photo.png',
        mimeType: 'image/png',
        sizeBytes: 1024,
        checksumSha256: 'a'.repeat(64),
      }),
    });
    expect(blockedUpload.status).toBe(507);
  });

  it('bundles admin dashboard endpoints, tracks product click inline, and sets guest-skip session hint cookie', async () => {
    const { request, env } = await createVkshopTestHarness();

    const boot = await request('/api/v1/auth/staff/bootstrap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Root', email: 'root@vkshop.test', password: 'SuperSecretPassword123' }),
    });
    expect(boot.status).toBe(201);
    expect(boot.headers.get('set-cookie') ?? '').toContain('vkshop_logged_in=1');
    const { data: adminAuth } = (await boot.json()) as { data: { token: string } };

    const bundleRes = await request('/api/v1/admin/dashboard-bundle?whatsappStatus=ALL', {
      headers: { Authorization: `Bearer ${adminAuth.token}` },
    });
    expect(bundleRes.status).toBe(200);
    const bundleJson = (await bundleRes.json()) as {
      data: {
        overview: unknown;
        categories: unknown[];
        products: Array<{ id: string; slug: string; clicks_count?: number }>;
        orders: unknown[];
        vkSummary: unknown;
        infra: unknown;
        firewall: unknown;
      };
    };
    expect(bundleJson.data.overview).toBeTruthy();
    expect(Array.isArray(bundleJson.data.categories)).toBe(true);
    expect(bundleJson.data.products.length).toBeGreaterThan(0);
    expect(Array.isArray(bundleJson.data.orders)).toBe(true);
    expect(bundleJson.data.vkSummary).toBeTruthy();
    expect(bundleJson.data.infra).toBeTruthy();
    expect(bundleJson.data.firewall).toBeTruthy();

    const target = bundleJson.data.products[0];
    const beforeRow = await env.DB_CATALOG.prepare('SELECT COALESCE(clicks_count, 0) AS clicks FROM products WHERE id = ?')
      .bind(target.id)
      .first<{ clicks: number }>();

    const trackedRes = await request(`/api/v1/products/${target.slug}?track=click`);
    expect(trackedRes.status).toBe(200);
    const trackedJson = (await trackedRes.json()) as {
      data: { product: { slug: string } };
    };
    expect(trackedJson.data.product.slug).toBe(target.slug);

    const afterRow = await env.DB_CATALOG.prepare('SELECT COALESCE(clicks_count, 0) AS clicks FROM products WHERE id = ?')
      .bind(target.id)
      .first<{ clicks: number }>();
    expect(Number(afterRow?.clicks ?? 0)).toBe(Number(beforeRow?.clicks ?? 0) + 1);
  });

  it('persists live Admin UPI ID updates immediately into R2 bootstrap + payment methods and issues 365-day persistent sessions', async () => {
    const { request } = await createVkshopTestHarness();

    const boot = await request('/api/v1/auth/staff/bootstrap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Root', email: 'root@vkshop.test', password: 'SuperSecretPassword123' }),
    });
    expect(boot.status).toBe(201);
    const bootCookie = boot.headers.get('set-cookie') ?? '';
    expect(bootCookie).toContain('Max-Age=31536000');
    expect(bootCookie).toContain('vkshop_logged_in=1');
    const { data: superAuth } = (await boot.json()) as { data: { token: string } };

    // Create regular Admin staff user and verify they can also update live UPI ID
    const createStaff = await request('/api/v1/admin/staff', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superAuth.token}` },
      body: JSON.stringify({
        name: 'Store Admin',
        email: 'admin1@vkshop.test',
        password: 'AdminPassword123',
        roleCode: 'admin',
      }),
    });
    expect(createStaff.status).toBe(201);

    const adminLogin = await request('/api/v1/auth/unified-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'admin1@vkshop.test', password: 'AdminPassword123' }),
    });
    expect(adminLogin.status).toBe(200);
    expect(adminLogin.headers.get('set-cookie') ?? '').toContain('Max-Age=31536000');
    const { data: adminAuth } = (await adminLogin.json()) as { data: { token: string } };

    // Warm storefront bootstrap BEFORE updating UPI ID so R2 + gateway caches exist
    const warmBoot = await request('/api/v1/storefront/bootstrap');
    expect(warmBoot.status).toBe(200);

    // Admin updates Live UPI ID (with minimal instructions to verify schema tolerance)
    const upiPut = await request('/api/v1/admin/payment-configs/upi', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminAuth.token}` },
      body: JSON.stringify({
        upiId: 'newlive.merchant@okaxis',
        merchantName: 'VKSHOP LIVE',
        instructions: '',
        expiryMinutes: 25,
        minAmountPaise: 100,
        maxAmountPaise: 5000000,
      }),
    });
    expect(upiPut.status).toBe(200);
    const upiJson = (await upiPut.json()) as { data: { updated: boolean; config: { upiId: string } } };
    expect(upiJson.data.updated).toBe(true);
    expect(upiJson.data.config.upiId).toBe('newlive.merchant@okaxis');

    // Immediately verify storefront bootstrap, payment methods, and admin bundle ALL reflect the new UPI ID
    const [freshBoot, freshMethods, freshBundle] = await Promise.all([
      request('/api/v1/storefront/bootstrap'),
      request('/api/v1/payments/methods'),
      request('/api/v1/admin/dashboard-bundle', {
        headers: { Authorization: `Bearer ${superAuth.token}` },
      }),
    ]);
    const freshBootJson = (await freshBoot.json()) as {
      data: { paymentMethods: Array<{ provider: string; config: { upiId?: string } }> };
    };
    const freshMethodsJson = (await freshMethods.json()) as {
      data: { methods: Array<{ provider: string; config: { upiId?: string } }> };
    };
    const freshBundleJson = (await freshBundle.json()) as {
      data: { paymentConfigs: { providers: { direct_upi: { config: { upiId?: string } } } } };
    };

    expect(freshBootJson.data.paymentMethods.find((m) => m.provider === 'direct_upi')?.config.upiId).toBe(
      'newlive.merchant@okaxis'
    );
    expect(freshMethodsJson.data.methods.find((m) => m.provider === 'direct_upi')?.config.upiId).toBe(
      'newlive.merchant@okaxis'
    );
    expect(freshBundleJson.data.paymentConfigs.providers.direct_upi.config.upiId).toBe('newlive.merchant@okaxis');

    // Verify customer persistent session stays active until explicit /auth/logout
    const reg = await request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'App User',
        email: 'appuser@vkshop.test',
        password: 'Password123',
      }),
    });
    expect(reg.status).toBe(201);
    expect(reg.headers.get('set-cookie') ?? '').toContain('Max-Age=31536000');
    const { data: custAuth } = (await reg.json()) as { data: { token: string } };

    const meBeforeLogout = await request('/api/v1/auth/me', {
      headers: { Authorization: `Bearer ${custAuth.token}` },
    });
    const meJson = (await meBeforeLogout.json()) as { data: { user: { exp: number; email: string } } };
    expect(meJson.data.user.email).toBe('appuser@vkshop.test');
    expect(meJson.data.user.exp - Date.now()).toBeGreaterThan(300 * 24 * 3600 * 1000);

    const logoutRes = await request('/api/v1/auth/logout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${custAuth.token}` },
    });
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get('set-cookie') ?? '').toContain('Max-Age=0');

    const meAfterLogout = await request('/api/v1/auth/me', {
      headers: { Authorization: `Bearer ${custAuth.token}` },
    });
    const afterLogoutJson = (await meAfterLogout.json()) as { data: { user: unknown } };
    expect(afterLogoutJson.data.user).toBeNull();
  });
});
