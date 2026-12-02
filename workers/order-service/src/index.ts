import { hasPermission } from '@vkshop/auth';
import { enqueueOutboxEvent } from '@vkshop/database';
import { AppError, calculateOrderPricing, formatINR, okEnvelope, type CouponRule } from '@vkshop/shared';
import { cartMutateSchema, checkoutCreateSchema } from '@vkshop/validation';
import { Hono } from 'hono';
import { syncCatalogToR2Snapshot } from '../../catalog-service/src/r2-catalog.ts';
import type { GatewayVariables, VkshopEnv } from '../../gateway/src/env.ts';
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
      sku: string;
      title: string;
      unitPricePaise: number;
      gstBps: number;
      quantity: number;
    }> = [];

    for (const reqItem of requestedItems) {
      const prod = await c.env.DB_CATALOG.prepare(
        'SELECT id, sku, title_en, price_paise, gst_bps FROM products WHERE id = ? AND is_active = 1'
      )
        .bind(reqItem.productId)
        .first<{ id: string; sku: string; title_en: string; price_paise: number; gst_bps: number }>();
      if (!prod) throw new AppError(`Product ${reqItem.productId} not found.`, 404, 'PRODUCT_NOT_FOUND');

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

    const orderId = `ord_${crypto.randomUUID()}`;
    const orderNumber = `VK-${Date.now().toString(36).toUpperCase()}-${crypto.randomUUID().slice(0, 4).toUpperCase()}`;
    const paymentId = `pay_${crypto.randomUUID()}`;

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
            subtotal_paise, discount_paise, tax_paise, shipping_paise, total_paise, currency, payment_method, payment_status, order_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', ?, 'PENDING', 'PAYMENT_PENDING')`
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
          body.paymentMethod
        ),
        c.env.DB_ORDERS.prepare(
          `INSERT INTO order_status_history (id, order_id, from_status, to_status, changed_by, note)
           VALUES (?, ?, NULL, 'PAYMENT_PENDING', ?, 'Order created awaiting authoritative payment')`
        ).bind(`osh_${crypto.randomUUID()}`, orderId, session.sub),
        c.env.DB_ORDERS.prepare(
          `INSERT INTO payments (id, order_id, customer_id, provider, amount_paise, currency, status)
           VALUES (?, ?, ?, ?, ?, 'INR', 'CREATED')`
        ).bind(paymentId, orderId, session.sub, body.paymentMethod, pricing.totalPaise),
      ];

      for (const line of resolvedLines) {
        stmts.push(
          c.env.DB_ORDERS.prepare(
            `INSERT INTO order_items
             (id, order_id, product_id, variant_id, sku, title_snapshot, unit_price_paise, gst_bps_snapshot, quantity, line_total_paise)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(
            `oi_${crypto.randomUUID()}`,
            orderId,
            line.productId,
            line.variantId,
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
    await syncCatalogToR2Snapshot(c.env);
    return c.json(okEnvelope({ cancelled: true, orderId: order.id }, c.get('requestId')));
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
    const order = await c.env.DB_ORDERS.prepare('SELECT id, customer_id, order_status, payment_status FROM orders WHERE id = ?')
      .bind(c.req.param('id'))
      .first<{ id: string; customer_id: string; order_status: string; payment_status: string }>();
    if (!order) throw new AppError('Order not found.', 404, 'ORDER_NOT_FOUND');

    if (['CONFIRMED', 'PACKED', 'SHIPPED', 'DELIVERED'].includes(body.status) && order.payment_status !== 'PAID') {
      throw new AppError(
        'Cannot advance order fulfillment before authoritative payment verification (PAID).',
        409,
        'UNPAID_ORDER'
      );
    }

    await c.env.DB_ORDERS.batch([
      c.env.DB_ORDERS.prepare(
        `UPDATE orders SET order_status = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
      ).bind(body.status, order.id),
      c.env.DB_ORDERS.prepare(
        `INSERT INTO order_status_history (id, order_id, from_status, to_status, changed_by, note)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).bind(`osh_${crypto.randomUUID()}`, order.id, order.order_status, body.status, session.sub, body.note ?? null),
    ]);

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
