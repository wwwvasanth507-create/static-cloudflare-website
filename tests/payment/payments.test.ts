import { describe, expect, it } from 'vitest';
import { CashfreeGateway, RazorpayGateway, buildUpiPaymentUri, generateDynamicUpiQrSvg } from '@vkshop/payments';
import { createVkshopTestHarness } from '../helpers/test-env.ts';

async function hmacHex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmacBase64(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

describe('Payments: Razorpay, Cashfree, Dynamic UPI QR & Manual Verifier Security', () => {
  it('verifies Razorpay checkout & webhook signatures and blocks duplicate webhooks', async () => {
    const { request, env } = await createVkshopTestHarness();

    const rzp = new RazorpayGateway({
      keyId: env.RAZORPAY_KEY_ID!,
      keySecret: env.RAZORPAY_KEY_SECRET!,
      webhookSecret: env.RAZORPAY_WEBHOOK_SECRET!,
    });
    const validSig = await hmacHex(env.RAZORPAY_KEY_SECRET!, 'order_rzp_1|pay_rzp_1');
    expect(
      await rzp.verifyCheckoutSignature({
        razorpayOrderId: 'order_rzp_1',
        razorpayPaymentId: 'pay_rzp_1',
        razorpaySignature: validSig,
      })
    ).toBe(true);
    expect(
      await rzp.verifyCheckoutSignature({
        razorpayOrderId: 'order_rzp_1',
        razorpayPaymentId: 'pay_rzp_1',
        razorpaySignature: '0'.repeat(64),
      })
    ).toBe(false);

    // Webhook invalid signature -> 401
    const badWh = await request('/api/v1/payments/razorpay/webhook', {
      method: 'POST',
      headers: { 'X-Razorpay-Signature': 'bad', 'X-Razorpay-Event-Id': 'evt_1' },
      body: JSON.stringify({ event: 'payment.captured' }),
    });
    expect(badWh.status).toBe(401);

    // Webhook valid signature + duplicate guard
    const raw = JSON.stringify({ event: 'payment.captured', payload: {} });
    const whSig = await hmacHex(env.RAZORPAY_WEBHOOK_SECRET!, raw);
    const okWh = await request('/api/v1/payments/razorpay/webhook', {
      method: 'POST',
      headers: { 'X-Razorpay-Signature': whSig, 'X-Razorpay-Event-Id': 'evt_rzp_dup' },
      body: raw,
    });
    expect(okWh.status).toBe(200);

    const dupWh = await request('/api/v1/payments/razorpay/webhook', {
      method: 'POST',
      headers: { 'X-Razorpay-Signature': whSig, 'X-Razorpay-Event-Id': 'evt_rzp_dup' },
      body: raw,
    });
    const dupJson = (await dupWh.json()) as { data: { duplicate: boolean } };
    expect(dupJson.data.duplicate).toBe(true);
  });

  it('verifies Cashfree webhook signature and generates dynamic UPI QR SVGs', async () => {
    const cf = new CashfreeGateway({
      appId: 'app',
      secretKey: 'sec',
      webhookSecret: 'cf_wh_sec',
      env: 'sandbox',
    });
    const ts = '1730000000';
    const raw = JSON.stringify({ type: 'PAYMENT_SUCCESS_WEBHOOK' });
    const sig = await hmacBase64('cf_wh_sec', `${ts}${raw}`);
    expect(await cf.verifyWebhookSignature({ rawBody: raw, timestampHeader: ts, signatureHeader: sig })).toBe(true);
    expect(await cf.verifyWebhookSignature({ rawBody: raw, timestampHeader: ts, signatureHeader: 'bad' })).toBe(false);

    const upiUri = buildUpiPaymentUri({
      upiId: 'vkshop@upi',
      merchantName: 'VKSHOP INDIA',
      amountPaise: 499900,
      orderReference: 'VK-ORD-1001',
    });
    expect(upiUri).toContain('pa=vkshop%40upi');
    expect(upiUri).toContain('am=4999.00');
    expect(upiUri).toContain('cu=INR');
    expect(upiUri).toContain('tn=VK-ORD-1001');

    const svg = await generateDynamicUpiQrSvg(upiUri);
    expect(svg).toContain('<svg');
    expect(svg).toContain('</svg>');
  });

  it('enforces manual UPI verification: no auto-approve on UTR, duplicate UTR blocked, mandatory reject reason, no double approve', async () => {
    const { request } = await createVkshopTestHarness();

    // Bootstrap Super Admin & create a Payment Verifier
    const bootRes = await request('/api/v1/auth/staff/bootstrap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Root', email: 'root@vkshop.test', password: 'SuperSecretPassword123' }),
    });
    const { data: adminAuth } = (await bootRes.json()) as { data: { token: string } };

    await request('/api/v1/admin/staff', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminAuth.token}` },
      body: JSON.stringify({
        name: 'Priya Verifier',
        email: 'verifier@vkshop.test',
        password: 'VerifierPassword123',
        roleCode: 'payment_verifier',
      }),
    });

    const verLogin = await request('/api/v1/auth/staff/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'verifier@vkshop.test', password: 'VerifierPassword123' }),
    });
    const { data: verAuth } = (await verLogin.json()) as { data: { token: string } };

    // Register customer & checkout with direct_upi
    const custReg = await request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fullName: 'Karthik', email: 'karthik@vkshop.test', password: 'CustomerPass123' }),
    });
    const { data: custAuth } = (await custReg.json()) as { data: { token: string } };

    const coRes = await request('/api/v1/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${custAuth.token}` },
      body: JSON.stringify({
        paymentMethod: 'direct_upi',
        items: [{ productId: 'prd-anc-headphones', quantity: 1 }],
        shippingAddress: {
          recipientName: 'Karthik',
          phone: '9876543210',
          line1: '12 Anna Salai',
          city: 'Chennai',
          state: 'Tamil Nadu',
          postalCode: '600002',
        },
      }),
    });
    expect(coRes.status).toBe(201);
    const { data: co } = (await coRes.json()) as { data: { orderId: string; paymentId: string } };

    // Generate dynamic QR
    const qrRes = await request('/api/v1/payments/upi/qr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${custAuth.token}` },
      body: JSON.stringify({ orderId: co.orderId }),
    });
    expect(qrRes.status).toBe(200);

    // Submit UTR -> strictly PENDING_VERIFICATION (NOT PAID!)
    const utrRes = await request('/api/v1/payments/upi/submit-utr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${custAuth.token}` },
      body: JSON.stringify({ paymentId: co.paymentId, utrNumber: 'UTR432198765432' }),
    });
    expect(utrRes.status).toBe(201);
    const { data: utrData } = (await utrRes.json()) as { data: { verificationId: string; status: string } };
    expect(utrData.status).toBe('PENDING_VERIFICATION');

    // Order must NOT be PAID yet
    const ordCheck = await request(`/api/v1/orders/${co.orderId}`, {
      headers: { Authorization: `Bearer ${custAuth.token}` },
    });
    const { data: ordData } = (await ordCheck.json()) as { data: { order: { payment_status: string } } };
    expect(ordData.order.payment_status).toBe('PENDING_VERIFICATION');

    // Duplicate UTR blocked -> 409
    const dupUtr = await request('/api/v1/payments/upi/submit-utr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${custAuth.token}` },
      body: JSON.stringify({ paymentId: co.paymentId, utrNumber: 'UTR432198765432' }),
    });
    expect(dupUtr.status).toBe(409);

    // Reject without mandatory reason -> 400
    const badReject = await request(`/api/v1/verifier/payments/${utrData.verificationId}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${verAuth.token}` },
      body: JSON.stringify({ decision: 'REJECT' }),
    });
    expect(badReject.status).toBe(400);

    // Verifier approves payment -> atomic PAID
    const approveRes = await request(`/api/v1/verifier/payments/${utrData.verificationId}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${verAuth.token}` },
      body: JSON.stringify({ decision: 'APPROVE', internalNote: 'Matched in merchant bank statement' }),
    });
    expect(approveRes.status).toBe(200);

    // Double approval blocked -> 409
    const doubleApprove = await request(`/api/v1/verifier/payments/${utrData.verificationId}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${verAuth.token}` },
      body: JSON.stringify({ decision: 'APPROVE' }),
    });
    expect(doubleApprove.status).toBe(409);
  });
});
