import { hasPermission } from '@vkshop/auth';
import { enqueueOutboxEvent } from '@vkshop/database';
import {
  AppError,
  buildWhatsAppDeepLink,
  calculateOrderPricing,
  formatINR,
  formatInternationalPhone,
  isProductAvailableInAddress,
  okEnvelope,
  type CouponRule,
} from '@vkshop/shared';
import { cartMutateSchema, checkoutCreateSchema } from '@vkshop/validation';
import { Hono } from 'hono';
import { syncCatalogToR2Snapshot } from '../../catalog-service/src/r2-catalog.ts';
import type { GatewayVariables, VkshopEnv } from '../../gateway/src/env.ts';
import {
  buildOrderInvoiceHtml,
  buildOrderInvoicePdf,
  creditSellerForOrder,
  reverseSellerCreditForOrder,
} from './order-helpers.ts';
import {
  releaseInventoryReservation,
  reserveInventoryForOrder,
} from '../../inventory-service/src/index.ts';
import { publishRealtimeEvent } from '../../notification-service/src/index.ts';

async function getOrCreateCartId(db: D1Database, customerId: string): Promise<string> {
  const existing = await db
    .prepare('SELECT id FROM carts WHERE customer_id = ?')
    .bind(customerId)
    .first<{ id: string }>();
  if (existing) return existing.id;
  const id = `cart_${crypto.randomUUID()}`;
  await db.prepare('INSERT INTO carts (id, customer_id) VALUES (?, ?)').bind(id, customerId).run();
  return id;
}

export function createOrderRoutes() {
  const app = new Hono<{ Bindings: VkshopEnv; Variables: GatewayVariables }>();

  // Persistent Cart APIs
  app.get('/cart', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Sign in required to access cart.', 401, 'UNAUTHORIZED');
    const cartId = await getOrCreateCartId(c.env.DB_ORDERS, session.sub);
    const itemsRes = await c.env.DB_ORDERS.prepare('SELECT * FROM cart_items WHERE cart_id = ?')
      .bind(cartId)
      .all<{ id: string; product_id: string; variant_id: string | null; quantity: number }>();

    const enriched = [];
    for (const row of itemsRes.results ?? []) {
      const prod = await c.env.DB_CATALOG.prepare(
        'SELECT id, sku, title_en, title_ta, brand, price_paise, mrp_paise, gst_bps FROM products WHERE id = ? AND is_active = 1'
      )
        .bind(row.product_id)
        .first<Record<string, unknown>>();
      if (!prod) continue;
      enriched.push({
        cartItemId: row.id,
        productId: row.product_id,
        variantId: row.variant_id,
        quantity: row.quantity,
        product: prod,
      });
    }
    return c.json(okEnvelope({ cartId, items: enriched }, c.get('requestId')));
  });

  app.post('/cart/items', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Sign in required.', 401, 'UNAUTHORIZED');
    const body = cartMutateSchema.parse(await c.req.json());
    const cartId = await getOrCreateCartId(c.env.DB_ORDERS, session.sub);

    const existing = await c.env.DB_ORDERS.prepare(
      'SELECT id, quantity FROM cart_items WHERE cart_id = ? AND product_id = ? AND IFNULL(variant_id, \'\') = ?'
    )
      .bind(cartId, body.productId, body.variantId ?? '')
      .first<{ id: string; quantity: number }>();

    if (existing) {
      await c.env.DB_ORDERS.prepare('UPDATE cart_items SET quantity = ? WHERE id = ?')
        .bind(body.quantity, existing.id)
        .run();
      return c.json(okEnvelope({ cartItemId: existing.id, quantity: body.quantity }, c.get('requestId')));
    }

    const id = `ci_${crypto.randomUUID()}`;
    await c.env.DB_ORDERS.prepare(
      'INSERT INTO cart_items (id, cart_id, product_id, variant_id, quantity) VALUES (?, ?, ?, ?, ?)'
    )
      .bind(id, cartId, body.productId, body.variantId ?? null, body.quantity)
      .run();
    return c.json(okEnvelope({ cartItemId: id, quantity: body.quantity }, c.get('requestId')), 201);
  });

  app.delete('/cart/items/:id', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Sign in required.', 401, 'UNAUTHORIZED');
    const cartId = await getOrCreateCartId(c.env.DB_ORDERS, session.sub);
    await c.env.DB_ORDERS.prepare('DELETE FROM cart_items WHERE id = ? AND cart_id = ?')
      .bind(c.req.param('id'), cartId)
      .run();
    return c.json(okEnvelope({ removed: true }, c.get('requestId')));
  });

  // Checkout — Server-side integer paise calculation + Inventory reservation + Transactional Order & Payment write
  app.post('/checkout', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Please sign in to checkout.', 401, 'UNAUTHORIZED');
    const body = checkoutCreateSchema.parse(await c.req.json());

    // Enforce Admin checkout option toggles (UPI UTR QR & COD & gateways)
    const [featRow, provRows] = await Promise.all([
      c.env.DB_CONTROL.prepare(
        "SELECT setting_value_json FROM system_settings WHERE setting_key = 'platform_features'"
      ).first<{ setting_value_json: string }>(),
      c.env.DB_CONTROL.prepare(
        'SELECT provider, is_enabled FROM payment_provider_configs'
      ).all<{ provider: string; is_enabled: number }>(),
    ]);
    const features = featRow
      ? (JSON.parse(featRow.setting_value_json) as {
          enableUpi?: boolean;
          enableCod?: boolean;
          enableRazorpay?: boolean;
          enableCashfree?: boolean;
        })
      : {};
    const provEnabled = new Map((provRows.results ?? []).map((r) => [r.provider, Boolean(r.is_enabled)]));
    if (body.paymentMethod === 'direct_upi' && (features.enableUpi === false || provEnabled.get('direct_upi') === false)) {
      throw new AppError('UPI UTR QR payment is currently disabled by Admin.', 403, 'PAYMENT_METHOD_DISABLED');
    }
    if (body.paymentMethod === 'cod' && features.enableCod === false) {
      throw new AppError('Cash on Delivery (COD) is currently disabled by Admin.', 403, 'PAYMENT_METHOD_DISABLED');
    }
    if (body.paymentMethod === 'razorpay' && (features.enableRazorpay === false || provEnabled.get('razorpay') === false)) {
      throw new AppError('Razorpay checkout is currently disabled by Admin.', 403, 'PAYMENT_METHOD_DISABLED');
    }
    if (body.paymentMethod === 'cashfree' && (features.enableCashfree === false || provEnabled.get('cashfree') === false)) {
      throw new AppError('Cashfree checkout is currently disabled by Admin.', 403, 'PAYMENT_METHOD_DISABLED');
    }

    let shippingAddress = body.shippingAddress;
    if (!shippingAddress && body.addressId) {
      const addr = await c.env.DB_CUSTOMERS.prepare(
        'SELECT * FROM customer_addresses WHERE id = ? AND customer_id = ?'
      )
        .bind(body.addressId, session.sub)
        .first<{
          label: string;
          recipient_name: string;
          phone: string;
          line1: string;
          line2: string | null;
          city: string;
          state: string;
          postal_code: string;
        }>();
      if (!addr) throw new AppError('Shipping address not found.', 404, 'ADDRESS_NOT_FOUND');
      shippingAddress = {
        label: addr.label,
        recipientName: addr.recipient_name,
        phone: addr.phone,
        line1: addr.line1,
        line2: addr.line2 ?? undefined,
        city: addr.city,
        state: addr.state,
        postalCode: addr.postal_code,
        isDefault: false,
      };
    }
    if (!shippingAddress) {
      throw new AppError('Shipping address is required.', 400, 'MISSING_ADDRESS');
    }

    // Resolve cart items from request or DB cart
    let requestedItems = body.items;
    if (!requestedItems || requestedItems.length === 0) {
      const cartId = await getOrCreateCartId(c.env.DB_ORDERS, session.sub);
      const rows = await c.env.DB_ORDERS.prepare(
        'SELECT product_id, variant_id, quantity FROM cart_items WHERE cart_id = ?'
      )
        .bind(cartId)
        .all<{ product_id: string; variant_id: string | null; quantity: number }>();
      requestedItems = (rows.results ?? []).map((r) => ({
        productId: r.product_id,
        variantId: r.variant_id,
        quantity: r.quantity,
      }));
    }

    if (!requestedItems || requestedItems.length === 0) {
      throw new AppError('Your cart is empty.', 400, 'EMPTY_CART');
    }

    // Authoritative server-side price lookup from DB_CATALOG (never trust browser prices!)
    const resolvedLines: Array<{
      productId: string;
      variantId: string | null;
      sellerId: string;
      sku: string;
      title: string;
      unitPricePaise: number;
      gstBps: number;
      quantity: number;
    }> = [];

    for (const reqItem of requestedItems) {
      const prod = await c.env.DB_CATALOG.prepare(
        `SELECT id, sku, title_en, price_paise, gst_bps, seller_id,
         available_countries_json, available_states_json, available_districts_json, available_pincodes_json
         FROM products WHERE id = ? AND is_active = 1`
      )
        .bind(reqItem.productId)
        .first<{
          id: string;
          sku: string;
          title_en: string;
          price_paise: number;
          gst_bps: number;
          seller_id: string;
          available_countries_json: string;
          available_states_json: string;
          available_districts_json: string;
          available_pincodes_json: string;
        }>();
      if (!prod) throw new AppError(`Product ${reqItem.productId} not found.`, 404, 'PRODUCT_NOT_FOUND');

      const parseArr = (s?: string): string[] => {
        try {
          return s ? (JSON.parse(s) as string[]) : [];
        } catch {
          return [];
        }
      };
      const deliverable = isProductAvailableInAddress(
        {
          available_countries: parseArr(prod.available_countries_json),
          available_states: parseArr(prod.available_states_json),
          available_districts: parseArr(prod.available_districts_json),
          available_pincodes: parseArr(prod.available_pincodes_json),
        },
        {
          country: 'India',
          state: shippingAddress.state,
          district: shippingAddress.district ?? shippingAddress.city,
          city: shippingAddress.city,
          village_city: shippingAddress.villageCity,
          taluk_name: shippingAddress.talukName,
          post_name: shippingAddress.postName,
          postalCode: shippingAddress.postalCode,
        }
      );
      if (!deliverable) {
        throw new AppError(
          `Product "${prod.title_en}" is currently unavailable in PIN code ${shippingAddress.postalCode} (${shippingAddress.city}).`,
          400,
          'REGION_UNAVAILABLE'
        );
      }

      let unitPricePaise = prod.price_paise;
      let sku = prod.sku;
      let title = prod.title_en;

      if (reqItem.variantId) {
        const variant = await c.env.DB_CATALOG.prepare(
          'SELECT id, sku, variant_name, price_paise FROM product_variants WHERE id = ? AND product_id = ? AND is_active = 1'
        )
          .bind(reqItem.variantId, prod.id)
          .first<{ id: string; sku: string; variant_name: string; price_paise: number }>();
        if (!variant) throw new AppError('Selected product variant is unavailable.', 404, 'VARIANT_NOT_FOUND');
        unitPricePaise = variant.price_paise;
        sku = variant.sku;
        title = `${prod.title_en} (${variant.variant_name})`;
      }

      resolvedLines.push({
        productId: prod.id,
        variantId: reqItem.variantId ?? null,
        sellerId: prod.seller_id || 'store-vkshop-official',
        sku,
        title,
        unitPricePaise,
        gstBps: prod.gst_bps,
        quantity: reqItem.quantity,
      });
    }

    // Lookup coupon if provided
    let couponRule: CouponRule | null = null;
    if (body.couponCode) {
      const cpn = await c.env.DB_ORDERS.prepare(
        'SELECT * FROM coupons WHERE UPPER(code) = UPPER(?) AND is_active = 1'
      )
        .bind(body.couponCode.trim())
        .first<{
          code: string;
          discount_type: 'percent' | 'flat';
          discount_value: number;
          min_order_paise: number;
          max_discount_paise: number;
          expires_at: string | null;
        }>();
      if (!cpn) throw new AppError('Invalid or inactive coupon code.', 400, 'INVALID_COUPON');
      if (cpn.expires_at && new Date(cpn.expires_at).getTime() < Date.now()) {
        throw new AppError('Coupon code has expired.', 400, 'EXPIRED_COUPON');
      }
      couponRule = {
        code: cpn.code,
        discountType: cpn.discount_type,
        discountValue: cpn.discount_value,
        minOrderPaise: cpn.min_order_paise,
        maxDiscountPaise: cpn.max_discount_paise,
      };
    }

    const pricing = calculateOrderPricing({
      lines: resolvedLines.map((l) => ({
        unitPricePaise: l.unitPricePaise,
        gstBps: l.gstBps,
        quantity: l.quantity,
      })),
      coupon: couponRule,
    });

    // Wallet & Reward Points Deductions (VKShop exact checkout deduction rules)
    let remainingPayablePaise = pricing.totalPaise;
    let walletDeductionPaise = 0;
    let rewardPointsUsed = 0;

    if (body.useWallet && remainingPayablePaise > 0) {
      const wRows = await c.env.DB_CUSTOMERS.prepare(
        'SELECT amount_paise, tx_type FROM wallet_transactions WHERE customer_id = ?'
      )
        .bind(session.sub)
        .all<{ amount_paise: number; tx_type: 'credit' | 'debit' }>();
      const balance = Math.max(
        0,
        (wRows.results ?? []).reduce((s, r) => (r.tx_type === 'credit' ? s + r.amount_paise : s - r.amount_paise), 0)
      );
      walletDeductionPaise = Math.min(balance, remainingPayablePaise);
      remainingPayablePaise -= walletDeductionPaise;
    }

    if (body.useRewardPoints && remainingPayablePaise > 0) {
      const rRows = await c.env.DB_CUSTOMERS.prepare(
        'SELECT points, tx_type FROM reward_points WHERE customer_id = ?'
      )
        .bind(session.sub)
        .all<{ points: number; tx_type: 'credit' | 'debit' }>();
      const pts = Math.max(
        0,
        (rRows.results ?? []).reduce((s, r) => (r.tx_type === 'credit' ? s + r.points : s - r.points), 0)
      );
      const ptsUsed = Math.min(pts, Math.floor(remainingPayablePaise / 100));
      rewardPointsUsed = ptsUsed;
      remainingPayablePaise -= ptsUsed * 100;
    }

    const dbProvider: 'razorpay' | 'cashfree' | 'direct_upi' =
      body.paymentMethod === 'razorpay' || body.paymentMethod === 'cashfree'
        ? body.paymentMethod
        : 'direct_upi';
    const isCod = body.paymentMethod === 'cod' && remainingPayablePaise > 0;
    const isPaidImmediately = remainingPayablePaise === 0;
    const initialPaymentStatus = isPaidImmediately ? 'PAID' : 'PENDING';
    const initialOrderStatus = 'PAYMENT_PENDING';
    const initialStage = 'Awaiting Payment Verification';
    const primarySellerId = resolvedLines[0]?.sellerId || 'store-vkshop-official';
    const trackingNumber = `TRK-${crypto.randomUUID().slice(0, 10).toUpperCase()}`;

    const orderId = `ord_${crypto.randomUUID()}`;
    const orderNumber = `VK-${Date.now().toString(36).toUpperCase()}-${crypto.randomUUID().slice(0, 4).toUpperCase()}`;
    const paymentId = `pay_${crypto.randomUUID()}`;
    const verifId = `ver_${crypto.randomUUID()}`;
    const initialUtrRef = isPaidImmediately
      ? `WALLET-${orderNumber}`
      : isCod
        ? `COD-${orderNumber}`
        : body.paymentMethod === 'razorpay'
          ? `RZP-${orderNumber}`
          : body.paymentMethod === 'cashfree'
            ? `CF-${orderNumber}`
            : `AWAITING-UTR-${orderNumber}`;
    const initialVerifNote = isPaidImmediately
      ? 'Paid via Wallet / Reward Points — awaiting verifier review'
      : isCod
        ? 'Cash on Delivery (COD) order — awaiting verifier confirmation'
        : body.paymentMethod === 'direct_upi'
          ? 'Direct UPI QR order placed — awaiting customer UTR submission'
          : `${body.paymentMethod.toUpperCase()} order placed — awaiting verification`;

    // Step 1: Reserve stock in Inventory Shard (compensating rollback on failure)
    await reserveInventoryForOrder({
      db: c.env.DB_INVENTORY,
      orderId,
      items: resolvedLines.map((l) => ({
        productId: l.productId,
        variantId: l.variantId,
        quantity: l.quantity,
      })),
    });

    // Step 2: Transactionally write Order + Immutable Order Items + Initial Payment + Status History in DB_ORDERS
    try {
      const stmts: D1PreparedStatement[] = [
        c.env.DB_ORDERS.prepare(
          `INSERT INTO orders
           (id, order_number, customer_id, customer_name, customer_email, shipping_address_json, coupon_code,
            subtotal_paise, discount_paise, tax_paise, shipping_paise, total_paise, currency,
            payment_method, payment_channel, payment_status, order_status, delivery_stage,
            seller_id, tracking_number, courier_partner, wallet_deduction_paise, reward_points_used,
            admin_verified_status, seller_acceptance_status, seller_credited)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', ?, ?, ?, ?, ?, ?, ?, 'VKshop Logistics', ?, ?, 'PENDING', 'AWAITING_ADMIN', 0)`
        ).bind(
          orderId,
          orderNumber,
          session.sub,
          session.name,
          session.email,
          JSON.stringify(shippingAddress),
          couponRule?.code ?? null,
          pricing.subtotalPaise,
          pricing.discountPaise,
          pricing.taxPaise,
          pricing.shippingPaise,
          pricing.totalPaise,
          dbProvider,
          body.paymentMethod,
          initialPaymentStatus,
          initialOrderStatus,
          initialStage,
          primarySellerId,
          trackingNumber,
          walletDeductionPaise,
          rewardPointsUsed
        ),
        c.env.DB_ORDERS.prepare(
          `INSERT INTO order_status_history (id, order_id, from_status, to_status, changed_by, note)
           VALUES (?, ?, NULL, ?, ?, ?)`
        ).bind(`osh_${crypto.randomUUID()}`, orderId, initialOrderStatus, session.sub, `Order created via ${body.paymentMethod}`),
        c.env.DB_ORDERS.prepare(
          `INSERT INTO payments (id, order_id, customer_id, provider, amount_paise, currency, status)
           VALUES (?, ?, ?, ?, ?, 'INR', ?)`
        ).bind(paymentId, orderId, session.sub, dbProvider, Math.max(100, remainingPayablePaise || pricing.totalPaise), isPaidImmediately ? 'PAID' : 'CREATED'),
        c.env.DB_ORDERS.prepare(
          `INSERT INTO payment_verifications (id, payment_id, order_id, customer_id, utr_number, customer_note, verification_status)
           VALUES (?, ?, ?, ?, ?, ?, 'PENDING')`
        ).bind(verifId, paymentId, orderId, session.sub, initialUtrRef, initialVerifNote),
      ];

      for (const line of resolvedLines) {
        stmts.push(
          c.env.DB_ORDERS.prepare(
            `INSERT INTO order_items
             (id, order_id, product_id, variant_id, seller_id, sku, title_snapshot, unit_price_paise, gst_bps_snapshot, quantity, line_total_paise)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(
            `oi_${crypto.randomUUID()}`,
            orderId,
            line.productId,
            line.variantId,
            line.sellerId,
            line.sku,
            line.title,
            line.unitPricePaise,
            line.gstBps,
            line.quantity,
            line.unitPricePaise * line.quantity
          )
        );
      }

      await c.env.DB_ORDERS.batch(stmts);

      // Deduct wallet & points if applied
      if (walletDeductionPaise > 0) {
        await c.env.DB_CUSTOMERS.prepare(
          `INSERT INTO wallet_transactions (id, customer_id, amount_paise, tx_type, description, order_id)
           VALUES (?, ?, ?, 'debit', 'Order checkout deduction', ?)`
        ).bind(`wtx_${crypto.randomUUID()}`, session.sub, walletDeductionPaise, orderId).run();
      }
      if (rewardPointsUsed > 0) {
        await c.env.DB_CUSTOMERS.prepare(
          `INSERT INTO reward_points (id, customer_id, points, tx_type, description, order_id)
           VALUES (?, ?, ?, 'debit', 'Order checkout points redeem', ?)`
        ).bind(`rpt_${crypto.randomUUID()}`, session.sub, rewardPointsUsed, orderId).run();
      }
      if (isPaidImmediately) {
        // Credit seller & award purchase reward points atomically
        await creditSellerForOrder(c.env, orderId);
        const earned = Math.floor(pricing.subtotalPaise / 10000);
        if (earned > 0) {
          await c.env.DB_CUSTOMERS.prepare(
            `INSERT INTO reward_points (id, customer_id, points, tx_type, description, order_id)
             VALUES (?, ?, ?, 'credit', 'Purchase reward points', ?)`
          ).bind(`rpt_${crypto.randomUUID()}`, session.sub, earned, orderId).run();
        }
      }

      // Enqueue Live Multi-Admin WhatsApp Message + Admin Bell Notification
      const waPhone = shippingAddress.contactNumber ?? shippingAddress.phone ?? '';
      const waText = `Namaste ${session.name}! Your VKSHOP order ${orderNumber} (${formatINR(pricing.totalPaise)}) has been received via ${body.paymentMethod.toUpperCase()}. Track ID: ${trackingNumber}. Thank you for shopping with VKSHOP!`;
      await c.env.DB_CONTROL.batch([
        c.env.DB_CONTROL.prepare(
          `INSERT INTO whatsapp_messages (id, order_id, order_number, customer_name, customer_phone, formatted_phone, message_text, deep_link)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          `wa_${crypto.randomUUID()}`,
          orderId,
          orderNumber,
          session.name,
          waPhone,
          formatInternationalPhone(waPhone),
          waText,
          buildWhatsAppDeepLink(waPhone, waText)
        ),
        c.env.DB_CONTROL.prepare(
          `INSERT INTO admin_notifications (id, title, message, notif_type, related_id)
           VALUES (?, 'New Order Received', ?, 'order_created', ?)`
        ).bind(`notif_${crypto.randomUUID()}`, `Order ${orderNumber} (${formatINR(pricing.totalPaise)}) placed by ${session.name}`, orderId),
      ]);

      await enqueueOutboxEvent(c.env.DB_ORDERS, {
        aggregateType: 'order',
        aggregateId: orderId,
        eventType: 'ORDER_CREATED',
        payload: { orderId, orderNumber, totalPaise: pricing.totalPaise, paymentMethod: body.paymentMethod },
      });

      // Clear DB cart items for customer
      const cartRow = await c.env.DB_ORDERS.prepare('SELECT id FROM carts WHERE customer_id = ?')
        .bind(session.sub)
        .first<{ id: string }>();
      if (cartRow) {
        await c.env.DB_ORDERS.prepare('DELETE FROM cart_items WHERE cart_id = ?').bind(cartRow.id).run();
      }
      await syncCatalogToR2Snapshot(c.env);
      await Promise.all([
        publishRealtimeEvent(c.env, 'admin:all', 'NEW_ORDER', {
          orderId,
          orderNumber,
          paymentMethod: body.paymentMethod,
          totalPaise: pricing.totalPaise,
        }),
        publishRealtimeEvent(c.env, 'verifier', 'NEW_PENDING_VERIFICATION', {
          verificationId: verifId,
          orderId,
          orderNumber,
          paymentMethod: body.paymentMethod,
          amountPaise: pricing.totalPaise,
          utrNumber: initialUtrRef,
          customerName: session.name,
        }),
      ]);
    } catch (err) {
      // Compensating release of inventory reservation if DB_ORDERS transaction failed!
      await releaseInventoryReservation({ db: c.env.DB_INVENTORY, orderId });
      throw err;
    }

    return c.json(
      okEnvelope(
        {
          orderId,
          orderNumber,
          paymentId,
          paymentMethod: body.paymentMethod,
          pricing,
          walletDeductionPaise,
          rewardPointsUsed,
          remainingPayablePaise,
          formattedTotal: formatINR(pricing.totalPaise),
        },
        c.get('requestId')
      ),
      201
    );
  });

  app.get('/orders', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Authentication required.', 401, 'UNAUTHORIZED');
    const res = await c.env.DB_ORDERS.prepare(
      'SELECT * FROM orders WHERE customer_id = ? ORDER BY created_at DESC LIMIT 50'
    )
      .bind(session.sub)
      .all();
    return c.json(okEnvelope({ orders: res.results ?? [] }, c.get('requestId')));
  });

  app.get('/orders/:id', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Authentication required.', 401, 'UNAUTHORIZED');
    const orderId = c.req.param('id');
    const order = await c.env.DB_ORDERS.prepare('SELECT * FROM orders WHERE id = ? OR order_number = ?')
      .bind(orderId, orderId)
      .first<Record<string, unknown>>();
    if (!order) throw new AppError('Order not found.', 404, 'ORDER_NOT_FOUND');

    if (order.customer_id !== session.sub && !hasPermission(session.role, 'orders:read')) {
      throw new AppError('Forbidden.', 403, 'FORBIDDEN');
    }

    const [items, history, payments] = await Promise.all([
      c.env.DB_ORDERS.prepare('SELECT * FROM order_items WHERE order_id = ?').bind(order.id).all(),
      c.env.DB_ORDERS.prepare('SELECT * FROM order_status_history WHERE order_id = ? ORDER BY created_at ASC').bind(order.id).all(),
      c.env.DB_ORDERS.prepare('SELECT id, provider, amount_paise, status, upi_uri, expires_at, created_at FROM payments WHERE order_id = ?').bind(order.id).all(),
    ]);

    return c.json(
      okEnvelope(
        {
          order,
          items: items.results ?? [],
          history: history.results ?? [],
          payments: payments.results ?? [],
        },
        c.get('requestId')
      )
    );
  });

  app.post('/orders/:id/cancel', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Authentication required.', 401, 'UNAUTHORIZED');
    const order = await c.env.DB_ORDERS.prepare('SELECT * FROM orders WHERE id = ?')
      .bind(c.req.param('id'))
      .first<{ id: string; customer_id: string; order_status: string }>();
    if (!order) throw new AppError('Order not found.', 404, 'ORDER_NOT_FOUND');
    if (order.customer_id !== session.sub && !hasPermission(session.role, 'orders:update')) {
      throw new AppError('Forbidden.', 403, 'FORBIDDEN');
    }
    if (!['CREATED', 'PAYMENT_PENDING', 'CONFIRMED'].includes(order.order_status)) {
      throw new AppError('Order can no longer be cancelled after packing/shipping.', 409, 'CANNOT_CANCEL');
    }

    await c.env.DB_ORDERS.batch([
      c.env.DB_ORDERS.prepare(
        `UPDATE orders SET order_status = 'CANCELLED', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
      ).bind(order.id),
      c.env.DB_ORDERS.prepare(
        `INSERT INTO order_status_history (id, order_id, from_status, to_status, changed_by, note)
         VALUES (?, ?, ?, 'CANCELLED', ?, 'Cancelled by requester')`
      ).bind(`osh_${crypto.randomUUID()}`, order.id, order.order_status, session.sub),
    ]);
    await releaseInventoryReservation({ db: c.env.DB_INVENTORY, orderId: order.id });
    await reverseSellerCreditForOrder(c.env, order.id);
    await syncCatalogToR2Snapshot(c.env);
    return c.json(okEnvelope({ cancelled: true, orderId: order.id }, c.get('requestId')));
  });

  app.post('/orders/:id/return', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Authentication required.', 401, 'UNAUTHORIZED');
    const featRow = await c.env.DB_CONTROL.prepare(
      "SELECT setting_value_json FROM system_settings WHERE setting_key = 'platform_features'"
    ).first<{ setting_value_json: string }>();
    const feats = featRow ? (JSON.parse(featRow.setting_value_json) as { enableReturns?: boolean }) : { enableReturns: true };
    if (feats.enableReturns === false) {
      throw new AppError('Return system is currently disabled by Admin.', 403, 'RETURNS_DISABLED');
    }
    const orderId = c.req.param('id');
    const order = await c.env.DB_ORDERS.prepare('SELECT id, customer_id, seller_id FROM orders WHERE id = ?')
      .bind(orderId)
      .first<{ id: string; customer_id: string; seller_id: string | null }>();
    if (!order || order.customer_id !== session.sub) {
      throw new AppError('Order not found.', 404, 'ORDER_NOT_FOUND');
    }
    const { orderItemId, reason } = (await c.req.json()) as { orderItemId?: string; reason: string };
    if (!reason?.trim()) throw new AppError('Return reason is required.', 400, 'MISSING_REASON');
    const retId = `ret_${crypto.randomUUID()}`;
    await c.env.DB_ORDERS.batch([
      c.env.DB_ORDERS.prepare(
        `INSERT INTO return_requests (id, order_id, order_item_id, customer_id, seller_id, reason)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).bind(retId, order.id, orderItemId || order.id, session.sub, order.seller_id ?? 'store-vkshop-official', reason.trim()),
      c.env.DB_ORDERS.prepare("UPDATE orders SET delivery_stage = 'Returned' WHERE id = ?").bind(order.id),
    ]);
    return c.json(okEnvelope({ id: retId, status: 'Pending' }, c.get('requestId')), 201);
  });

  app.get('/orders/:id/invoice', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Authentication required.', 401, 'UNAUTHORIZED');
    const orderId = c.req.param('id');
    const order = await c.env.DB_ORDERS.prepare('SELECT * FROM orders WHERE id = ? OR order_number = ?')
      .bind(orderId, orderId)
      .first<Record<string, unknown>>();
    if (!order) throw new AppError('Order not found.', 404, 'ORDER_NOT_FOUND');
    if (order.customer_id !== session.sub && !hasPermission(session.role, 'orders:read')) {
      throw new AppError('Forbidden.', 403, 'FORBIDDEN');
    }
    const [itemsRes, storeRow, verifRow] = await Promise.all([
      c.env.DB_ORDERS.prepare('SELECT * FROM order_items WHERE order_id = ?').bind(order.id).all(),
      c.env.DB_CONTROL.prepare('SELECT id, store_name, store_address, store_contact FROM store_profiles WHERE id = ?')
        .bind(String(order.seller_id || 'store-vkshop-official'))
        .first<Record<string, unknown>>(),
      c.env.DB_ORDERS.prepare('SELECT utr_number FROM payment_verifications WHERE order_id = ?').bind(order.id).first(),
    ]);
    const format = (c.req.query('format') || 'pdf').toLowerCase();
    const orderNum = String(order.order_number || order.id);
    const input = {
      order,
      items: itemsRes.results ?? [],
      store: storeRow,
      verification: verifRow,
    };
    if (format === 'html') {
      const html = buildOrderInvoiceHtml(input);
      return new Response(html, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Disposition': `attachment; filename="VKSHOP-Invoice-${orderNum}.html"`,
        },
      });
    }
    const pdfBytes = buildOrderInvoicePdf(input);
    const pdfBuf = pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength) as ArrayBuffer;
    return new Response(pdfBuf, {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="VKSHOP-Invoice-${orderNum}.pdf"`,
      },
    });
  });

  app.patch('/admin/orders/:id/status', async (c) => {
    const session = c.get('session');
    if (!session || !hasPermission(session.role, 'orders:update')) {
      throw new AppError('Forbidden.', 403, 'FORBIDDEN');
    }
    const body = (await c.req.json()) as { status: string; note?: string };
    const allowed = ['CONFIRMED', 'PACKED', 'SHIPPED', 'DELIVERED', 'CANCELLED', 'REFUNDED'];
    if (!allowed.includes(body.status)) {
      throw new AppError('Invalid order status.', 400, 'INVALID_STATUS');
    }
    const order = await c.env.DB_ORDERS.prepare(
      'SELECT id, customer_id, order_status, payment_status, payment_channel, admin_verified_status FROM orders WHERE id = ?'
    )
      .bind(c.req.param('id'))
      .first<{
        id: string;
        customer_id: string;
        order_status: string;
        payment_status: string;
        payment_channel: string;
        admin_verified_status: string;
      }>();
    if (!order) throw new AppError('Order not found.', 404, 'ORDER_NOT_FOUND');

    const isCodVerified = order.payment_channel === 'cod' && order.admin_verified_status === 'APPROVED';
    if (['CONFIRMED', 'PACKED', 'SHIPPED', 'DELIVERED'].includes(body.status) && order.payment_status !== 'PAID' && !isCodVerified) {
      throw new AppError(
        'Cannot advance order fulfillment before authoritative payment verification (PAID).',
        409,
        'UNPAID_ORDER'
      );
    }

    const stageMap: Record<string, string> = {
      CONFIRMED: 'Confirmed',
      PACKED: 'Packed',
      SHIPPED: 'Shipped',
      DELIVERED: 'Delivered',
      CANCELLED: 'Cancelled',
      REFUNDED: 'Refunded',
    };
    const markCodPaid = body.status === 'DELIVERED' && order.payment_channel === 'cod';
    const stmts: D1PreparedStatement[] = [
      c.env.DB_ORDERS.prepare(
        `UPDATE orders
         SET order_status = ?, delivery_stage = ?,
             payment_status = CASE WHEN ? = 1 THEN 'PAID' ELSE payment_status END,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?`
      ).bind(body.status, stageMap[body.status] ?? body.status, markCodPaid ? 1 : 0, order.id),
      c.env.DB_ORDERS.prepare(
        `INSERT INTO order_status_history (id, order_id, from_status, to_status, changed_by, note)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).bind(`osh_${crypto.randomUUID()}`, order.id, order.order_status, body.status, session.sub, body.note ?? null),
    ];
    if (markCodPaid) {
      stmts.push(
        c.env.DB_ORDERS.prepare(
          `UPDATE payments SET status = 'PAID', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE order_id = ?`
        ).bind(order.id)
      );
    }
    await c.env.DB_ORDERS.batch(stmts);

    if (markCodPaid) {
      await creditSellerForOrder(c.env, order.id);
    } else if (body.status === 'CANCELLED' || body.status === 'REFUNDED') {
      await reverseSellerCreditForOrder(c.env, order.id);
      await releaseInventoryReservation({ db: c.env.DB_INVENTORY, orderId: order.id });
    }

    await publishRealtimeEvent(c.env, `customer:${order.customer_id}`, 'ORDER_STATUS_UPDATED', {
      orderId: order.id,
      status: body.status,
    });

    return c.json(okEnvelope({ orderId: order.id, status: body.status }, c.get('requestId')));
  });

  app.get('/admin/orders', async (c) => {
    const session = c.get('session');
    if (!session || !hasPermission(session.role, 'orders:read')) {
      throw new AppError('Forbidden.', 403, 'FORBIDDEN');
    }
    const res = await c.env.DB_ORDERS.prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT 100').all();
    return c.json(okEnvelope({ orders: res.results ?? [] }, c.get('requestId')));
  });

  return app;
}
