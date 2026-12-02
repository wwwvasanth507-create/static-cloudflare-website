import { describe, expect, it } from 'vitest';
import {
  generateTotpCode,
  generateTotpSecret,
  hashPassword,
  signInternalHeaders,
  verifyInternalHeaders,
  verifyPassword,
  verifyTotpCode,
} from '@vkshop/auth';
import { calculateOrderPricing, formatINR, paiseToDecimalString } from '@vkshop/shared';

describe('Unit: Integer Paise Pricing & Auth Cryptography', () => {
  it('computes INR pricing purely in integer paise with coupons and shipping threshold', () => {
    const underThreshold = calculateOrderPricing({
      lines: [{ unitPricePaise: 49900, gstBps: 1800, quantity: 1 }],
    });
    expect(underThreshold.subtotalPaise).toBe(49900);
    expect(underThreshold.shippingPaise).toBe(4900);
    expect(underThreshold.totalPaise).toBe(54800);

    const withCoupon = calculateOrderPricing({
      lines: [{ unitPricePaise: 120000, gstBps: 1800, quantity: 1 }],
      coupon: {
        code: 'VKSHOP10',
        discountType: 'percent',
        discountValue: 10,
        minOrderPaise: 50000,
        maxDiscountPaise: 100000,
      },
    });
    expect(withCoupon.discountPaise).toBe(12000);
    expect(withCoupon.shippingPaise).toBe(0);
    expect(withCoupon.totalPaise).toBe(108000);
    expect(paiseToDecimalString(withCoupon.totalPaise)).toBe('1080.00');
    expect(formatINR(108000)).toContain('1,080');
  });

  it('hashes & verifies passwords, TOTP MFA codes, and signed internal service requests', async () => {
    const { hash, salt } = await hashPassword('StrongPass!2026');
    expect(await verifyPassword('StrongPass!2026', hash, salt)).toBe(true);
    expect(await verifyPassword('WrongPass!2026', hash, salt)).toBe(false);

    const totpSecret = generateTotpSecret();
    const now = Date.now();
    const code = await generateTotpCode(totpSecret, now);
    expect(code).toMatch(/^\d{6}$/);
    expect(await verifyTotpCode(totpSecret, code, now)).toBe(true);
    expect(await verifyTotpCode(totpSecret, '000000', now)).toBe(false);

    const headers = await signInternalHeaders({
      secret: 'internal-secret-32-chars-minimum',
      method: 'POST',
      path: '/internal/inventory/reserve',
      bodyText: '{"orderId":"123"}',
      timestampMs: now,
    });
    expect(
      await verifyInternalHeaders({
        secret: 'internal-secret-32-chars-minimum',
        method: 'POST',
        path: '/internal/inventory/reserve',
        bodyText: '{"orderId":"123"}',
        timestampHeader: headers['X-VKShop-Timestamp'],
        signatureHeader: headers['X-VKShop-Signature'],
        nowMs: now + 1000,
      })
    ).toBe(true);

    // Expired timestamp > 5m rejected
    expect(
      await verifyInternalHeaders({
        secret: 'internal-secret-32-chars-minimum',
        method: 'POST',
        path: '/internal/inventory/reserve',
        bodyText: '{"orderId":"123"}',
        timestampHeader: headers['X-VKShop-Timestamp'],
        signatureHeader: headers['X-VKShop-Signature'],
        nowMs: now + 10 * 60_000,
      })
    ).toBe(false);
  });
});
