import { hasPermission } from '@vkshop/auth';
import { enqueueOutboxEvent } from '@vkshop/database';
import {
  CashfreeGateway,
  RazorpayGateway,
  buildUpiPaymentUri,
  generateDynamicUpiQrSvg,
  type DirectUpiConfig,
} from '@vkshop/payments';
import { AppError, okEnvelope } from '@vkshop/shared';
import { upiConfigUpdateSchema, upiSubmitSchema, verifierDecisionSchema } from '@vkshop/validation';
import { Hono } from 'hono';
import type { GatewayVariables, VkshopEnv } from '../../gateway/src/env.ts';
import {
  commitInventoryReservation,
  releaseInventoryReservation,
} from '../../inventory-service/src/index.ts';
import { publishRealtimeEvent } from '../../notification-service/src/index.ts';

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
       SET payment_status = 'PAID', order_status = 'CONFIRMED', delivery_stage = 'Confirmed', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ?`
    ).bind(params.orderId),
    params.env.DB_ORDERS.prepare(
      `INSERT INTO order_status_history (id, order_id, from_status, to_status, changed_by, note)
       VALUES (?, ?, 'PAYMENT_PENDING', 'CONFIRMED', ?, ?)`
    ).bind(`osh_${crypto.randomUUID()}`, params.orderId, params.actorId, params.note),
  ]);

  // Credit seller store balance/sales & award customer reward points (1 pt per Rs.100)
  const ordRow = await params.env.DB_ORDERS.prepare('SELECT subtotal_paise FROM orders WHERE id = ?')
    .bind(params.orderId)
    .first<{ subtotal_paise: number }>();
  const oiRows = await params.env.DB_ORDERS.prepare(
    'SELECT seller_id, line_total_paise FROM order_items WHERE order_id = ?'
  )
    .bind(params.orderId)
    .all<{ seller_id: string | null; line_total_paise: number }>();
  for (const oi of oiRows.results ?? []) {
    const sid = oi.seller_id || 'store-vkshop-official';
    await params.env.DB_CONTROL.prepare(
      'UPDATE store_profiles SET balance_paise = balance_paise + ?, total_sales_paise = total_sales_paise + ? WHERE id = ?'
    )
      .bind(oi.line_total_paise, oi.line_total_paise, sid)
      .run();
  }
  const earnedPts = Math.floor((ordRow?.subtotal_paise ?? 0) / 10000);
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

  // Public payment methods configuration (non-secret fields only)
  app.get('/payments/methods', async (c) => {
    const rows = await c.env.DB_CONTROL.prepare(
      'SELECT provider, is_enabled, mode, public_config_json FROM payment_provider_configs'
    ).all<{ provider: string; is_enabled: number; mode: string; public_config_json: string }>();

    const methods = (rows.results ?? []).map((r) => ({
      provider: r.provider,
      enabled: Boolean(r.is_enabled),
      mode: r.mode,
      config: JSON.parse(r.public_config_json),
    }));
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

  // OPTION C: DIRECT DYNAMIC UPI QR + MANUAL VERIFIER QUEUE
  app.post('/payments/upi/qr', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Authentication required.', 401, 'UNAUTHORIZED');
    const body = (await c.req.json()) as { orderId: string };

    const payment = await c.env.DB_ORDERS.prepare(
      `SELECT p.*, o.order_number FROM payments p JOIN orders o ON o.id = p.order_id
       WHERE p.order_id = ? AND p.customer_id = ? AND p.provider = 'direct_upi'`
    )
      .bind(body.orderId, session.sub)
      .first<{ id: string; order_id: string; order_number: string; amount_paise: number }>();
    if (!payment) throw new AppError('UPI payment record not found.', 404, 'PAYMENT_NOT_FOUND');

    const cfgRow = await c.env.DB_CONTROL.prepare(
      `SELECT is_enabled, public_config_json FROM payment_provider_configs WHERE provider = 'direct_upi'`
    ).first<{ is_enabled: number; public_config_json: string }>();
    if (!cfgRow || !cfgRow.is_enabled) {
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
          upiId: cfg.upiId,
          merchantName: cfg.merchantName,
          instructions: cfg.instructions,
          upiUri,
          qrSvg,
          expiresAt,
        },
        c.get('requestId')
      )
    );
  });

  // Customer submits UTR — STRICTLY enters PENDING_VERIFICATION (NEVER auto-approves!)
  app.post('/payments/upi/submit-utr', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Authentication required.', 401, 'UNAUTHORIZED');
    const body = upiSubmitSchema.parse(await c.req.json());

    const payment = await c.env.DB_ORDERS.prepare(
      `SELECT p.*, o.order_number FROM payments p JOIN orders o ON o.id = p.order_id
       WHERE p.id = ? AND p.customer_id = ? AND p.provider = 'direct_upi'`
    )
      .bind(body.paymentId, session.sub)
      .first<{ id: string; order_id: string; order_number: string; amount_paise: number; status: string }>();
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

    const verifId = `ver_${crypto.randomUUID()}`;
    await c.env.DB_ORDERS.batch([
      c.env.DB_ORDERS.prepare(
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

    await publishRealtimeEvent(c.env, 'verifier', 'NEW_PENDING_VERIFICATION', {
      verificationId: verifId,
      orderId: payment.order_id,
      orderNumber: payment.order_number,
      amountPaise: payment.amount_paise,
      utrNumber: normalizedUtr,
      customerName: session.name,
    });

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

  // PAYMENT VERIFIER DASHBOARD ROUTES (strict RBAC: payment_verifier or super_admin)
  app.get('/verifier/payments', async (c) => {
    const session = c.get('session');
    if (!session || !hasPermission(session.role, 'payments:verify')) {
      throw new AppError('Payment Verifier privileges required.', 403, 'FORBIDDEN');
    }
    const statusFilter = c.req.query('status') ?? '';
    const q = (c.req.query('q') ?? '').trim().toLowerCase();

    const conditions: string[] = [];
    const binds: unknown[] = [];
    if (session.role === 'verifier' && session.storeId) {
      conditions.push('o.seller_id = ?');
      binds.push(session.storeId);
    }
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
      `SELECT pv.*, o.order_number, o.customer_name, o.customer_email, o.seller_id, p.amount_paise, p.provider
       FROM payment_verifications pv
       JOIN orders o ON o.id = pv.order_id
       JOIN payments p ON p.id = pv.payment_id
       ${where}
       ORDER BY CASE pv.verification_status WHEN 'PENDING' THEN 0 WHEN 'ESCALATED' THEN 1 ELSE 2 END, pv.submitted_at DESC
       LIMIT 100`
    )
      .bind(...binds)
      .all();

    const summary = await c.env.DB_ORDERS.prepare(
      `SELECT
         SUM(CASE WHEN pv.verification_status = 'PENDING' THEN 1 ELSE 0 END) AS pending_count,
         SUM(CASE WHEN pv.verification_status = 'APPROVED' THEN 1 ELSE 0 END) AS approved_count,
         SUM(CASE WHEN pv.verification_status = 'REJECTED' THEN 1 ELSE 0 END) AS rejected_count,
         SUM(CASE WHEN pv.verification_status = 'DISPUTED' THEN 1 ELSE 0 END) AS disputed_count,
         COALESCE(SUM(CASE WHEN pv.verification_status = 'APPROVED' THEN p.amount_paise ELSE 0 END), 0) AS total_verified_paise
       FROM payment_verifications pv
       JOIN orders o ON o.id = pv.order_id
       JOIN payments p ON p.id = pv.payment_id
       ${session.role === 'verifier' && session.storeId ? 'WHERE o.seller_id = ?' : ''}`
    )
      .bind(...(session.role === 'verifier' && session.storeId ? [session.storeId] : []))
      .first();

    return c.json(
      okEnvelope(
        { items: rows.results ?? [], summary },
        c.get('requestId')
      )
    );
  });

  app.post('/verifier/payments/:id/decision', async (c) => {
    const session = c.get('session');
    if (!session || !hasPermission(session.role, 'payments:verify')) {
      throw new AppError('Payment Verifier privileges required.', 403, 'FORBIDDEN');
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
    if (session.role === 'verifier' && session.storeId) {
      const ordStore = await c.env.DB_ORDERS.prepare('SELECT seller_id FROM orders WHERE id = ?')
        .bind(verif.order_id)
        .first<{ seller_id: string | null }>();
      if (ordStore?.seller_id !== session.storeId) {
        throw new AppError('Forbidden: order belongs to another seller store.', 403, 'FORBIDDEN');
      }
    }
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

    if (nextStatus === 'APPROVED') {
      await markPaymentPaidAtomically({
        env: c.env,
        paymentId: verif.payment_id,
        orderId: verif.order_id,
        customerId: verif.customer_id,
        providerPaymentId: verif.utr_number,
        actorId: session.sub,
        note: `Manual UPI payment verified by ${session.name} (UTR: ${verif.utr_number})`,
      });
    } else if (nextStatus === 'REJECTED' || nextStatus === 'DISPUTED') {
      await c.env.DB_ORDERS.batch([
        c.env.DB_ORDERS.prepare('UPDATE payments SET status = ? WHERE id = ?').bind(nextStatus, verif.payment_id),
        c.env.DB_ORDERS.prepare('UPDATE orders SET payment_status = ? WHERE id = ?').bind(nextStatus, verif.order_id),
      ]);
      if (nextStatus === 'REJECTED') {
        await releaseInventoryReservation({ db: c.env.DB_INVENTORY, orderId: verif.order_id });
      }
      await publishRealtimeEvent(c.env, `customer:${verif.customer_id}`, 'PAYMENT_REJECTED', {
        orderId: verif.order_id,
        status: nextStatus,
        reason: body.reason,
      });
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

  // Super Admin Payment Provider Configuration (Payment Verifier strictly blocked!)
  app.put('/admin/payment-configs/upi', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'super_admin') {
      throw new AppError('Only Super Admin can modify merchant UPI settings.', 403, 'FORBIDDEN');
    }
    const cfg = upiConfigUpdateSchema.parse(await c.req.json());
    await c.env.DB_CONTROL.prepare(
      `UPDATE payment_provider_configs
       SET public_config_json = ?, updated_by = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE provider = 'direct_upi'`
    )
      .bind(JSON.stringify(cfg), session.sub)
      .run();

    await c.env.DB_CONTROL.prepare(
      `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json)
       VALUES (?, ?, ?, 'UPI_CONFIG_UPDATED', 'payment_provider', 'direct_upi', ?)`
    )
      .bind(`aud_${crypto.randomUUID()}`, session.sub, session.role, JSON.stringify({ upiId: cfg.upiId }))
      .run();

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
