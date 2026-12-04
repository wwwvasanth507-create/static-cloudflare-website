import { hasPermission } from '@vkshop/auth';
import { enqueueOutboxEvent } from '@vkshop/database';
import {
  CashfreeGateway,
  RazorpayGateway,
  buildUpiPaymentUri,
  generateDynamicUpiQrSvg,
  type DirectUpiConfig,
} from '@vkshop/payments';
import { AppError, formatINR, okEnvelope } from '@vkshop/shared';
import { upiConfigUpdateSchema, upiSubmitSchema, verifierDecisionSchema } from '@vkshop/validation';
import { Hono } from 'hono';
import type { GatewayVariables, VkshopEnv } from '../../gateway/src/env.ts';
import {
  commitInventoryReservation,
  releaseInventoryReservation,
} from '../../inventory-service/src/index.ts';
import { publishRealtimeEvent } from '../../notification-service/src/index.ts';
import { enqueueLiveWhatsAppActivity } from '../../notification-service/src/whatsapp.ts';
import { scheduleCatalogSync, syncCatalogToR2Snapshot } from '../../catalog-service/src/r2-catalog.ts';
import { creditSellerForOrder, reverseSellerCreditForOrder } from '../../order-service/src/order-helpers.ts';

async function markPaymentPaidAtomically(params: {
  env: VkshopEnv;
  paymentId: string;
  orderId: string;
  customerId: string;
  providerPaymentId: string;
  actorId: string;
  note: string;
}): Promise<boolean> {
  const upd = await params.env.DB_ORDERS.prepare(
    `UPDATE payments
     SET status = 'PAID', provider_payment_id = COALESCE(?, provider_payment_id), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE id = ? AND status IN ('CREATED', 'PENDING_VERIFICATION')`
  )
    .bind(params.providerPaymentId, params.paymentId)
    .run();

  if ((upd.meta.changes ?? 0) === 0) return false;

  await params.env.DB_ORDERS.batch([
    params.env.DB_ORDERS.prepare(
      `UPDATE orders
       SET payment_status = 'PAID',
           order_status = 'CONFIRMED',
           delivery_stage = 'Confirmed',
           admin_verified_status = 'APPROVED',
           admin_verified_by = COALESCE(admin_verified_by, ?),
           admin_verified_at = COALESCE(admin_verified_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
           seller_acceptance_status = CASE WHEN seller_acceptance_status = 'AWAITING_ADMIN' THEN 'PENDING' ELSE seller_acceptance_status END,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ?`
    ).bind(params.actorId, params.orderId),
    params.env.DB_ORDERS.prepare(
      `INSERT INTO order_status_history (id, order_id, from_status, to_status, changed_by, note)
       VALUES (?, ?, 'PAYMENT_PENDING', 'CONFIRMED', ?, ?)`
    ).bind(`osh_${crypto.randomUUID()}`, params.orderId, params.actorId, params.note),
  ]);

  // Credit seller store balance & lifetime sales atomically (at most once) + award customer reward points using Admin reward_settings
  await creditSellerForOrder(params.env, params.orderId);
  const [ordRow, rewSetRow] = await Promise.all([
    params.env.DB_ORDERS.prepare('SELECT subtotal_paise FROM orders WHERE id = ?')
      .bind(params.orderId)
      .first<{ subtotal_paise: number }>(),
    params.env.DB_CONTROL.prepare("SELECT setting_value_json FROM system_settings WHERE setting_key = 'reward_settings'")
      .first<{ setting_value_json: string }>(),
  ]);
  const rSet = rewSetRow?.setting_value_json
    ? (JSON.parse(rewSetRow.setting_value_json) as { enableRewards?: boolean; pointsPer100Inr?: number })
    : { enableRewards: true, pointsPer100Inr: 1 };
  const ptsRate = Math.max(0, Number(rSet.pointsPer100Inr ?? 1));
  const earnedPts = rSet.enableRewards !== false ? Math.floor(((ordRow?.subtotal_paise ?? 0) / 10000) * ptsRate) : 0;
  if (earnedPts > 0) {
    await params.env.DB_CUSTOMERS.prepare(
      `INSERT INTO reward_points (id, customer_id, points, tx_type, description, order_id)
       VALUES (?, ?, ?, 'credit', 'Purchase reward points', ?)`
    )
      .bind(`rpt_${crypto.randomUUID()}`, params.customerId, earnedPts, params.orderId)
      .run();
  }

  await commitInventoryReservation({ db: params.env.DB_INVENTORY, orderId: params.orderId });
  await enqueueOutboxEvent(params.env.DB_ORDERS, {
    aggregateType: 'payment',
    aggregateId: params.paymentId,
    eventType: 'PAYMENT_CONFIRMED',
    payload: { paymentId: params.paymentId, orderId: params.orderId },
  });

  await publishRealtimeEvent(params.env, `customer:${params.customerId}`, 'PAYMENT_CONFIRMED', {
    orderId: params.orderId,
    paymentId: params.paymentId,
  });

  return true;
}

function getRazorpay(env: VkshopEnv): RazorpayGateway {
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
    throw new AppError(
      'Razorpay credentials (RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET) are not configured.',
      503,
      'RAZORPAY_NOT_CONFIGURED'
    );
  }
  return new RazorpayGateway({
    keyId: env.RAZORPAY_KEY_ID,
    keySecret: env.RAZORPAY_KEY_SECRET,
    webhookSecret: env.RAZORPAY_WEBHOOK_SECRET,
  });
}

function getCashfree(env: VkshopEnv): CashfreeGateway {
  if (!env.CASHFREE_APP_ID || !env.CASHFREE_SECRET_KEY) {
    throw new AppError(
      'Cashfree credentials (CASHFREE_APP_ID, CASHFREE_SECRET_KEY) are not configured.',
      503,
      'CASHFREE_NOT_CONFIGURED'
    );
  }
  return new CashfreeGateway({
    appId: env.CASHFREE_APP_ID,
    secretKey: env.CASHFREE_SECRET_KEY,
    webhookSecret: env.CASHFREE_WEBHOOK_SECRET,
    env: env.CASHFREE_ENV === 'production' ? 'production' : 'sandbox',
  });
}

export function createPaymentRoutes() {
  const app = new Hono<{ Bindings: VkshopEnv; Variables: GatewayVariables }>();

  // Public payment methods configuration (non-secret fields + live Admin toggles)
  app.get('/payments/methods', async (c) => {
    const [rows, featRow] = await Promise.all([
      c.env.DB_CONTROL.prepare(
        'SELECT provider, is_enabled, mode, public_config_json FROM payment_provider_configs'
      ).all<{ provider: string; is_enabled: number; mode: string; public_config_json: string }>(),
      c.env.DB_CONTROL.prepare(
        "SELECT setting_value_json FROM system_settings WHERE setting_key = 'platform_features'"
      ).first<{ setting_value_json: string }>(),
    ]);
    const feats = featRow
      ? (JSON.parse(featRow.setting_value_json) as {
          enableUpi?: boolean;
          enableCod?: boolean;
          enableRazorpay?: boolean;
          enableCashfree?: boolean;
        })
      : {};

    const methods = (rows.results ?? []).map((r) => {
      let enabled = Boolean(r.is_enabled);
      if (r.provider === 'direct_upi' && feats.enableUpi === false) enabled = false;
      if (r.provider === 'razorpay' && feats.enableRazorpay === false) enabled = false;
      if (r.provider === 'cashfree' && feats.enableCashfree === false) enabled = false;
      return {
        provider: r.provider,
        enabled,
        mode: r.mode,
        config: JSON.parse(r.public_config_json),
      };
    });

    methods.push({
      provider: 'cod',
      enabled: feats.enableCod !== false,
      mode: 'live',
      config: { displayName: 'Cash on Delivery (COD)' },
    });

    return c.json(okEnvelope({ methods }, c.get('requestId')));
  });

  // OPTION A: RAZORPAY
  app.post('/payments/razorpay/order', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Authentication required.', 401, 'UNAUTHORIZED');
    const body = (await c.req.json()) as { orderId: string };
    const payment = await c.env.DB_ORDERS.prepare(
      `SELECT p.*, o.order_number FROM payments p JOIN orders o ON o.id = p.order_id
       WHERE p.order_id = ? AND p.customer_id = ? AND p.provider = 'razorpay'`
    )
      .bind(body.orderId, session.sub)
      .first<{ id: string; order_id: string; order_number: string; amount_paise: number; status: string }>();

    if (!payment) throw new AppError('Razorpay payment record not found for order.', 404, 'PAYMENT_NOT_FOUND');

    const rzp = getRazorpay(c.env);
    const rzpOrder = await rzp.createOrder({
      amountPaise: payment.amount_paise,
      receipt: payment.order_number,
      notes: { vkshopOrderId: payment.order_id },
    });

    await c.env.DB_ORDERS.batch([
      c.env.DB_ORDERS.prepare('UPDATE payments SET provider_order_id = ? WHERE id = ?').bind(
        rzpOrder.id,
        payment.id
      ),
      c.env.DB_ORDERS.prepare(
        'INSERT INTO payment_attempts (id, payment_id, attempt_number, provider_payload_json, status) VALUES (?, ?, 1, ?, ?)'
      ).bind(`patt_${crypto.randomUUID()}`, payment.id, JSON.stringify(rzpOrder), 'CREATED'),
    ]);

    return c.json(
      okEnvelope(
        {
          paymentId: payment.id,
          razorpayOrderId: rzpOrder.id,
          keyId: c.env.RAZORPAY_KEY_ID,
          amountPaise: payment.amount_paise,
          currency: 'INR',
        },
        c.get('requestId')
      )
    );
  });

  app.post('/payments/razorpay/verify', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Authentication required.', 401, 'UNAUTHORIZED');
    const body = (await c.req.json()) as {
      orderId: string;
      razorpayOrderId: string;
      razorpayPaymentId: string;
      razorpaySignature: string;
    };

    const payment = await c.env.DB_ORDERS.prepare(
      `SELECT * FROM payments WHERE order_id = ? AND customer_id = ? AND provider = 'razorpay'`
    )
      .bind(body.orderId, session.sub)
      .first<{ id: string; order_id: string; customer_id: string; provider_order_id: string | null }>();
    if (!payment || payment.provider_order_id !== body.razorpayOrderId) {
      throw new AppError('Razorpay order reference mismatch.', 400, 'ORDER_MISMATCH');
    }

    const rzp = getRazorpay(c.env);
    const valid = await rzp.verifyCheckoutSignature({
      razorpayOrderId: body.razorpayOrderId,
      razorpayPaymentId: body.razorpayPaymentId,
      razorpaySignature: body.razorpaySignature,
    });
    if (!valid) {
      throw new AppError('Invalid Razorpay payment signature.', 400, 'INVALID_SIGNATURE');
    }

    await markPaymentPaidAtomically({
      env: c.env,
      paymentId: payment.id,
      orderId: payment.order_id,
      customerId: payment.customer_id,
      providerPaymentId: body.razorpayPaymentId,
      actorId: 'razorpay_checkout',
      note: 'Razorpay checkout signature verified',
    });

    return c.json(okEnvelope({ verified: true, status: 'PAID' }, c.get('requestId')));
  });

  app.post('/payments/razorpay/webhook', async (c) => {
    const rawBody = await c.req.text();
    const sig = c.req.header('X-Razorpay-Signature') ?? null;
    const eventId = c.req.header('X-Razorpay-Event-Id') ?? `rzp_${crypto.randomUUID()}`;

    const rzp = getRazorpay(c.env);
    const valid = await rzp.verifyWebhookSignature(rawBody, sig);
    if (!valid) {
      throw new AppError('Invalid Razorpay webhook signature.', 401, 'INVALID_WEBHOOK_SIGNATURE');
    }

    const duplicate = await c.env.DB_ORDERS.prepare(
      `SELECT id FROM webhook_events WHERE provider = 'razorpay' AND provider_event_id = ?`
    )
      .bind(eventId)
      .first();
    if (duplicate) {
      return c.json(okEnvelope({ duplicate: true }, c.get('requestId')));
    }

    const payload = JSON.parse(rawBody) as {
      event?: string;
      payload?: { payment?: { entity?: { id?: string; order_id?: string } } };
    };
    await c.env.DB_ORDERS.prepare(
      `INSERT INTO webhook_events (id, provider, provider_event_id, event_type, signature_valid, payload_json)
       VALUES (?, 'razorpay', ?, ?, 1, ?)`
    )
      .bind(`whk_${crypto.randomUUID()}`, eventId, payload.event ?? 'unknown', rawBody)
      .run();

    if (payload.event === 'payment.captured') {
      const rzpOrderId = payload.payload?.payment?.entity?.order_id;
      const rzpPayId = payload.payload?.payment?.entity?.id ?? 'captured';
      if (rzpOrderId) {
        const payRow = await c.env.DB_ORDERS.prepare(
          `SELECT id, order_id, customer_id FROM payments WHERE provider_order_id = ? AND provider = 'razorpay'`
        )
          .bind(rzpOrderId)
          .first<{ id: string; order_id: string; customer_id: string }>();
        if (payRow) {
          await markPaymentPaidAtomically({
            env: c.env,
            paymentId: payRow.id,
            orderId: payRow.order_id,
            customerId: payRow.customer_id,
            providerPaymentId: rzpPayId,
            actorId: 'razorpay_webhook',
            note: 'Razorpay webhook payment.captured confirmed',
          });
        }
      }
    }

    return c.json(okEnvelope({ processed: true }, c.get('requestId')));
  });

  // OPTION B: CASHFREE
  app.post('/payments/cashfree/session', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Authentication required.', 401, 'UNAUTHORIZED');
    const body = (await c.req.json()) as { orderId: string; phone?: string };
    const payment = await c.env.DB_ORDERS.prepare(
      `SELECT p.*, o.order_number, o.customer_email FROM payments p JOIN orders o ON o.id = p.order_id
       WHERE p.order_id = ? AND p.customer_id = ? AND p.provider = 'cashfree'`
    )
      .bind(body.orderId, session.sub)
      .first<{
        id: string;
        order_id: string;
        order_number: string;
        customer_email: string;
        amount_paise: number;
      }>();
    if (!payment) throw new AppError('Cashfree payment record not found.', 404, 'PAYMENT_NOT_FOUND');

    const cf = getCashfree(c.env);
    const baseUrl = c.env.APP_BASE_URL || new URL(c.req.url).origin;
    const cfOrder = await cf.createOrderSession({
      orderId: payment.order_number,
      amountPaise: payment.amount_paise,
      customerId: session.sub,
      customerEmail: payment.customer_email,
      customerPhone: body.phone || '9999999999',
      returnUrl: `${baseUrl}/?order=${encodeURIComponent(payment.order_id)}`,
    });

    await c.env.DB_ORDERS.prepare('UPDATE payments SET provider_order_id = ? WHERE id = ?')
      .bind(cfOrder.cf_order_id, payment.id)
      .run();

    return c.json(
      okEnvelope(
        {
          paymentId: payment.id,
          cfOrderId: cfOrder.cf_order_id,
          paymentSessionId: cfOrder.payment_session_id,
          env: c.env.CASHFREE_ENV === 'production' ? 'production' : 'sandbox',
        },
        c.get('requestId')
      )
    );
  });

  app.post('/payments/cashfree/verify', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Authentication required.', 401, 'UNAUTHORIZED');
    const body = (await c.req.json()) as { orderId: string };
    const payment = await c.env.DB_ORDERS.prepare(
      `SELECT p.*, o.order_number FROM payments p JOIN orders o ON o.id = p.order_id
       WHERE p.order_id = ? AND p.customer_id = ? AND p.provider = 'cashfree'`
    )
      .bind(body.orderId, session.sub)
      .first<{ id: string; order_id: string; customer_id: string; order_number: string }>();
    if (!payment) throw new AppError('Cashfree payment not found.', 404, 'PAYMENT_NOT_FOUND');

    const cf = getCashfree(c.env);
    const status = await cf.fetchOrderStatus(payment.order_number);
    if (status.order_status !== 'PAID') {
      throw new AppError(`Cashfree reports order status: ${status.order_status}`, 409, 'PAYMENT_NOT_PAID');
    }

    await markPaymentPaidAtomically({
      env: c.env,
      paymentId: payment.id,
      orderId: payment.order_id,
      customerId: payment.customer_id,
      providerPaymentId: payment.order_number,
      actorId: 'cashfree_verify',
      note: 'Cashfree server-side status verified PAID',
    });
    return c.json(okEnvelope({ verified: true, status: 'PAID' }, c.get('requestId')));
  });

  app.post('/payments/cashfree/webhook', async (c) => {
    const rawBody = await c.req.text();
    const sig = c.req.header('x-webhook-signature') ?? null;
    const ts = c.req.header('x-webhook-timestamp') ?? null;

    const cf = getCashfree(c.env);
    const valid = await cf.verifyWebhookSignature({ rawBody, timestampHeader: ts, signatureHeader: sig });
    if (!valid) {
      throw new AppError('Invalid Cashfree webhook signature.', 401, 'INVALID_WEBHOOK_SIGNATURE');
    }

    const payload = JSON.parse(rawBody) as {
      type?: string;
      data?: { order?: { order_id?: string }; payment?: { cf_payment_id?: string; payment_status?: string } };
    };
    const eventId = `${payload.type ?? 'cf'}_${payload.data?.order?.order_id ?? ''}_${ts ?? ''}`;
    const duplicate = await c.env.DB_ORDERS.prepare(
      `SELECT id FROM webhook_events WHERE provider = 'cashfree' AND provider_event_id = ?`
    )
      .bind(eventId)
      .first();
    if (duplicate) return c.json(okEnvelope({ duplicate: true }, c.get('requestId')));

    await c.env.DB_ORDERS.prepare(
      `INSERT INTO webhook_events (id, provider, provider_event_id, event_type, signature_valid, payload_json)
       VALUES (?, 'cashfree', ?, ?, 1, ?)`
    )
      .bind(`whk_${crypto.randomUUID()}`, eventId, payload.type ?? 'unknown', rawBody)
      .run();

    if (payload.data?.payment?.payment_status === 'SUCCESS' && payload.data?.order?.order_id) {
      const payRow = await c.env.DB_ORDERS.prepare(
        `SELECT p.id, p.order_id, p.customer_id FROM payments p JOIN orders o ON o.id = p.order_id
         WHERE o.order_number = ? AND p.provider = 'cashfree'`
      )
        .bind(payload.data.order.order_id)
        .first<{ id: string; order_id: string; customer_id: string }>();
      if (payRow) {
        await markPaymentPaidAtomically({
          env: c.env,
          paymentId: payRow.id,
          orderId: payRow.order_id,
          customerId: payRow.customer_id,
          providerPaymentId: String(payload.data.payment.cf_payment_id ?? 'cf_success'),
          actorId: 'cashfree_webhook',
          note: 'Cashfree webhook payment SUCCESS confirmed',
        });
      }
    }

    return c.json(okEnvelope({ processed: true }, c.get('requestId')));
  });

  // OPTION C: DIRECT DYNAMIC UPI QR (Always uses Admin's live UPI ID) + MANUAL VERIFIER QUEUE
  const handleCreateUpiQrSession = async (c: {
    get: (k: 'session' | 'requestId') => unknown;
    env: VkshopEnv;
    req: { json: () => Promise<unknown> };
    json: (data: unknown, status?: number) => Response;
  }) => {
    const session = c.get('session') as GatewayVariables['session'];
    if (!session) throw new AppError('Authentication required.', 401, 'UNAUTHORIZED');
    const body = (await c.req.json()) as { orderId?: string; paymentId?: string };
    if (!body.orderId && !body.paymentId) {
      throw new AppError('orderId or paymentId is required.', 400, 'MISSING_ORDER_REF');
    }

    const payment = body.orderId
      ? await c.env.DB_ORDERS.prepare(
          `SELECT p.*, o.order_number FROM payments p JOIN orders o ON o.id = p.order_id
           WHERE p.order_id = ? AND p.customer_id = ? AND p.provider = 'direct_upi'`
        )
          .bind(body.orderId, session.sub)
          .first<{ id: string; order_id: string; order_number: string; amount_paise: number }>()
      : await c.env.DB_ORDERS.prepare(
          `SELECT p.*, o.order_number FROM payments p JOIN orders o ON o.id = p.order_id
           WHERE p.id = ? AND p.customer_id = ? AND p.provider = 'direct_upi'`
        )
          .bind(body.paymentId!, session.sub)
          .first<{ id: string; order_id: string; order_number: string; amount_paise: number }>();

    if (!payment) throw new AppError('UPI payment record not found.', 404, 'PAYMENT_NOT_FOUND');

    const [cfgRow, featRow] = await Promise.all([
      c.env.DB_CONTROL.prepare(
        `SELECT is_enabled, public_config_json FROM payment_provider_configs WHERE provider = 'direct_upi'`
      ).first<{ is_enabled: number; public_config_json: string }>(),
      c.env.DB_CONTROL.prepare(
        "SELECT setting_value_json FROM system_settings WHERE setting_key = 'platform_features'"
      ).first<{ setting_value_json: string }>(),
    ]);
    const feats = featRow ? (JSON.parse(featRow.setting_value_json) as { enableUpi?: boolean }) : {};
    if (!cfgRow || !cfgRow.is_enabled || feats.enableUpi === false) {
      throw new AppError('Direct UPI payment is currently disabled.', 503, 'UPI_DISABLED');
    }
    const cfg = JSON.parse(cfgRow.public_config_json) as DirectUpiConfig;
    if (payment.amount_paise < cfg.minAmountPaise || payment.amount_paise > cfg.maxAmountPaise) {
      throw new AppError('Order amount is outside configured UPI limits.', 400, 'UPI_AMOUNT_OUT_OF_RANGE');
    }

    const upiUri = buildUpiPaymentUri({
      upiId: cfg.upiId,
      merchantName: cfg.merchantName,
      amountPaise: payment.amount_paise,
      orderReference: payment.order_number,
    });
    const qrSvg = await generateDynamicUpiQrSvg(upiUri);
    const expiresAt = new Date(Date.now() + cfg.expiryMinutes * 60_000).toISOString();

    await c.env.DB_ORDERS.prepare('UPDATE payments SET upi_uri = ?, expires_at = ? WHERE id = ?')
      .bind(upiUri, expiresAt, payment.id)
      .run();

    return c.json(
      okEnvelope(
        {
          paymentId: payment.id,
          orderId: payment.order_id,
          orderNumber: payment.order_number,
          amountPaise: payment.amount_paise,
          amountFormatted: formatINR(payment.amount_paise),
          upiId: cfg.upiId,
          merchantName: cfg.merchantName,
          instructions: cfg.instructions,
          upiUri,
          qrSvg,
          expiresAt,
        },
        String(c.get('requestId'))
      )
    );
  };

  app.post('/payments/upi/qr', handleCreateUpiQrSession);
  app.post('/payments/upi/session', handleCreateUpiQrSession);

  // Customer submits UTR — STRICTLY enters PENDING_VERIFICATION (NEVER auto-approves!)
  app.post('/payments/upi/submit-utr', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Authentication required.', 401, 'UNAUTHORIZED');
    const body = upiSubmitSchema.parse(await c.req.json());

    const payment = await c.env.DB_ORDERS.prepare(
      `SELECT p.*, o.order_number, o.payment_channel FROM payments p JOIN orders o ON o.id = p.order_id
       WHERE p.id = ? AND p.customer_id = ? AND p.provider = 'direct_upi'`
    )
      .bind(body.paymentId, session.sub)
      .first<{ id: string; order_id: string; order_number: string; payment_channel: string; amount_paise: number; status: string }>();
    if (!payment) throw new AppError('Payment record not found.', 404, 'PAYMENT_NOT_FOUND');
    if (payment.status === 'PAID') throw new AppError('Payment is already verified.', 409, 'ALREADY_PAID');

    const normalizedUtr = body.utrNumber.toUpperCase();
    const dupUtr = await c.env.DB_ORDERS.prepare(
      'SELECT id FROM payment_verifications WHERE UPPER(utr_number) = ?'
    )
      .bind(normalizedUtr)
      .first();
    if (dupUtr) {
      throw new AppError(
        'This UTR / transaction reference has already been submitted. Duplicate UTR is blocked.',
        409,
        'DUPLICATE_UTR'
      );
    }

    const existingVerif = await c.env.DB_ORDERS.prepare(
      'SELECT id FROM payment_verifications WHERE payment_id = ?'
    )
      .bind(payment.id)
      .first<{ id: string }>();

    const verifId = existingVerif?.id ?? `ver_${crypto.randomUUID()}`;
    await c.env.DB_ORDERS.batch([
      existingVerif
        ? c.env.DB_ORDERS.prepare(
            `UPDATE payment_verifications
             SET utr_number = ?, customer_note = ?, verification_status = 'PENDING',
                 submitted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             WHERE id = ?`
          ).bind(normalizedUtr, body.customerNote ?? null, verifId)
        : c.env.DB_ORDERS.prepare(
            `INSERT INTO payment_verifications (id, payment_id, order_id, customer_id, utr_number, customer_note, verification_status)
             VALUES (?, ?, ?, ?, ?, ?, 'PENDING')`
          ).bind(verifId, payment.id, payment.order_id, session.sub, normalizedUtr, body.customerNote ?? null),
      c.env.DB_ORDERS.prepare(
        `UPDATE payments SET status = 'PENDING_VERIFICATION', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
      ).bind(payment.id),
      c.env.DB_ORDERS.prepare(
        `UPDATE orders SET payment_status = 'PENDING_VERIFICATION', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
      ).bind(payment.order_id),
    ]);

    const isWalletTopup = payment.payment_channel === 'wallet_topup';
    await Promise.all([
      enqueueLiveWhatsAppActivity(c.env, {
        eventType: isWalletTopup ? 'WALLET_TOPUP_SUBMITTED' : 'PAYMENT_SUBMITTED',
        orderId: payment.order_id,
        orderNumber: payment.order_number,
        customerId: session.sub,
        customerName: session.name,
        messageText: isWalletTopup
          ? `VKSHOP Wallet Top-Up Submitted: UTR ${normalizedUtr} (${formatINR(payment.amount_paise)}) for ${payment.order_number} is awaiting Verifier approval.`
          : `VKSHOP Payment Submitted: Reference/UTR ${normalizedUtr} (${formatINR(payment.amount_paise)}) for order ${payment.order_number} is now awaiting verification.`,
        metadata: { utrNumber: normalizedUtr, amountPaise: payment.amount_paise, isWalletTopup },
      }),
      publishRealtimeEvent(c.env, 'verifier', 'NEW_PENDING_VERIFICATION', {
        verificationId: verifId,
        orderId: payment.order_id,
        orderNumber: payment.order_number,
        amountPaise: payment.amount_paise,
        utrNumber: normalizedUtr,
        customerName: session.name,
      }),
    ]);

    return c.json(
      okEnvelope(
        {
          verificationId: verifId,
          status: 'PENDING_VERIFICATION',
          message: 'UTR submitted. Awaiting manual verification against merchant bank/UPI statement.',
        },
        c.get('requestId')
      ),
      201
    );
  });

  // PAYMENT VERIFIER DASHBOARD ROUTES
  // - Admin Payment Verifier / Super Admin: sees ALL orders immediately for Stage-1 payment verification
  // - Seller's Payment Verifier (role === 'verifier'): sees Stage-2 orders ONLY AFTER Admin Verifier confirmed
  app.get('/verifier/payments', async (c) => {
    const session = c.get('session');
    if (!session || !hasPermission(session.role, 'payments:verify')) {
      throw new AppError('Payment Verifier privileges required.', 403, 'FORBIDDEN');
    }
    const statusFilter = c.req.query('status') ?? '';
    const q = (c.req.query('q') ?? '').trim().toLowerCase();

    if (session.role === 'verifier' && session.storeId) {
      const conditions: string[] = ["o.admin_verified_status = 'APPROVED'", '(o.seller_id = ? OR EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND oi.seller_id = ?))'];
      const binds: unknown[] = [session.storeId, session.storeId];
      if (statusFilter && statusFilter !== 'ALL') {
        conditions.push('o.seller_acceptance_status = ?');
        binds.push(statusFilter);
      }
      if (q) {
        conditions.push('(LOWER(o.order_number) LIKE ? OR LOWER(o.customer_name) LIKE ? OR LOWER(IFNULL(pv.utr_number, \'\')) LIKE ?)');
        const pat = `%${q}%`;
        binds.push(pat, pat, pat);
      }
      const rows = await c.env.DB_ORDERS.prepare(
        `SELECT o.id AS order_id, o.order_number, o.customer_name, o.customer_email, o.seller_id,
                o.shipping_address_json, o.payment_channel, o.payment_status, o.order_status, o.delivery_stage,
                o.total_paise, o.subtotal_paise, o.tracking_number, o.created_at AS submitted_at,
                o.admin_verified_status, o.admin_verified_at, o.seller_acceptance_status,
                o.seller_decision_reason, o.seller_decision_at,
                COALESCE(pv.id, o.id) AS id,
                COALESCE(pv.payment_id, '') AS payment_id,
                COALESCE(pv.utr_number, UPPER(o.payment_channel) || '-' || o.order_number) AS utr_number,
                o.total_paise AS amount_paise,
                o.payment_channel AS provider,
                o.seller_acceptance_status AS verification_status
         FROM orders o
         LEFT JOIN payment_verifications pv ON pv.order_id = o.id
         WHERE ${conditions.join(' AND ')}
         ORDER BY CASE o.seller_acceptance_status WHEN 'PENDING' THEN 0 ELSE 1 END, o.created_at DESC
         LIMIT 100`
      )
        .bind(...binds)
        .all<Record<string, unknown>>();

      const itemsList = rows.results ?? [];
      for (const row of itemsList) {
        const oi = await c.env.DB_ORDERS.prepare(
          'SELECT id, product_id, sku, title_snapshot, unit_price_paise, quantity, line_total_paise, seller_id FROM order_items WHERE order_id = ?'
        )
          .bind(String(row.order_id))
          .all();
        row.items = oi.results ?? [];
      }

      const summary = await c.env.DB_ORDERS.prepare(
        `SELECT
           SUM(CASE WHEN o.seller_acceptance_status = 'PENDING' THEN 1 ELSE 0 END) AS pending_count,
           SUM(CASE WHEN o.seller_acceptance_status = 'ACCEPTED' THEN 1 ELSE 0 END) AS approved_count,
           SUM(CASE WHEN o.seller_acceptance_status = 'DECLINED' THEN 1 ELSE 0 END) AS rejected_count,
           0 AS disputed_count,
           COALESCE(SUM(CASE WHEN o.seller_acceptance_status = 'ACCEPTED' THEN o.total_paise ELSE 0 END), 0) AS total_verified_paise
         FROM orders o
         WHERE o.admin_verified_status = 'APPROVED'
           AND (o.seller_id = ? OR EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND oi.seller_id = ?))`
      )
        .bind(session.storeId, session.storeId)
        .first();

      return c.json(
        okEnvelope(
          { mode: 'seller_verifier', storeId: session.storeId, items: itemsList, summary },
          c.get('requestId')
        )
      );
    }

    const conditions: string[] = [];
    const binds: unknown[] = [];
    if (statusFilter && statusFilter !== 'ALL') {
      conditions.push('pv.verification_status = ?');
      binds.push(statusFilter);
    }
    if (q) {
      conditions.push('(LOWER(pv.utr_number) LIKE ? OR LOWER(o.order_number) LIKE ? OR LOWER(o.customer_name) LIKE ?)');
      const pat = `%${q}%`;
      binds.push(pat, pat, pat);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = await c.env.DB_ORDERS.prepare(
      `SELECT pv.*, o.order_number, o.customer_name, o.customer_email, o.seller_id,
              o.shipping_address_json, o.payment_channel, o.payment_status, o.order_status, o.delivery_stage,
              o.admin_verified_status, o.seller_acceptance_status, o.total_paise,
              p.amount_paise, p.provider
       FROM payment_verifications pv
       JOIN orders o ON o.id = pv.order_id
       JOIN payments p ON p.id = pv.payment_id
       ${where}
       ORDER BY CASE pv.verification_status WHEN 'PENDING' THEN 0 WHEN 'ESCALATED' THEN 1 ELSE 2 END, pv.submitted_at DESC
       LIMIT 100`
    )
      .bind(...binds)
      .all<Record<string, unknown>>();

    const itemsList = rows.results ?? [];
    const storeRes = await c.env.DB_CONTROL.prepare('SELECT id, store_name FROM store_profiles').all<{
      id: string;
      store_name: string;
    }>();
    const storeNameMap = new Map((storeRes.results ?? []).map((s) => [s.id, s.store_name]));

    for (const row of itemsList) {
      row.seller_name =
        row.payment_channel === 'wallet_topup'
          ? '💰 WALLET TOP-UP (Admin QR)'
          : storeNameMap.get(String(row.seller_id || 'store-vkshop-official')) || 'VKSHOP Official Store';
      const oi = await c.env.DB_ORDERS.prepare(
        'SELECT id, product_id, sku, title_snapshot, unit_price_paise, quantity, line_total_paise, seller_id FROM order_items WHERE order_id = ?'
      )
        .bind(String(row.order_id))
        .all();
      row.items = oi.results ?? [];
    }

    const summary = await c.env.DB_ORDERS.prepare(
      `SELECT
         SUM(CASE WHEN pv.verification_status = 'PENDING' THEN 1 ELSE 0 END) AS pending_count,
         SUM(CASE WHEN pv.verification_status = 'APPROVED' THEN 1 ELSE 0 END) AS approved_count,
         SUM(CASE WHEN pv.verification_status = 'REJECTED' THEN 1 ELSE 0 END) AS rejected_count,
         SUM(CASE WHEN pv.verification_status = 'DISPUTED' THEN 1 ELSE 0 END) AS disputed_count,
         COALESCE(SUM(CASE WHEN pv.verification_status = 'APPROVED' THEN o.total_paise ELSE 0 END), 0) AS total_verified_paise
       FROM payment_verifications pv
       JOIN orders o ON o.id = pv.order_id
       JOIN payments p ON p.id = pv.payment_id`
    ).first();

    return c.json(
      okEnvelope(
        { mode: 'admin_verifier', items: itemsList, summary },
        c.get('requestId')
      )
    );
  });

  app.post('/verifier/payments/:id/decision', async (c) => {
    const session = c.get('session');
    if (!session || !hasPermission(session.role, 'payments:verify')) {
      throw new AppError('Payment Verifier privileges required.', 403, 'FORBIDDEN');
    }
    if (session.role === 'verifier') {
      throw new AppError(
        'Store verifiers accept/decline orders in Stage 2 after Admin Payment Verifier confirmation.',
        403,
        'FORBIDDEN'
      );
    }
    const verifId = c.req.param('id');
    const body = verifierDecisionSchema.parse(await c.req.json());

    if ((body.decision === 'REJECT' || body.decision === 'DISPUTE') && !body.reason?.trim()) {
      throw new AppError('A mandatory reason is required when rejecting or disputing a payment.', 400, 'REASON_REQUIRED');
    }

    const verif = await c.env.DB_ORDERS.prepare('SELECT * FROM payment_verifications WHERE id = ?')
      .bind(verifId)
      .first<{
        id: string;
        payment_id: string;
        order_id: string;
        customer_id: string;
        utr_number: string;
        verification_status: string;
        verifier_id: string | null;
      }>();

    if (!verif) throw new AppError('Verification record not found.', 404, 'VERIFICATION_NOT_FOUND');
    if (verif.customer_id === session.sub) {
      throw new AppError('Self-approval is strictly prohibited.', 403, 'SELF_APPROVAL_PROHIBITED');
    }
    if (!['PENDING', 'ESCALATED'].includes(verif.verification_status)) {
      throw new AppError(
        `Payment already finalized with status "${verif.verification_status}". Double approval is blocked.`,
        409,
        'ALREADY_FINALIZED'
      );
    }

    const nextStatus =
      body.decision === 'APPROVE'
        ? 'APPROVED'
        : body.decision === 'REJECT'
          ? 'REJECTED'
          : body.decision === 'DISPUTE'
            ? 'DISPUTED'
            : 'ESCALATED';

    // Atomic conditional update to prevent concurrent double-decision race condition
    const upd = await c.env.DB_ORDERS.prepare(
      `UPDATE payment_verifications
       SET verification_status = ?, verifier_id = ?, verifier_name = ?, decision_reason = ?, internal_note = ?,
           verified_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ? AND verification_status IN ('PENDING', 'ESCALATED')`
    )
      .bind(nextStatus, session.sub, session.name, body.reason ?? null, body.internalNote ?? null, verif.id)
      .run();

    if ((upd.meta.changes ?? 0) === 0) {
      throw new AppError('Concurrent verification state conflict.', 409, 'RACE_CONFLICT');
    }

    const ordInfo = await c.env.DB_ORDERS.prepare(
      'SELECT id, order_number, customer_name, payment_channel, seller_id, total_paise FROM orders WHERE id = ?'
    )
      .bind(verif.order_id)
      .first<{ id: string; order_number: string; customer_name: string; payment_channel: string; seller_id: string | null; total_paise: number }>();

    if (nextStatus === 'APPROVED') {
      if (ordInfo?.payment_channel === 'wallet_topup') {
        await c.env.DB_ORDERS.batch([
          c.env.DB_ORDERS.prepare(
            `UPDATE payments SET status = 'PAID', provider_payment_id = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
          ).bind(verif.utr_number, verif.payment_id),
          c.env.DB_ORDERS.prepare(
            `UPDATE orders
             SET payment_status = 'PAID', order_status = 'DELIVERED', delivery_stage = 'Credited to Wallet',
                 admin_verified_status = 'APPROVED', admin_verified_by = ?,
                 admin_verified_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                 updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             WHERE id = ?`
          ).bind(session.sub, verif.order_id),
          c.env.DB_ORDERS.prepare(
            `INSERT INTO order_status_history (id, order_id, from_status, to_status, changed_by, note)
             VALUES (?, ?, 'PAYMENT_PENDING', 'DELIVERED', ?, ?)`
          ).bind(`osh_${crypto.randomUUID()}`, verif.order_id, session.sub, `Wallet Top-Up approved by ${session.name} (UTR: ${verif.utr_number})`),
        ]);
        await c.env.DB_CUSTOMERS.prepare(
          `INSERT INTO wallet_transactions (id, customer_id, amount_paise, tx_type, description, order_id)
           VALUES (?, ?, ?, 'credit', ?, ?)`
        )
          .bind(
            `wtx_${crypto.randomUUID()}`,
            verif.customer_id,
            ordInfo.total_paise,
            `Wallet Top-Up Credited (Ref: ${verif.utr_number})`,
            verif.order_id
          )
          .run();
        await Promise.all([
          enqueueLiveWhatsAppActivity(c.env, {
            eventType: 'WALLET_TOPUP_APPROVED',
            orderId: verif.order_id,
            orderNumber: ordInfo.order_number,
            customerId: verif.customer_id,
            customerName: ordInfo.customer_name || 'Customer',
            messageText: `VKSHOP Wallet Credited! Your top-up ${ordInfo.order_number} of ${formatINR(ordInfo.total_paise)} (UTR: ${verif.utr_number}) is verified and added to your VKSHOP Wallet.`,
            metadata: { utrNumber: verif.utr_number, amountPaise: ordInfo.total_paise },
          }),
          publishRealtimeEvent(c.env, `customer:${verif.customer_id}`, 'WALLET_UPDATED', {
            orderId: verif.order_id,
            amountPaise: ordInfo.total_paise,
          }),
        ]);
      } else if (ordInfo?.payment_channel === 'cod') {
        // COD order verified by Admin Verifier -> moved live to Seller / Seller Verifier for Accept/Decline
        await c.env.DB_ORDERS.batch([
          c.env.DB_ORDERS.prepare(
            `UPDATE orders
             SET order_status = 'CONFIRMED',
                 delivery_stage = 'Confirmed',
                 admin_verified_status = 'APPROVED',
                 admin_verified_by = ?,
                 admin_verified_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                 seller_acceptance_status = 'PENDING',
                 updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             WHERE id = ?`
          ).bind(session.sub, verif.order_id),
          c.env.DB_ORDERS.prepare(
            `INSERT INTO order_status_history (id, order_id, from_status, to_status, changed_by, note)
             VALUES (?, ?, 'PAYMENT_PENDING', 'CONFIRMED', ?, ?)`
          ).bind(
            `osh_${crypto.randomUUID()}`,
            verif.order_id,
            session.sub,
            `Admin verifier ${session.name} confirmed COD order & forwarded to seller`
          ),
        ]);
        await commitInventoryReservation({ db: c.env.DB_INVENTORY, orderId: verif.order_id });
      } else {
        await markPaymentPaidAtomically({
          env: c.env,
          paymentId: verif.payment_id,
          orderId: verif.order_id,
          customerId: verif.customer_id,
          providerPaymentId: verif.utr_number,
          actorId: session.sub,
          note: `Manual payment verified by ${session.name} (Ref: ${verif.utr_number})`,
        });
      }

      // Notify Seller & Customer + Live WhatsApp activity
      const sellerIdsRes = await c.env.DB_ORDERS.prepare(
        'SELECT DISTINCT COALESCE(seller_id, ?) AS sid FROM order_items WHERE order_id = ?'
      )
        .bind(ordInfo?.seller_id || 'store-vkshop-official', verif.order_id)
        .all<{ sid: string }>();
      const targets = new Set((sellerIdsRes.results ?? []).map((r) => r.sid));
      if (ordInfo?.seller_id) targets.add(ordInfo.seller_id);
      const notifyPromises: Array<Promise<void>> = [
        enqueueLiveWhatsAppActivity(c.env, {
          eventType: 'PAYMENT_APPROVED',
          orderId: verif.order_id,
          orderNumber: ordInfo?.order_number || verif.order_id,
          customerId: verif.customer_id,
          customerName: ordInfo?.customer_name || 'Customer',
          sellerId: ordInfo?.seller_id ?? null,
          messageText: `Great news ${ordInfo?.customer_name || ''}! Payment for order ${ordInfo?.order_number || verif.order_id} (${formatINR(ordInfo?.total_paise || 0)}) is APPROVED by ${session.name} and confirmed with seller.`,
          metadata: { utrNumber: verif.utr_number, verifier: session.name },
        }).then(() => {}),
        publishRealtimeEvent(c.env, `customer:${verif.customer_id}`, 'ORDER_STATUS_UPDATED', {
          orderId: verif.order_id,
          status: 'CONFIRMED',
          paymentStatus: ordInfo?.payment_channel === 'cod' ? 'PENDING' : 'PAID',
        }),
      ];
      for (const sid of targets) {
        notifyPromises.push(
          publishRealtimeEvent(c.env, `seller:${sid}`, 'ORDER_MOVED_TO_SELLER', {
            orderId: verif.order_id,
            orderNumber: ordInfo?.order_number,
            totalPaise: ordInfo?.total_paise,
          }),
          publishRealtimeEvent(c.env, `verifier:${sid}`, 'ORDER_MOVED_TO_SELLER', {
            orderId: verif.order_id,
            orderNumber: ordInfo?.order_number,
            totalPaise: ordInfo?.total_paise,
          })
        );
      }
      await Promise.all(notifyPromises);
    } else if (nextStatus === 'REJECTED' || nextStatus === 'DISPUTED') {
      const rejectReason = body.reason!.trim();
      await c.env.DB_ORDERS.batch([
        c.env.DB_ORDERS.prepare('UPDATE payments SET status = ? WHERE id = ?').bind(nextStatus, verif.payment_id),
        c.env.DB_ORDERS.prepare(
          `UPDATE orders
           SET payment_status = ?,
               admin_verified_status = ?,
               admin_verified_by = ?,
               admin_verified_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
               seller_acceptance_status = 'DECLINED',
               seller_decision_reason = ?,
               order_status = CASE WHEN ? = 'REJECTED' THEN 'CANCELLED' ELSE order_status END,
               delivery_stage = CASE WHEN ? = 'REJECTED' THEN 'Payment Rejected' ELSE delivery_stage END,
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           WHERE id = ?`
        ).bind(nextStatus, nextStatus, session.sub, rejectReason, nextStatus, nextStatus, verif.order_id),
        c.env.DB_ORDERS.prepare(
          `INSERT INTO order_status_history (id, order_id, from_status, to_status, changed_by, note)
           VALUES (?, ?, 'PAYMENT_PENDING', ?, ?, ?)`
        ).bind(
          `osh_${crypto.randomUUID()}`,
          verif.order_id,
          nextStatus === 'REJECTED' ? 'PAYMENT_REJECTED' : 'PAYMENT_DISPUTED',
          session.sub,
          `Payment ${nextStatus.toLowerCase()} by ${session.name}: ${rejectReason}`
        ),
      ]);
      if (nextStatus === 'REJECTED' && ordInfo?.payment_channel !== 'wallet_topup') {
        await releaseInventoryReservation({ db: c.env.DB_INVENTORY, orderId: verif.order_id });
        await reverseSellerCreditForOrder(c.env, verif.order_id);
      }
      const isWalletTopup = ordInfo?.payment_channel === 'wallet_topup';
      await Promise.all([
        enqueueLiveWhatsAppActivity(c.env, {
          eventType: isWalletTopup ? 'WALLET_TOPUP_REJECTED' : 'PAYMENT_REJECTED',
          orderId: verif.order_id,
          orderNumber: ordInfo?.order_number || verif.order_id,
          customerId: verif.customer_id,
          customerName: ordInfo?.customer_name || 'Customer',
          sellerId: isWalletTopup ? null : (ordInfo?.seller_id ?? null),
          messageText: isWalletTopup
            ? `VKSHOP Wallet Top-Up ${nextStatus}: Request ${ordInfo?.order_number || verif.order_id} was rejected. Reason: ${rejectReason}`
            : `VKSHOP Payment ${nextStatus}: Order ${ordInfo?.order_number || verif.order_id} was ${nextStatus.toLowerCase()}. Reason: ${rejectReason}`,
          metadata: { reason: rejectReason, status: nextStatus, isWalletTopup },
          notifyAdminBell: {
            title: isWalletTopup ? `Wallet Top-Up ${nextStatus}` : `Payment ${nextStatus}`,
            message: `${ordInfo?.order_number || verif.order_id} ${nextStatus}: ${rejectReason}`,
            notifType: 'payment_rejected',
          },
        }),
        publishRealtimeEvent(c.env, `customer:${verif.customer_id}`, 'PAYMENT_REJECTED', {
          orderId: verif.order_id,
          status: nextStatus,
          reason: rejectReason,
          isWalletTopup,
        }),
      ]);
    }

    // Immutable audit record in Control DB
    await c.env.DB_CONTROL.prepare(
      `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json)
       VALUES (?, ?, ?, ?, 'payment_verification', ?, ?)`
    )
      .bind(
        `aud_${crypto.randomUUID()}`,
        session.sub,
        session.role,
        `PAYMENT_${nextStatus}`,
        verif.id,
        JSON.stringify({ orderId: verif.order_id, utr: verif.utr_number, reason: body.reason ?? null })
      )
      .run();

    await publishRealtimeEvent(c.env, 'verifier', 'VERIFICATION_UPDATED', {
      verificationId: verif.id,
      status: nextStatus,
      verifierName: session.name,
    });

    return c.json(okEnvelope({ verificationId: verif.id, status: nextStatus }, c.get('requestId')));
  });

  // Super Admin / Admin: Fetch live payment configs & checkout option toggles
  app.get('/admin/payment-configs', async (c) => {
    const session = c.get('session');
    if (!session || !['super_admin', 'admin', 'sub_admin'].includes(session.role)) {
      throw new AppError('Admin privileges required.', 403, 'FORBIDDEN');
    }
    const [rows, featRow] = await Promise.all([
      c.env.DB_CONTROL.prepare(
        'SELECT provider, is_enabled, mode, public_config_json, updated_at FROM payment_provider_configs'
      ).all<{ provider: string; is_enabled: number; mode: string; public_config_json: string; updated_at: string }>(),
      c.env.DB_CONTROL.prepare(
        "SELECT setting_value_json FROM system_settings WHERE setting_key = 'platform_features'"
      ).first<{ setting_value_json: string }>(),
    ]);
    const feats = featRow ? (JSON.parse(featRow.setting_value_json) as Record<string, unknown>) : {};
    const providers: Record<string, { enabled: boolean; mode: string; config: Record<string, unknown> }> = {};
    for (const r of rows.results ?? []) {
      providers[r.provider] = {
        enabled: Boolean(r.is_enabled),
        mode: r.mode,
        config: JSON.parse(r.public_config_json) as Record<string, unknown>,
      };
    }
    return c.json(
      okEnvelope(
        {
          providers,
          checkoutOptions: {
            enableUpi: feats.enableUpi !== false && providers.direct_upi?.enabled !== false,
            enableCod: feats.enableCod !== false,
            enableRazorpay: feats.enableRazorpay !== false && providers.razorpay?.enabled !== false,
            enableCashfree: feats.enableCashfree !== false && providers.cashfree?.enabled !== false,
          },
          platformFeatures: feats,
        },
        c.get('requestId')
      )
    );
  });

  // Toggle checkout options ON and OFF at any time (1. UPI UTR QR payment, 2. COD, plus gateways)
  app.put('/admin/checkout-options', async (c) => {
    const session = c.get('session');
    if (!session || !['super_admin', 'admin'].includes(session.role)) {
      throw new AppError('Admin privileges required to toggle checkout options.', 403, 'FORBIDDEN');
    }
    const body = (await c.req.json()) as {
      enableUpi?: boolean;
      enableCod?: boolean;
      enableRazorpay?: boolean;
      enableCashfree?: boolean;
    };
    const featRow = await c.env.DB_CONTROL.prepare(
      "SELECT setting_value_json FROM system_settings WHERE setting_key = 'platform_features'"
    ).first<{ setting_value_json: string }>();
    const current = featRow ? (JSON.parse(featRow.setting_value_json) as Record<string, unknown>) : {};
    const nextFeatures = {
      ...current,
      ...(typeof body.enableUpi === 'boolean' ? { enableUpi: body.enableUpi } : {}),
      ...(typeof body.enableCod === 'boolean' ? { enableCod: body.enableCod } : {}),
      ...(typeof body.enableRazorpay === 'boolean' ? { enableRazorpay: body.enableRazorpay } : {}),
      ...(typeof body.enableCashfree === 'boolean' ? { enableCashfree: body.enableCashfree } : {}),
    };

    const stmts: D1PreparedStatement[] = [
      c.env.DB_CONTROL.prepare(
        `INSERT INTO system_settings (setting_key, setting_value_json, updated_by)
         VALUES ('platform_features', ?, ?)
         ON CONFLICT(setting_key) DO UPDATE SET setting_value_json = excluded.setting_value_json, updated_by = excluded.updated_by, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
      ).bind(JSON.stringify(nextFeatures), session.sub),
    ];
    if (typeof body.enableUpi === 'boolean') {
      stmts.push(
        c.env.DB_CONTROL.prepare(
          `UPDATE payment_provider_configs SET is_enabled = ?, updated_by = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE provider = 'direct_upi'`
        ).bind(body.enableUpi ? 1 : 0, session.sub)
      );
    }
    if (typeof body.enableRazorpay === 'boolean') {
      stmts.push(
        c.env.DB_CONTROL.prepare(
          `UPDATE payment_provider_configs SET is_enabled = ?, updated_by = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE provider = 'razorpay'`
        ).bind(body.enableRazorpay ? 1 : 0, session.sub)
      );
    }
    if (typeof body.enableCashfree === 'boolean') {
      stmts.push(
        c.env.DB_CONTROL.prepare(
          `UPDATE payment_provider_configs SET is_enabled = ?, updated_by = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE provider = 'cashfree'`
        ).bind(body.enableCashfree ? 1 : 0, session.sub)
      );
    }
    stmts.push(
      c.env.DB_CONTROL.prepare(
        `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json)
         VALUES (?, ?, ?, 'CHECKOUT_OPTIONS_UPDATED', 'system_settings', 'platform_features', ?)`
      ).bind(`aud_${crypto.randomUUID()}`, session.sub, session.role, JSON.stringify(body))
    );
    await c.env.DB_CONTROL.batch(stmts);
    await Promise.all([
      scheduleCatalogSync(c.env),
      publishRealtimeEvent(c.env, 'public', 'PLATFORM_FEATURES_UPDATED', nextFeatures),
    ]);

    return c.json(
      okEnvelope(
        {
          updated: true,
          checkoutOptions: {
            enableUpi: nextFeatures.enableUpi !== false,
            enableCod: nextFeatures.enableCod !== false,
            enableRazorpay: nextFeatures.enableRazorpay !== false,
            enableCashfree: nextFeatures.enableCashfree !== false,
          },
        },
        c.get('requestId')
      )
    );
  });

  // Super Admin / Admin Payment Provider Configuration (Payment Verifier strictly blocked!)
  app.put('/admin/payment-configs/upi', async (c) => {
    const session = c.get('session');
    if (
      !session ||
      !(['super_admin', 'admin'].includes(session.role) || (session.role === 'sub_admin' && hasPermission(session.role, 'manage_payments', session.permissions)))
    ) {
      throw new AppError('Admin permission required to modify merchant UPI settings.', 403, 'FORBIDDEN');
    }
    const cfg = upiConfigUpdateSchema.parse(await c.req.json());
    await c.env.DB_CONTROL.batch([
      c.env.DB_CONTROL.prepare(
        `INSERT INTO payment_provider_configs (id, provider, is_enabled, mode, public_config_json, updated_by)
         VALUES ('pp_direct_upi', 'direct_upi', 1, 'live', ?, ?)
         ON CONFLICT(provider) DO UPDATE SET
           public_config_json = excluded.public_config_json,
           is_enabled = 1,
           mode = 'live',
           updated_by = excluded.updated_by,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
      ).bind(JSON.stringify(cfg), session.sub),
      c.env.DB_CONTROL.prepare(
        `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json)
         VALUES (?, ?, ?, 'UPI_CONFIG_UPDATED', 'payment_provider', 'direct_upi', ?)`
      ).bind(`aud_${crypto.randomUUID()}`, session.sub, session.role, JSON.stringify({ upiId: cfg.upiId })),
    ]);

    await Promise.all([
      syncCatalogToR2Snapshot(c.env),
      publishRealtimeEvent(c.env, 'public', 'PLATFORM_FEATURES_UPDATED', { upiUpdated: true, upiId: cfg.upiId }),
    ]);

    return c.json(okEnvelope({ updated: true, config: cfg }, c.get('requestId')));
  });

  // Admin Refunds
  app.post('/admin/payments/:id/refund', async (c) => {
    const session = c.get('session');
    if (!session || (session.role !== 'super_admin' && session.role !== 'admin')) {
      throw new AppError('Admin permission required for refunds.', 403, 'FORBIDDEN');
    }
    const paymentId = c.req.param('id');
    const body = (await c.req.json()) as { amountPaise?: number; reason: string };
    const payment = await c.env.DB_ORDERS.prepare(
      `SELECT p.*, o.order_number FROM payments p JOIN orders o ON o.id = p.order_id WHERE p.id = ?`
    )
      .bind(paymentId)
      .first<{
        id: string;
        order_id: string;
        order_number: string;
        provider: 'razorpay' | 'cashfree' | 'direct_upi';
        provider_payment_id: string | null;
        amount_paise: number;
        status: string;
      }>();

    if (!payment || payment.status !== 'PAID') {
      throw new AppError('Only PAID payments can be refunded.', 409, 'INVALID_REFUND_STATE');
    }

    const amountPaise = body.amountPaise ?? payment.amount_paise;
    const refundId = `ref_${crypto.randomUUID()}`;
    let providerRefundId: string | null = null;

    if (payment.provider === 'razorpay' && payment.provider_payment_id) {
      const rzp = getRazorpay(c.env);
      const res = await rzp.initiateRefund({
        razorpayPaymentId: payment.provider_payment_id,
        amountPaise,
        reason: body.reason,
      });
      providerRefundId = res.id;
    } else if (payment.provider === 'cashfree') {
      const cf = getCashfree(c.env);
      const res = await cf.initiateRefund({
        orderId: payment.order_number,
        refundId,
        amountPaise,
        reason: body.reason,
      });
      providerRefundId = res.cf_refund_id;
    }

    await c.env.DB_ORDERS.batch([
      c.env.DB_ORDERS.prepare(
        `INSERT INTO refunds (id, payment_id, order_id, amount_paise, provider_refund_id, reason, status, initiated_by)
         VALUES (?, ?, ?, ?, ?, ?, 'PROCESSED', ?)`
      ).bind(refundId, payment.id, payment.order_id, amountPaise, providerRefundId, body.reason, session.sub),
      c.env.DB_ORDERS.prepare(`UPDATE payments SET status = 'REFUNDED' WHERE id = ?`).bind(payment.id),
      c.env.DB_ORDERS.prepare(
        `UPDATE orders SET payment_status = 'REFUNDED', order_status = 'REFUNDED' WHERE id = ?`
      ).bind(payment.order_id),
    ]);

    return c.json(okEnvelope({ refundId, providerRefundId, status: 'PROCESSED' }, c.get('requestId')), 201);
  });

  return app;
}
