import { describe, expect, it } from 'vitest';
import { createVkshopTestHarness } from '../helpers/test-env.ts';

describe('E2E: Full Customer -> UPI -> Verifier -> Admin Fulfillment Journey', () => {
  it('completes end-to-end purchase, inventory commit, verification, fulfillment, and verified review', async () => {
    const { request } = await createVkshopTestHarness();

    // Health check
    const health = await request('/api/v1/health');
    expect(health.status).toBe(200);
    const healthJson = (await health.json()) as { data: { shardsHealthy: boolean; currency: string } };
    expect(healthJson.data.shardsHealthy).toBe(true);
    expect(healthJson.data.currency).toBe('INR');

    // Setup Admin + Verifier
    const boot = await request('/api/v1/auth/staff/bootstrap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Super Admin', email: 'super@vkshop.test', password: 'SuperPassword123' }),
    });
    const { data: adminAuth } = (await boot.json()) as { data: { token: string } };

    // Customer registers & shops
    const reg = await request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Meenakshi',
        email: 'meenakshi@vkshop.test',
        phone: '9840123456',
        password: 'MeenakshiPass123',
        language: 'ta',
      }),
    });
    const { data: custAuth } = (await reg.json()) as { data: { token: string } };

    const checkout = await request('/api/v1/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${custAuth.token}` },
      body: JSON.stringify({
        paymentMethod: 'direct_upi',
        couponCode: 'VKSHOP10',
        items: [{ productId: 'prd-filter-coffee', quantity: 2 }],
        shippingAddress: {
          recipientName: 'Meenakshi',
          phone: '9840123456',
          line1: '45 West Masi Street',
          city: 'Madurai',
          state: 'Tamil Nadu',
          postalCode: '625001',
        },
      }),
    });
    expect(checkout.status).toBe(201);
    const { data: co } = (await checkout.json()) as {
      data: { orderId: string; paymentId: string; pricing: { totalPaise: number } };
    };
    // 2 * 129900 = 259800; 10% off = 25980; total = 233820 (free shipping >= 99900)
    expect(co.pricing.totalPaise).toBe(233820);

    // Submit UTR & verify via Super Admin (acting as verifier)
    const utr = await request('/api/v1/payments/upi/submit-utr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${custAuth.token}` },
      body: JSON.stringify({ paymentId: co.paymentId, utrNumber: '512345678901' }),
    });
    const { data: utrData } = (await utr.json()) as { data: { verificationId: string } };

    const approve = await request(`/api/v1/verifier/payments/${utrData.verificationId}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminAuth.token}` },
      body: JSON.stringify({ decision: 'APPROVE' }),
    });
    expect(approve.status).toBe(200);

    // Admin advances order to SHIPPED
    const ship = await request(`/api/v1/admin/orders/${co.orderId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminAuth.token}` },
      body: JSON.stringify({ status: 'SHIPPED', note: 'Dispatched from Chennai MAA-01 Hub' }),
    });
    expect(ship.status).toBe(200);

    // Customer submits verified-purchase review
    const rev = await request('/api/v1/products/prd-filter-coffee/reviews', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${custAuth.token}` },
      body: JSON.stringify({ rating: 5, title: 'Authentic brass', comment: 'Brewed great filter coffee!' }),
    });
    expect(rev.status).toBe(201);
  });
});
