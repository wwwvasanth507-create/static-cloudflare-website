import { verifyHmacSha256Hex } from '@vkshop/auth';
import { AppError, paiseToDecimalString } from '@vkshop/shared';
import QRCode from 'qrcode';

export interface RazorpayConfig {
  keyId: string;
  keySecret: string;
  webhookSecret?: string;
}

export interface CashfreeConfig {
  appId: string;
  secretKey: string;
  webhookSecret?: string;
  env: 'sandbox' | 'production';
}

export interface DirectUpiConfig {
  upiId: string;
  merchantName: string;
  storeName: string;
  instructions: string;
  expiryMinutes: number;
  minAmountPaise: number;
  maxAmountPaise: number;
  manualVerificationEnabled: boolean;
}

export class RazorpayGateway {
  private cfg: RazorpayConfig;
  private fetchFn: typeof fetch;

  constructor(cfg: RazorpayConfig, fetchFn: typeof fetch = fetch) {
    this.cfg = cfg;
    this.fetchFn = fetchFn;
  }

  private authHeader(): string {
    return `Basic ${btoa(`${this.cfg.keyId}:${this.cfg.keySecret}`)}`;
  }

  async createOrder(params: {
    amountPaise: number;
    receipt: string;
    notes?: Record<string, string>;
  }): Promise<{ id: string; amount: number; currency: 'INR'; status: string }> {
    const res = await this.fetchFn('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        Authorization: this.authHeader(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: params.amountPaise,
        currency: 'INR',
        receipt: params.receipt,
        notes: params.notes ?? {},
      }),
    });
    if (!res.ok) {
      throw new AppError(`Razorpay order creation failed (${res.status}).`, 502, 'RAZORPAY_ORDER_FAILED');
    }
    return (await res.json()) as { id: string; amount: number; currency: 'INR'; status: string };
  }

  async verifyCheckoutSignature(params: {
    razorpayOrderId: string;
    razorpayPaymentId: string;
    razorpaySignature: string;
  }): Promise<boolean> {
    const payload = `${params.razorpayOrderId}|${params.razorpayPaymentId}`;
    return verifyHmacSha256Hex(this.cfg.keySecret, payload, params.razorpaySignature);
  }

  async verifyWebhookSignature(rawBody: string, signatureHeader: string | null): Promise<boolean> {
    if (!this.cfg.webhookSecret || !signatureHeader) return false;
    return verifyHmacSha256Hex(this.cfg.webhookSecret, rawBody, signatureHeader);
  }

  async initiateRefund(params: {
    razorpayPaymentId: string;
    amountPaise: number;
    reason?: string;
  }): Promise<{ id: string; status: string }> {
    const res = await this.fetchFn(
      `https://api.razorpay.com/v1/payments/${encodeURIComponent(params.razorpayPaymentId)}/refund`,
      {
        method: 'POST',
        headers: {
          Authorization: this.authHeader(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          amount: params.amountPaise,
          notes: { reason: params.reason ?? 'Customer refund' },
        }),
      }
    );
    if (!res.ok) {
      throw new AppError(`Razorpay refund failed (${res.status}).`, 502, 'RAZORPAY_REFUND_FAILED');
    }
    return (await res.json()) as { id: string; status: string };
  }
}

export class CashfreeGateway {
  private cfg: CashfreeConfig;
  private fetchFn: typeof fetch;

  constructor(cfg: CashfreeConfig, fetchFn: typeof fetch = fetch) {
    this.cfg = cfg;
    this.fetchFn = fetchFn;
  }

  private get baseUrl(): string {
    return this.cfg.env === 'production'
      ? 'https://api.cashfree.com/pg'
      : 'https://sandbox.cashfree.com/pg';
  }

  private headers(): Record<string, string> {
    return {
      'x-client-id': this.cfg.appId,
      'x-client-secret': this.cfg.secretKey,
      'x-api-version': '2023-08-01',
      'Content-Type': 'application/json',
    };
  }

  async createOrderSession(params: {
    orderId: string;
    amountPaise: number;
    customerId: string;
    customerEmail: string;
    customerPhone: string;
    returnUrl: string;
  }): Promise<{ cf_order_id: string; payment_session_id: string; order_status: string }> {
    const res = await this.fetchFn(`${this.baseUrl}/orders`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        order_id: params.orderId,
        order_amount: Number(paiseToDecimalString(params.amountPaise)),
        order_currency: 'INR',
        customer_details: {
          customer_id: params.customerId,
          customer_email: params.customerEmail,
          customer_phone: params.customerPhone || '9999999999',
        },
        order_meta: {
          return_url: params.returnUrl,
        },
      }),
    });
    if (!res.ok) {
      throw new AppError(`Cashfree session creation failed (${res.status}).`, 502, 'CASHFREE_ORDER_FAILED');
    }
    return (await res.json()) as { cf_order_id: string; payment_session_id: string; order_status: string };
  }

  async fetchOrderStatus(orderId: string): Promise<{ order_status: string; order_amount: number }> {
    const res = await this.fetchFn(`${this.baseUrl}/orders/${encodeURIComponent(orderId)}`, {
      method: 'GET',
      headers: this.headers(),
    });
    if (!res.ok) {
      throw new AppError(`Cashfree status check failed (${res.status}).`, 502, 'CASHFREE_STATUS_FAILED');
    }
    return (await res.json()) as { order_status: string; order_amount: number };
  }

  async verifyWebhookSignature(params: {
    rawBody: string;
    timestampHeader: string | null;
    signatureHeader: string | null;
  }): Promise<boolean> {
    if (!this.cfg.webhookSecret || !params.timestampHeader || !params.signatureHeader) return false;
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(this.cfg.webhookSecret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const sig = await crypto.subtle.sign(
      'HMAC',
      key,
      new TextEncoder().encode(`${params.timestampHeader}${params.rawBody}`)
    );
    const computedBase64 = btoa(String.fromCharCode(...new Uint8Array(sig)));
    return computedBase64 === params.signatureHeader;
  }

  async initiateRefund(params: {
    orderId: string;
    refundId: string;
    amountPaise: number;
    reason: string;
  }): Promise<{ cf_refund_id: string; refund_status: string }> {
    const res = await this.fetchFn(`${this.baseUrl}/orders/${encodeURIComponent(params.orderId)}/refunds`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        refund_id: params.refundId,
        refund_amount: Number(paiseToDecimalString(params.amountPaise)),
        refund_note: params.reason,
      }),
    });
    if (!res.ok) {
      throw new AppError(`Cashfree refund failed (${res.status}).`, 502, 'CASHFREE_REFUND_FAILED');
    }
    return (await res.json()) as { cf_refund_id: string; refund_status: string };
  }
}

export function buildUpiPaymentUri(params: {
  upiId: string;
  merchantName: string;
  amountPaise: number;
  orderReference: string;
}): string {
  const amount = paiseToDecimalString(params.amountPaise);
  const qs = new URLSearchParams({
    pa: params.upiId,
    pn: params.merchantName,
    am: amount,
    cu: 'INR',
    tn: params.orderReference,
  });
  return `upi://pay?${qs.toString()}`;
}

export async function generateDynamicUpiQrSvg(upiUri: string): Promise<string> {
  return QRCode.toString(upiUri, {
    type: 'svg',
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 240,
  });
}
