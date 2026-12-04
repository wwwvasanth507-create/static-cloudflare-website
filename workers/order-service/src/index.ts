import { hasPermission } from '@vkshop/auth';
import { enqueueOutboxEvent } from '@vkshop/database';
import {
  AppError,
  calculateOrderPricing,
  formatINR,
  isProductAvailableInAddress,
  okEnvelope,
  type CouponRule,
} from '@vkshop/shared';
import { cartMergeSchema, cartMutateSchema, checkoutCreateSchema } from '@vkshop/validation';
import { Hono } from 'hono';
import { loadCatalogSnapshot, scheduleCatalogSync } from '../../catalog-service/src/r2-catalog.ts';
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
import { enqueueLiveWhatsAppActivity } from '../../notification-service/src/whatsapp.ts';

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

async function buildEnrichedDbCart(env: VkshopEnv, customerId: string) {
  const cartId = await getOrCreateCartId(env.DB_ORDERS, customerId);
  const [cartRow, itemsRes, catSnap] = await Promise.all([
    env.DB_ORDERS.prepare('SELECT updated_at FROM carts WHERE id = ?').bind(cartId).first<{ updated_at: string }>(),
    env.DB_ORDERS.prepare('SELECT * FROM cart_items WHERE cart_id = ? ORDER BY created_at ASC')
      .bind(cartId)
      .all<{ id: string; product_id: string; variant_id: string | null; quantity: number; created_at: string }>(),
    loadCatalogSnapshot(env),
  ]);

  const prodMap = new Map(catSnap.snapshot.products.map((p) => [p.id, p]));
  const enriched = [];
  for (const row of itemsRes.results ?? []) {
    let prod: Record<string, unknown> | undefined = prodMap.get(row.product_id) as unknown as Record<string, unknown> | undefined;
    if (!prod) {
      const dbProd = await env.DB_CATALOG.prepare(
        'SELECT id, sku, slug, title_en, title_ta, brand, seller_id, seller_name, price_paise, mrp_paise, gst_bps FROM products WHERE id = ? AND is_active = 1'
      )
        .bind(row.product_id)
        .first<Record<string, unknown>>();
      if (!dbProd) continue;
      prod = { ...dbProd, media: [], variants: [], availableStock: 10 };
    }
    if (row.variant_id && Array.isArray(prod.variants)) {
      const v = (prod.variants as Array<{ id: string; variant_name?: string; price_paise?: number; mrp_paise?: number }>).find(
        (x) => x.id === row.variant_id
      );
      if (v && typeof v.price_paise === 'number') {
        prod = {
          ...prod,
          price_paise: v.price_paise,
          mrp_paise: v.mrp_paise ?? prod.mrp_paise,
          selectedVariantName: v.variant_name,
        };
      }
    }
    enriched.push({
      cartItemId: row.id,
      productId: row.product_id,
      variantId: row.variant_id,
      quantity: row.quantity,
      product: prod,
    });
  }
  return { cartId, updatedAt: cartRow?.updated_at ?? new Date().toISOString(), items: enriched };
}

export function createOrderRoutes() {
  const app = new Hono<{ Bindings: VkshopEnv; Variables: GatewayVariables }>();

  // Persistent Cross-Device Live Cart APIs (0 Catalog D1 reads via R2 JSON snapshot!)
  app.get('/cart', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Sign in required to access cart.', 401, 'UNAUTHORIZED');
    const data = await buildEnrichedDbCart(c.env, session.sub);
    c.header('Cache-Control', 'no-store');
    return c.json(okEnvelope(data, c.get('requestId')));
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

    const nextQty = existing
      ? body.mode === 'add'
        ? Math.min(50, existing.quantity + body.quantity)
        : body.quantity
      : body.quantity;

    let cartItemId = existing?.id ?? `ci_${crypto.randomUUID()}`;
    await c.env.DB_ORDERS.batch([
      existing
        ? c.env.DB_ORDERS.prepare('UPDATE cart_items SET quantity = ? WHERE id = ?').bind(nextQty, existing.id)
        : c.env.DB_ORDERS.prepare(
            'INSERT INTO cart_items (id, cart_id, product_id, variant_id, quantity) VALUES (?, ?, ?, ?, ?)'
          ).bind(cartItemId, cartId, body.productId, body.variantId ?? null, nextQty),
      c.env.DB_ORDERS.prepare("UPDATE carts SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").bind(cartId),
    ]);

    const { snapshot } = await loadCatalogSnapshot(c.env);
    const prod = snapshot.products.find((p) => p.id === body.productId);
    const updatedCart = await buildEnrichedDbCart(c.env, session.sub);

    const waPromise = enqueueLiveWhatsAppActivity(c.env, {
      eventType: existing && body.mode !== 'add' ? 'UPDATED_CART' : 'ADDED_TO_CART',
      orderId: cartId,
      orderNumber: `CART-${body.productId.slice(0, 8).toUpperCase()}`,
      customerId: session.sub,
      customerName: session.name,
      sellerId: prod?.seller_id ?? null,
      messageText: `Hi ${session.name}, "${prod?.title_en || body.productId}" (Qty: ${nextQty}) is saved live in your VKSHOP cart across all your signed-in devices!`,
      metadata: { productId: body.productId, quantity: nextQty },
    });
    const rtPromise = publishRealtimeEvent(c.env, `customer:${session.sub}`, 'CART_UPDATED', {
      cartId,
      action: existing ? 'UPDATED' : 'ADDED',
      productId: body.productId,
      quantity: nextQty,
      updatedAt: updatedCart.updatedAt,
    });
    await Promise.all([waPromise, rtPromise]);

    return c.json(
      okEnvelope({ cartItemId, quantity: nextQty, cart: updatedCart }, c.get('requestId')),
      existing ? 200 : 201
    );
  });

  app.patch('/cart/items/:id', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Sign in required.', 401, 'UNAUTHORIZED');
    const itemIdOrProdId = c.req.param('id');
    const { quantity } = (await c.req.json()) as { quantity: number };
    const cartId = await getOrCreateCartId(c.env.DB_ORDERS, session.sub);

    if (Number(quantity) <= 0) {
      await c.env.DB_ORDERS.batch([
        c.env.DB_ORDERS.prepare('DELETE FROM cart_items WHERE (id = ? OR product_id = ?) AND cart_id = ?')
          .bind(itemIdOrProdId, itemIdOrProdId, cartId),
        c.env.DB_ORDERS.prepare("UPDATE carts SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").bind(cartId),
      ]);
      const updatedCart = await buildEnrichedDbCart(c.env, session.sub);
      await Promise.all([
        enqueueLiveWhatsAppActivity(c.env, {
          eventType: 'REMOVED_FROM_CART',
          orderId: cartId,
          orderNumber: 'CART-UPDATE',
          customerId: session.sub,
          customerName: session.name,
          messageText: `Hi ${session.name}, an item was removed from your VKSHOP cart. Remaining items: ${updatedCart.items.length}.`,
        }),
        publishRealtimeEvent(c.env, `customer:${session.sub}`, 'CART_UPDATED', { cartId, action: 'REMOVED' }),
      ]);
      return c.json(okEnvelope({ removed: true, cart: updatedCart }, c.get('requestId')));
    }

    const q = Math.min(50, Math.max(1, Math.round(Number(quantity))));
    await c.env.DB_ORDERS.batch([
      c.env.DB_ORDERS.prepare('UPDATE cart_items SET quantity = ? WHERE (id = ? OR product_id = ?) AND cart_id = ?')
        .bind(q, itemIdOrProdId, itemIdOrProdId, cartId),
      c.env.DB_ORDERS.prepare("UPDATE carts SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").bind(cartId),
    ]);
    const updatedCart = await buildEnrichedDbCart(c.env, session.sub);
    await Promise.all([
      enqueueLiveWhatsAppActivity(c.env, {
        eventType: 'UPDATED_CART',
        orderId: cartId,
        orderNumber: 'CART-UPDATE',
        customerId: session.sub,
        customerName: session.name,
        messageText: `Hi ${session.name}, your VKSHOP cart item quantity was updated to ${q} and synced across your devices.`,
      }),
      publishRealtimeEvent(c.env, `customer:${session.sub}`, 'CART_UPDATED', { cartId, action: 'UPDATED', quantity: q }),
    ]);
    return c.json(okEnvelope({ updated: true, quantity: q, cart: updatedCart }, c.get('requestId')));
  });

  app.post('/cart/merge', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Sign in required.', 401, 'UNAUTHORIZED');
    const body = cartMergeSchema.parse(await c.req.json());
    const cartId = await getOrCreateCartId(c.env.DB_ORDERS, session.sub);

    for (const item of body.items) {
      const existing = await c.env.DB_ORDERS.prepare(
        'SELECT id, quantity FROM cart_items WHERE cart_id = ? AND product_id = ? AND IFNULL(variant_id, \'\') = ?'
      )
        .bind(cartId, item.productId, item.variantId ?? '')
        .first<{ id: string; quantity: number }>();
      if (existing) {
        await c.env.DB_ORDERS.prepare('UPDATE cart_items SET quantity = ? WHERE id = ?')
          .bind(Math.min(50, Math.max(existing.quantity, item.quantity)), existing.id)
          .run();
      } else {
        await c.env.DB_ORDERS.prepare(
          'INSERT INTO cart_items (id, cart_id, product_id, variant_id, quantity) VALUES (?, ?, ?, ?, ?)'
        )
          .bind(`ci_${crypto.randomUUID()}`, cartId, item.productId, item.variantId ?? null, item.quantity)
          .run();
      }
    }
    await c.env.DB_ORDERS.prepare("UPDATE carts SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?")
      .bind(cartId)
      .run();
    const updatedCart = await buildEnrichedDbCart(c.env, session.sub);
    await publishRealtimeEvent(c.env, `customer:${session.sub}`, 'CART_UPDATED', { cartId, action: 'MERGED' });
    return c.json(okEnvelope(updatedCart, c.get('requestId')));
  });

  app.delete('/cart/items/:id', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Sign in required.', 401, 'UNAUTHORIZED');
    const cartId = await getOrCreateCartId(c.env.DB_ORDERS, session.sub);
    const idOrProd = c.req.param('id');
    await c.env.DB_ORDERS.batch([
      c.env.DB_ORDERS.prepare('DELETE FROM cart_items WHERE (id = ? OR product_id = ?) AND cart_id = ?')
        .bind(idOrProd, idOrProd, cartId),
      c.env.DB_ORDERS.prepare("UPDATE carts SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").bind(cartId),
    ]);
    const updatedCart = await buildEnrichedDbCart(c.env, session.sub);
    await Promise.all([
      enqueueLiveWhatsAppActivity(c.env, {
        eventType: 'REMOVED_FROM_CART',
        orderId: cartId,
        orderNumber: 'CART-REMOVE',
        customerId: session.sub,
        customerName: session.name,
        messageText: `Hi ${session.name}, item removed from your VKSHOP cart. Items in cart: ${updatedCart.items.length}.`,
      }),
      publishRealtimeEvent(c.env, `customer:${session.sub}`, 'CART_UPDATED', { cartId, action: 'REMOVED' }),
    ]);
    return c.json(okEnvelope({ removed: true, cart: updatedCart }, c.get('requestId')));
  });

  app.delete('/cart', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Sign in required.', 401, 'UNAUTHORIZED');
    const cartId = await getOrCreateCartId(c.env.DB_ORDERS, session.sub);
    await c.env.DB_ORDERS.batch([
      c.env.DB_ORDERS.prepare('DELETE FROM cart_items WHERE cart_id = ?').bind(cartId),
      c.env.DB_ORDERS.prepare("UPDATE carts SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").bind(cartId),
    ]);
    await publishRealtimeEvent(c.env, `customer:${session.sub}`, 'CART_UPDATED', { cartId, action: 'CLEARED' });
    return c.json(okEnvelope({ cleared: true }, c.get('requestId')));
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
          door_no?: string;
          street?: string;
          village_city?: string;
          post_name?: string;
          taluk_name?: string;
          district?: string;
          landmark?: string;
          contact_number?: string;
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
        doorNo: addr.door_no ?? undefined,
        street: addr.street ?? undefined,
        villageCity: addr.village_city || addr.city,
        postName: addr.post_name ?? undefined,
        talukName: addr.taluk_name ?? undefined,
        district: addr.district || addr.city,
        landmark: addr.landmark ?? addr.line2 ?? undefined,
        contactNumber: addr.contact_number || addr.phone,
        isDefault: false,
      };
    } else if (shippingAddress && body.saveAddress && !body.addressId) {
      // Save new address entered at checkout into customer_addresses for future orders & devices
      const countRow = await c.env.DB_CUSTOMERS.prepare(
        'SELECT COUNT(*) AS cnt FROM customer_addresses WHERE customer_id = ?'
      )
        .bind(session.sub)
        .first<{ cnt: number }>();
      const makeDefault = Boolean(shippingAddress.isDefault) || (countRow?.cnt ?? 0) === 0;
      if (makeDefault) {
        await c.env.DB_CUSTOMERS.prepare('UPDATE customer_addresses SET is_default = 0 WHERE customer_id = ?')
          .bind(session.sub)
          .run();
      }
      await c.env.DB_CUSTOMERS.prepare(
        `INSERT INTO customer_addresses
         (id, customer_id, label, recipient_name, phone, line1, line2, city, state, postal_code, is_default,
          door_no, street, village_city, post_name, taluk_name, district, landmark, contact_number)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          `addr_${crypto.randomUUID()}`,
          session.sub,
          shippingAddress.label || 'Home',
          shippingAddress.recipientName,
          shippingAddress.phone,
          shippingAddress.line1,
          shippingAddress.line2 ?? null,
          shippingAddress.city,
          shippingAddress.state,
          shippingAddress.postalCode,
          makeDefault ? 1 : 0,
          shippingAddress.doorNo ?? '',
          shippingAddress.street ?? '',
          shippingAddress.villageCity ?? shippingAddress.city,
          shippingAddress.postName ?? '',
          shippingAddress.talukName ?? '',
          shippingAddress.district ?? shippingAddress.city,
          shippingAddress.landmark ?? shippingAddress.line2 ?? '',
          shippingAddress.contactNumber ?? shippingAddress.phone
        )
        .run();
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

    // Dynamic Admin Reward Settings + Wallet & Reward Points Deductions
    const rewSetRow = await c.env.DB_CONTROL.prepare(
      "SELECT setting_value_json FROM system_settings WHERE setting_key = 'reward_settings'"
    ).first<{ setting_value_json: string }>();
    const rewardSettings = rewSetRow?.setting_value_json
      ? (JSON.parse(rewSetRow.setting_value_json) as {
          enableRewards?: boolean;
          pointsPer100Inr?: number;
          pointValuePaise?: number;
          maxRedeemPercent?: number;
          minOrderForRewardsPaise?: number;
        })
      : { enableRewards: true, pointsPer100Inr: 1, pointValuePaise: 100, maxRedeemPercent: 100, minOrderForRewardsPaise: 0 };

    let remainingPayablePaise = pricing.totalPaise;
    let walletDeductionPaise = 0;
    let rewardPointsUsed = 0;

    if ((body.useWallet || body.paymentMethod === 'wallet_points') && remainingPayablePaise > 0) {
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

    if ((body.useRewardPoints || body.paymentMethod === 'wallet_points') && remainingPayablePaise > 0 && rewardSettings.enableRewards !== false) {
      const minOrd = Number(rewardSettings.minOrderForRewardsPaise ?? 0);
      if (pricing.totalPaise < minOrd) {
        if (body.useRewardPoints && body.paymentMethod !== 'wallet_points') {
          // Minimum order not met for points redemption; skip points
        }
      } else {
        const pointValuePaise = Math.max(10, Number(rewardSettings.pointValuePaise ?? 100));
        const maxPct = Math.min(100, Math.max(1, Number(rewardSettings.maxRedeemPercent ?? 100)));
        const maxRedeemPaise = Math.floor((remainingPayablePaise * maxPct) / 100);
        const rRows = await c.env.DB_CUSTOMERS.prepare(
          'SELECT points, tx_type FROM reward_points WHERE customer_id = ?'
        )
          .bind(session.sub)
          .all<{ points: number; tx_type: 'credit' | 'debit' }>();
        const pts = Math.max(
          0,
          (rRows.results ?? []).reduce((s, r) => (r.tx_type === 'credit' ? s + r.points : s - r.points), 0)
        );
        const ptsUsed = Math.min(pts, Math.floor(maxRedeemPaise / pointValuePaise));
        rewardPointsUsed = ptsUsed;
        remainingPayablePaise -= ptsUsed * pointValuePaise;
      }
    }

    if (body.paymentMethod === 'wallet_points' && remainingPayablePaise > 0) {
      throw new AppError(
        `Insufficient Wallet / Reward Points balance. Remaining ${formatINR(remainingPayablePaise)} must be paid via Direct UPI or COD.`,
        400,
        'INSUFFICIENT_WALLET_OR_POINTS'
      );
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
        // Credit seller & award purchase reward points according to Admin reward_settings
        await creditSellerForOrder(c.env, orderId);
        const ptsRate = Math.max(0, Number(rewardSettings.pointsPer100Inr ?? 1));
        const earned = rewardSettings.enableRewards !== false ? Math.floor((pricing.subtotalPaise / 10000) * ptsRate) : 0;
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
      await enqueueLiveWhatsAppActivity(c.env, {
        eventType: 'ORDER_PLACED',
        orderId,
        orderNumber,
        customerId: session.sub,
        customerName: session.name,
        customerPhone: waPhone,
        sellerId: primarySellerId,
        messageText: waText,
        metadata: { totalPaise: pricing.totalPaise, paymentMethod: body.paymentMethod, trackingNumber },
        notifyAdminBell: {
          title: 'New Order Received',
          message: `Order ${orderNumber} (${formatINR(pricing.totalPaise)}) placed by ${session.name}`,
          notifType: 'order_created',
        },
      });

      await enqueueOutboxEvent(c.env.DB_ORDERS, {
        aggregateType: 'order',
        aggregateId: orderId,
        eventType: 'ORDER_CREATED',
        payload: { orderId, orderNumber, totalPaise: pricing.totalPaise, paymentMethod: body.paymentMethod },
      });

      // Clear DB cart items for customer & notify all connected customer devices live
      const cartRow = await c.env.DB_ORDERS.prepare('SELECT id FROM carts WHERE customer_id = ?')
        .bind(session.sub)
        .first<{ id: string }>();
      if (cartRow) {
        await c.env.DB_ORDERS.batch([
          c.env.DB_ORDERS.prepare('DELETE FROM cart_items WHERE cart_id = ?').bind(cartRow.id),
          c.env.DB_ORDERS.prepare("UPDATE carts SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").bind(cartRow.id),
        ]);
      }
      let execCtx: { waitUntil?: (p: Promise<unknown>) => void } | null = null;
      try {
        execCtx = c.executionCtx;
      } catch {
        execCtx = null;
      }
      await Promise.all([
        scheduleCatalogSync(c.env, execCtx),
        publishRealtimeEvent(c.env, `customer:${session.sub}`, 'CART_UPDATED', { action: 'CHECKOUT_CLEARED' }),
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
      `SELECT o.*,
              pv.decision_reason AS payment_rejection_reason,
              pv.verification_status AS payment_verification_status,
              (SELECT rr.status FROM return_requests rr WHERE rr.order_id = o.id ORDER BY rr.created_at DESC LIMIT 1) AS return_status,
              (SELECT rr.reason FROM return_requests rr WHERE rr.order_id = o.id ORDER BY rr.created_at DESC LIMIT 1) AS return_reason,
              (SELECT rr.admin_note FROM return_requests rr WHERE rr.order_id = o.id ORDER BY rr.created_at DESC LIMIT 1) AS return_admin_note,
              (SELECT osh.note FROM order_status_history osh WHERE osh.order_id = o.id ORDER BY osh.created_at DESC LIMIT 1) AS latest_status_note
       FROM orders o
       LEFT JOIN payment_verifications pv ON pv.order_id = o.id
       WHERE o.customer_id = ? AND o.payment_channel != 'wallet_topup'
       ORDER BY o.created_at DESC LIMIT 50`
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

    const [items, history, payments, verifRow, returnRows] = await Promise.all([
      c.env.DB_ORDERS.prepare('SELECT * FROM order_items WHERE order_id = ?').bind(order.id).all(),
      c.env.DB_ORDERS.prepare('SELECT * FROM order_status_history WHERE order_id = ? ORDER BY created_at ASC').bind(order.id).all(),
      c.env.DB_ORDERS.prepare('SELECT id, provider, amount_paise, status, upi_uri, expires_at, created_at FROM payments WHERE order_id = ?').bind(order.id).all(),
      c.env.DB_ORDERS.prepare('SELECT id, utr_number, verification_status, verifier_name, decision_reason, submitted_at, verified_at FROM payment_verifications WHERE order_id = ?')
        .bind(order.id)
        .first<Record<string, unknown>>(),
      c.env.DB_ORDERS.prepare('SELECT * FROM return_requests WHERE order_id = ? ORDER BY created_at DESC').bind(order.id).all(),
    ]);

    return c.json(
      okEnvelope(
        {
          order: {
            ...order,
            payment_rejection_reason: verifRow?.decision_reason ?? null,
            payment_verification_status: verifRow?.verification_status ?? null,
          },
          items: items.results ?? [],
          history: history.results ?? [],
          payments: payments.results ?? [],
          verification: verifRow,
          returnRequests: returnRows.results ?? [],
        },
        c.get('requestId')
      )
    );
  });

  app.post('/orders/:id/cancel', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Authentication required.', 401, 'UNAUTHORIZED');
    const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
    const reason = body.reason?.trim() || 'Cancelled by requester';
    const order = await c.env.DB_ORDERS.prepare('SELECT * FROM orders WHERE id = ?')
      .bind(c.req.param('id'))
      .first<{ id: string; order_number: string; customer_id: string; customer_name: string; seller_id: string | null; order_status: string }>();
    if (!order) throw new AppError('Order not found.', 404, 'ORDER_NOT_FOUND');
    if (order.customer_id !== session.sub && !hasPermission(session.role, 'orders:update')) {
      throw new AppError('Forbidden.', 403, 'FORBIDDEN');
    }
    if (!['CREATED', 'PAYMENT_PENDING', 'CONFIRMED'].includes(order.order_status)) {
      throw new AppError('Order can no longer be cancelled after packing/shipping.', 409, 'CANNOT_CANCEL');
    }

    await c.env.DB_ORDERS.batch([
      c.env.DB_ORDERS.prepare(
        `UPDATE orders SET order_status = 'CANCELLED', delivery_stage = 'Cancelled', seller_decision_reason = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
      ).bind(reason, order.id),
      c.env.DB_ORDERS.prepare(
        `INSERT INTO order_status_history (id, order_id, from_status, to_status, changed_by, note)
         VALUES (?, ?, ?, 'CANCELLED', ?, ?)`
      ).bind(`osh_${crypto.randomUUID()}`, order.id, order.order_status, session.sub, reason),
    ]);
    await releaseInventoryReservation({ db: c.env.DB_INVENTORY, orderId: order.id });
    await reverseSellerCreditForOrder(c.env, order.id);
    await Promise.all([
      scheduleCatalogSync(c.env),
      enqueueLiveWhatsAppActivity(c.env, {
        eventType: 'CANCELLED',
        orderId: order.id,
        orderNumber: order.order_number,
        customerId: order.customer_id,
        customerName: order.customer_name,
        sellerId: order.seller_id,
        messageText: `VKSHOP Alert: Order ${order.order_number} has been CANCELLED. Reason: ${reason}`,
        metadata: { reason },
      }),
      publishRealtimeEvent(c.env, `customer:${order.customer_id}`, 'ORDER_STATUS_UPDATED', {
        orderId: order.id,
        status: 'CANCELLED',
        reason,
      }),
    ]);
    return c.json(okEnvelope({ cancelled: true, orderId: order.id, reason }, c.get('requestId')));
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
    const order = await c.env.DB_ORDERS.prepare('SELECT id, order_number, customer_id, customer_name, seller_id FROM orders WHERE id = ?')
      .bind(orderId)
      .first<{ id: string; order_number: string; customer_id: string; customer_name: string; seller_id: string | null }>();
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
      c.env.DB_ORDERS.prepare("UPDATE orders SET delivery_stage = 'Return Requested', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").bind(order.id),
      c.env.DB_ORDERS.prepare(
        `INSERT INTO order_status_history (id, order_id, from_status, to_status, changed_by, note)
         VALUES (?, ?, 'DELIVERED', 'RETURN_REQUESTED', ?, ?)`
      ).bind(`osh_${crypto.randomUUID()}`, order.id, session.sub, `Return requested: ${reason.trim()}`),
    ]);
    await Promise.all([
      enqueueLiveWhatsAppActivity(c.env, {
        eventType: 'RETURN_REQUESTED',
        orderId: order.id,
        orderNumber: order.order_number,
        customerId: order.customer_id,
        customerName: order.customer_name,
        sellerId: order.seller_id,
        messageText: `VKSHOP Return Requested for order ${order.order_number}. Reason: ${reason.trim()}.`,
        metadata: { returnId: retId, reason: reason.trim() },
        notifyAdminBell: {
          title: 'New Return Request',
          message: `Order ${order.order_number} return requested: ${reason.trim()}`,
          notifType: 'return_requested',
        },
      }),
      publishRealtimeEvent(c.env, 'admin:all', 'RETURN_REQUESTED', { orderId: order.id, returnId: retId }),
      publishRealtimeEvent(c.env, `customer:${order.customer_id}`, 'ORDER_STATUS_UPDATED', { orderId: order.id, status: 'RETURN_REQUESTED' }),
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
    const [itemsRes, storeRow, verifRow, historyRes, returnRes] = await Promise.all([
      c.env.DB_ORDERS.prepare('SELECT * FROM order_items WHERE order_id = ?').bind(order.id).all(),
      c.env.DB_CONTROL.prepare('SELECT id, store_name, store_address, store_contact FROM store_profiles WHERE id = ?')
        .bind(String(order.seller_id || 'store-vkshop-official'))
        .first<Record<string, unknown>>(),
      c.env.DB_ORDERS.prepare('SELECT utr_number, verification_status, decision_reason FROM payment_verifications WHERE order_id = ?').bind(order.id).first(),
      c.env.DB_ORDERS.prepare('SELECT * FROM order_status_history WHERE order_id = ? ORDER BY created_at ASC').bind(order.id).all(),
      c.env.DB_ORDERS.prepare('SELECT * FROM return_requests WHERE order_id = ? ORDER BY created_at DESC').bind(order.id).all(),
    ]);
    const format = (c.req.query('format') || 'pdf').toLowerCase();
    const orderNum = String(order.order_number || order.id);
    const input = {
      order,
      items: itemsRes.results ?? [],
      store: storeRow,
      verification: verifRow,
      history: historyRes.results ?? [],
      returnRequests: returnRes.results ?? [],
    };
    if (format === 'html') {
      const html = buildOrderInvoiceHtml(input);
      return new Response(html, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'private, no-store, no-cache',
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
        'Cache-Control': 'private, no-store, no-cache',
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
    const allowed = ['CONFIRMED', 'PACKED', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED', 'REFUNDED'];
    if (!allowed.includes(body.status)) {
      throw new AppError('Invalid order status.', 400, 'INVALID_STATUS');
    }
    const order = await c.env.DB_ORDERS.prepare(
      'SELECT id, order_number, customer_id, customer_name, seller_id, tracking_number, order_status, payment_status, payment_channel, admin_verified_status FROM orders WHERE id = ?'
    )
      .bind(c.req.param('id'))
      .first<{
        id: string;
        order_number: string;
        customer_id: string;
        customer_name: string;
        seller_id: string | null;
        tracking_number: string | null;
        order_status: string;
        payment_status: string;
        payment_channel: string;
        admin_verified_status: string;
      }>();
    if (!order) throw new AppError('Order not found.', 404, 'ORDER_NOT_FOUND');

    const isCodVerified = order.payment_channel === 'cod' && order.admin_verified_status === 'APPROVED';
    if (['CONFIRMED', 'PACKED', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED'].includes(body.status) && order.payment_status !== 'PAID' && !isCodVerified) {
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
      OUT_FOR_DELIVERY: 'Out For Delivery',
      DELIVERED: 'Delivered',
      CANCELLED: 'Cancelled',
      REFUNDED: 'Refunded',
    };
    const dbStatus = body.status === 'OUT_FOR_DELIVERY' ? 'SHIPPED' : body.status;
    const markCodPaid = body.status === 'DELIVERED' && order.payment_channel === 'cod';
    const stmts: D1PreparedStatement[] = [
      c.env.DB_ORDERS.prepare(
        `UPDATE orders
         SET order_status = ?, delivery_stage = ?,
             seller_decision_reason = CASE WHEN ? = 'CANCELLED' AND ? IS NOT NULL THEN ? ELSE seller_decision_reason END,
             payment_status = CASE WHEN ? = 1 THEN 'PAID' ELSE payment_status END,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?`
      ).bind(dbStatus, stageMap[body.status] ?? body.status, body.status, body.note ?? null, body.note ?? null, markCodPaid ? 1 : 0, order.id),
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

    const statusMsg =
      body.status === 'CANCELLED' || body.status === 'REFUNDED'
        ? `VKSHOP Update: Order ${order.order_number} is ${stageMap[body.status]}.${body.note ? ` Reason: ${body.note}` : ''}`
        : `VKSHOP Live Update: Order ${order.order_number} is now ${stageMap[body.status]}! Tracking: ${order.tracking_number || 'Pending'}${body.note ? ` (${body.note})` : ''}`;

    await Promise.all([
      enqueueLiveWhatsAppActivity(c.env, {
        eventType: body.status,
        orderId: order.id,
        orderNumber: order.order_number,
        customerId: order.customer_id,
        customerName: order.customer_name,
        sellerId: order.seller_id,
        messageText: statusMsg,
        metadata: { status: body.status, reason: body.note ?? null },
      }),
      publishRealtimeEvent(c.env, `customer:${order.customer_id}`, 'ORDER_STATUS_UPDATED', {
        orderId: order.id,
        status: dbStatus,
        stage: stageMap[body.status],
        reason: body.note ?? null,
      }),
    ]);

    return c.json(okEnvelope({ orderId: order.id, status: dbStatus, stage: stageMap[body.status] }, c.get('requestId')));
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
