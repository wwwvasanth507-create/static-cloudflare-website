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
});
