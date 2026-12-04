import { describe, expect, it } from 'vitest';
import { createVkshopTestHarness } from '../helpers/test-env.ts';

describe('Security: RBAC Isolation, Injection Defense, Error Hygiene & Rate Limiting', () => {
  it('enforces strict RBAC separating Customer, Payment Verifier, and Super Admin', async () => {
    const { request } = await createVkshopTestHarness();

    await request('/api/v1/auth/staff/bootstrap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Root', email: 'root@vkshop.test', password: 'SuperSecretPassword123' }),
    });
    const rootLogin = await request('/api/v1/auth/staff/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'root@vkshop.test', password: 'SuperSecretPassword123' }),
    });
    const { data: rootAuth } = (await rootLogin.json()) as { data: { token: string } };

    // Create Verifier
    await request('/api/v1/admin/staff', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rootAuth.token}` },
      body: JSON.stringify({
        name: 'Verifier One',
        email: 'ver1@vkshop.test',
        password: 'VerifierPass1234',
        roleCode: 'payment_verifier',
      }),
    });
    const verLogin = await request('/api/v1/auth/staff/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ver1@vkshop.test', password: 'VerifierPass1234' }),
    });
    const { data: verAuth } = (await verLogin.json()) as { data: { token: string } };

    // Register Customer
    const custReg = await request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fullName: 'Customer', email: 'cust@vkshop.test', password: 'CustomerPass123' }),
    });
    const { data: custAuth } = (await custReg.json()) as { data: { token: string } };

    // Customer cannot access verifier queue or admin endpoints
    expect((await request('/api/v1/verifier/payments', { headers: { Authorization: `Bearer ${custAuth.token}` } })).status).toBe(403);
    expect((await request('/api/v1/admin/staff', { headers: { Authorization: `Bearer ${custAuth.token}` } })).status).toBe(403);

    // Payment Verifier cannot alter UPI merchant config, create products, or create staff
    const verEditUpi = await request('/api/v1/admin/payment-configs/upi', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${verAuth.token}` },
      body: JSON.stringify({
        upiId: 'hacker@upi',
        merchantName: 'Hack',
        storeName: 'Hack',
        instructions: 'Pay me instead',
        expiryMinutes: 10,
        minAmountPaise: 100,
        maxAmountPaise: 10000,
        manualVerificationEnabled: true,
      }),
    });
    expect(verEditUpi.status).toBe(403);

    const verCreateStaff = await request('/api/v1/admin/staff', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${verAuth.token}` },
      body: JSON.stringify({
        name: 'Rogue Admin',
        email: 'rogue@vkshop.test',
        password: 'RoguePassword123',
        roleCode: 'super_admin',
      }),
    });
    expect(verCreateStaff.status).toBe(403);

    // Revoked session after logout is rejected (401)
    await request('/api/v1/auth/logout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${custAuth.token}` },
    });
    const afterLogout = await request('/api/v1/customers/me', {
      headers: { Authorization: `Bearer ${custAuth.token}` },
    });
    expect(afterLogout.status).toBe(401);
  });

  it('safely handles SQL injection payloads in search and omits stack traces on errors', async () => {
    const { request } = await createVkshopTestHarness();
    const sqliRes = await request("/api/v1/products?q=' OR 1=1; DROP TABLE products; --");
    expect(sqliRes.status).toBe(200);

    const stillIntact = await request('/api/v1/products');
    const json = (await stillIntact.json()) as { data: { items: unknown[] } };
    expect(json.data.items.length).toBeGreaterThanOrEqual(6);

    const badJson = await request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid-json',
    });
    const text = await badJson.text();
    expect(text).not.toMatch(/at\s+\w+\s+\(/); // Never leak stack traces
  });

  it('routes all roles accurately through /api/v1/auth/unified-login', async () => {
    const { request } = await createVkshopTestHarness();

    const boot = await request('/api/v1/auth/staff/bootstrap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Root', email: 'root@vkshop.test', password: 'SuperSecretPassword123' }),
    });
    const { data: rootAuth } = (await boot.json()) as { data: { token: string } };

    await request('/api/v1/admin/staff', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rootAuth.token}` },
      body: JSON.stringify({
        name: 'Verifier',
        email: 'ver@vkshop.test',
        password: 'VerifierPass1234',
        roleCode: 'payment_verifier',
      }),
    });

    await request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fullName: 'Shopper', email: 'shopper@vkshop.test', password: 'ShopperPass123' }),
    });

    const adminRes = await request('/api/v1/auth/unified-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'root@vkshop.test', password: 'SuperSecretPassword123' }),
    });
    expect(adminRes.status).toBe(200);
    const adminBody = (await adminRes.json()) as { data: { user: { role: string }; redirectTo: string } };
    expect(adminBody.data.user.role).toBe('super_admin');
    expect(adminBody.data.redirectTo).toBe('/admin/');

    const verRes = await request('/api/v1/auth/unified-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ver@vkshop.test', password: 'VerifierPass1234' }),
    });
    expect(verRes.status).toBe(200);
    const verBody = (await verRes.json()) as { data: { user: { role: string }; redirectTo: string } };
    expect(verBody.data.user.role).toBe('payment_verifier');
    expect(verBody.data.redirectTo).toBe('/verifier/');

    const custRes = await request('/api/v1/auth/unified-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'shopper@vkshop.test', password: 'ShopperPass123' }),
    });
    expect(custRes.status).toBe(200);
    const custBody = (await custRes.json()) as { data: { user: { role: string }; redirectTo: string } };
    expect(custBody.data.user.role).toBe('customer');
    expect(custBody.data.redirectTo).toBe('/');
  });

  it('blocks unwanted scanner/bot/method requests at zero D1 cost and syncs rules across Primary & Peer accounts', async () => {
    const h1 = await createVkshopTestHarness();
    const h2 = await createVkshopTestHarness();

    // 1. Static /robots.txt without touching D1
    const robots = await h1.request('/robots.txt');
    expect(robots.status).toBe(200);
    expect(await robots.text()).toContain('Disallow: /api/');

    // 2. Exploit scanner paths, scanner UAs, and invalid HTTP methods blocked immediately
    const envProbe = await h1.request('/.env', { headers: { 'CF-Connecting-IP': '198.51.100.25' } });
    expect(envProbe.status).toBe(403);
    expect(envProbe.headers.get('X-VKSHOP-Blocked-By')).toBe('edge-firewall');

    const wpProbe = await h1.request('/wp-login.php', { headers: { 'CF-Connecting-IP': '198.51.100.25' } });
    expect(wpProbe.status).toBe(403);

    const uaProbe = await h1.request('/api/v1/products', {
      headers: { 'User-Agent': 'sqlmap/1.7.8#stable', 'CF-Connecting-IP': '198.51.100.25' },
    });
    expect(uaProbe.status).toBe(403);

    const webdavReq = await h1.request('/api/v1/products', {
      method: 'PROPFIND',
      headers: { 'CF-Connecting-IP': '198.51.100.25' },
    });
    expect(webdavReq.status).toBe(405);

    // 5th strike triggers temporary IP auto-ban even on normal paths, while honest IP stays 200
    await h1.request('/.git/config', { headers: { 'CF-Connecting-IP': '198.51.100.25' } });
    const autoBannedNormal = await h1.request('/api/v1/products', {
      headers: { 'CF-Connecting-IP': '198.51.100.25', 'User-Agent': 'Mozilla/5.0' },
    });
    expect(autoBannedNormal.status).toBe(403);
    expect(autoBannedNormal.headers.get('X-VKSHOP-Block-Reason')).toContain('AUTO_BANNED');

    // Oversized JSON payload blocked cleanly at edge before reading body
    const hugeBody = await h1.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '203.0.113.10', 'Content-Length': '5000000' },
      body: '{}',
    });
    expect(hugeBody.status).toBe(413);

    const legitimate = await h1.request('/api/v1/products', {
      headers: { 'CF-Connecting-IP': '203.0.113.10', 'User-Agent': 'Mozilla/5.0' },
    });
    expect(legitimate.status).toBe(200);

    // 3. Super Admin updates cluster firewall rule -> propagates across Primary + Peer accounts!
    const boot1 = await h1.request('/api/v1/auth/staff/bootstrap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Root', email: 'root@vkshop.test', password: 'SuperSecretPassword123' }),
    });
    const { data: rootAuth } = (await boot1.json()) as { data: { token: string } };

    // Sync h1 firewall policy and replicate it into h2 via /cluster/firewall
    const fwUpdate = await h1.request('/api/v1/admin/infra/firewall', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rootAuth.token}` },
      body: JSON.stringify({
        blockedIps: ['45.33.32.156'],
        blockedCountries: ['KP'],
        blockedPaths: ['/api/v1/blocked-probe'],
      }),
    });
    expect(fwUpdate.status).toBe(200);
    const { data: fwData } = (await fwUpdate.json()) as { data: { policy: unknown } };

    const { signInternalHeaders } = await import('@vkshop/auth');
    const syncBody = JSON.stringify({ policy: fwData.policy });
    const h2Sig = await signInternalHeaders({
      secret: h2.env.INTERNAL_SERVICE_SIGNING_SECRET!,
      method: 'POST',
      path: '/api/v1/cluster/firewall',
      bodyText: syncBody,
    });
    const peerSyncRes = await h2.request('/api/v1/cluster/firewall', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...h2Sig },
      body: syncBody,
    });
    expect(peerSyncRes.status).toBe(200);

    // Both Primary (h1) and Peer (h2) now block the exact IP, country, and path!
    expect((await h1.request('/api/v1/products', { headers: { 'CF-Connecting-IP': '45.33.32.156' } })).status).toBe(403);
    expect((await h2.request('/api/v1/products', { headers: { 'CF-Connecting-IP': '45.33.32.156' } })).status).toBe(403);
    expect((await h2.request('/api/v1/products', { headers: { 'CF-IPCountry': 'KP', 'CF-Connecting-IP': '1.2.3.4' } })).status).toBe(403);
    expect((await h2.request('/api/v1/blocked-probe', { headers: { 'CF-Connecting-IP': '1.2.3.5' } })).status).toBe(403);
  });

  it('never false-blocks passive /auth/me or auto-bans IPs into edge-shield lockout on rate-limit bursts', async () => {
    const { request } = await createVkshopTestHarness();
    const adminIp = '203.0.113.77';

    // 70 rapid passive session-check GETs never trigger 429 or edge-shield block
    for (let i = 0; i < 70; i += 1) {
      const me = await request('/api/v1/auth/me', { headers: { 'CF-Connecting-IP': adminIp } });
      expect(me.status).toBe(200);
      const boot = await request('/api/v1/auth/staff/bootstrap-status', { headers: { 'CF-Connecting-IP': adminIp } });
      expect(boot.status).toBe(200);
    }

    // Even if POST auth bursts hit 429, normal storefront/admin routes are NEVER permanently auto-banned with 403
    for (let i = 0; i < 75; i += 1) {
      await request('/api/v1/auth/unified-login', {
        method: 'POST',
        headers: { 'CF-Connecting-IP': '203.0.113.88', 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'nobody@vkshop.test', password: 'wrong' }),
      });
    }
    const normalAfterBurst = await request('/api/v1/products', {
      headers: { 'CF-Connecting-IP': '203.0.113.88', 'User-Agent': 'Mozilla/5.0' },
    });
    expect(normalAfterBurst.status).toBe(200);
    expect(normalAfterBurst.headers.get('X-VKSHOP-Blocked-By')).toBeNull();
  });
});
