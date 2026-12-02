import { hashPassword, sha256Hex, signSessionToken } from '@vkshop/auth';
import { AppError, calculateCommissionDuePaise, okEnvelope } from '@vkshop/shared';
import { Hono } from 'hono';
import { syncCatalogToR2Snapshot } from '../../catalog-service/src/r2-catalog.ts';
import type { GatewayVariables, VkshopEnv } from '../../gateway/src/env.ts';
import { publishRealtimeEvent } from '../../notification-service/src/index.ts';
import { resolveSessionSecret } from '../../gateway/src/session-secret.ts';
import { createStorageRouter } from '../../storage-service/src/index.ts';

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

async function uploadKycAsset(
  env: VkshopEnv,
  file: File,
  requesterId: string,
  entityId: string,
  label: string
): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength === 0 || bytes.byteLength > 10 * 1024 * 1024) {
    throw new AppError(`Invalid file size for ${label}. Max 10MB allowed.`, 400, 'INVALID_FILE');
  }
  const mime = file.type || 'image/jpeg';
  const router = createStorageRouter(env);
  const res = await router.uploadBytesWithFailover({
    requesterId,
    category: 'customer_upload',
    entityType: 'seller_kyc',
    entityId,
    mimeType: mime,
    bytes,
  });
  return res.objectId;
}

export function createSellerRoutes() {
  const app = new Hono<{ Bindings: VkshopEnv; Variables: GatewayVariables }>();

  // Seller Registration with full VKShop KYC (JSON or Multipart FormData)
  app.post('/sellers/register', async (c) => {
    const contentType = c.req.header('Content-Type') ?? '';
    let ownerName = '';
    let ownerUsername = '';
    let ownerEmail = '';
    let password = '';
    let storeName = '';
    let storeAddress = '';
    let storeContact = '';
    let upiId = '';
    let aadhaarNumber = '';
    let agreed = false;
    let aadhaarFrontKey = '';
    let aadhaarBackKey = '';
    let photoKey = '';
    let signatureKey = '';
    let qrCodeKey: string | null = null;
    const storeId = `str_${crypto.randomUUID()}`;

    if (contentType.includes('multipart/form-data')) {
      const form = await c.req.formData();
      ownerUsername = String(form.get('username') || '').trim();
      ownerName = String(form.get('ownerName') || form.get('storeName') || ownerUsername).trim();
      ownerEmail = String(form.get('email') || '').trim().toLowerCase();
      password = String(form.get('password') || '');
      storeName = String(form.get('storeName') || ownerUsername || ownerName).trim();
      storeAddress = String(form.get('storeAddress') || '').trim();
      storeContact = String(form.get('storeContact') || form.get('store_contact') || '').trim();
      upiId = String(form.get('upiId') || form.get('upi_id') || '').trim();
      aadhaarNumber = String(form.get('aadhaarNumber') || form.get('aadhaar_number') || '').trim();
      const agreedVal = form.get('agreedToTerms') ?? form.get('agreed');
      agreed = agreedVal === 'true' || agreedVal === 'on' || agreedVal === '1';

      const fFront = form.get('aadhaar_front');
      const fBack = form.get('aadhaar_back');
      const fPhoto = form.get('photo');
      const fSign = form.get('signature');
      const fQr = form.get('qr_code');

      if (!(fFront instanceof File) || !(fBack instanceof File) || !(fPhoto instanceof File) || !(fSign instanceof File)) {
        throw new AppError('Aadhaar Front, Aadhaar Back, Photo, and Signature uploads are required.', 400, 'MISSING_KYC_DOCS');
      }

      aadhaarFrontKey = await uploadKycAsset(c.env, fFront, storeId, storeId, 'Aadhaar Front');
      aadhaarBackKey = await uploadKycAsset(c.env, fBack, storeId, storeId, 'Aadhaar Back');
      photoKey = await uploadKycAsset(c.env, fPhoto, storeId, storeId, 'Seller Photo');
      signatureKey = await uploadKycAsset(c.env, fSign, storeId, storeId, 'Seller Signature');
      if (fQr instanceof File && fQr.size > 0) {
        qrCodeKey = await uploadKycAsset(c.env, fQr, storeId, storeId, 'Payment QR');
      }
    } else {
      const body = (await c.req.json()) as Record<string, unknown>;
      ownerUsername = String(body.username || body.ownerUsername || '').trim();
      ownerName = String(body.ownerName || ownerUsername).trim();
      ownerEmail = String(body.email || '').trim().toLowerCase();
      password = String(body.password || '');
      storeName = String(body.storeName || `${ownerUsername} Store`).trim();
      storeAddress = String(body.storeAddress || '').trim();
      storeContact = String(body.storeContact || '').trim();
      upiId = String(body.upiId || '').trim();
      aadhaarNumber = String(body.aadhaarNumber || '').trim();
      agreed = Boolean(body.agreedToTerms);
      aadhaarFrontKey = String(body.aadhaarFrontKey || '').trim();
      aadhaarBackKey = String(body.aadhaarBackKey || '').trim();
      photoKey = String(body.photoKey || '').trim();
      signatureKey = String(body.signatureKey || '').trim();
      qrCodeKey = body.qrCodeKey ? String(body.qrCodeKey).trim() : null;
    }

    if (!ownerUsername || !ownerEmail || password.length < 6 || !storeContact || !upiId || !aadhaarNumber || !agreed) {
      throw new AppError(
        'All mandatory Seller KYC fields, UPI ID, 12-digit Aadhaar, and Legal Agreement acceptance are required.',
        400,
        'INVALID_SELLER_REGISTRATION'
      );
    }

    const dupStore = await c.env.DB_CONTROL.prepare(
      'SELECT id FROM store_profiles WHERE owner_email = ? OR owner_username = ? OR store_name = ?'
    )
      .bind(ownerEmail, ownerUsername, storeName)
      .first();
    if (dupStore) {
      throw new AppError('Seller email, username, or store name already exists.', 409, 'SELLER_EXISTS');
    }

    const { hash, salt } = await hashPassword(password);
    const notifId = `notif_${crypto.randomUUID()}`;
    await c.env.DB_CONTROL.batch([
      c.env.DB_CONTROL.prepare(
        `INSERT INTO store_profiles (
          id, owner_email, owner_username, owner_name, password_hash, password_salt, store_name,
          aadhaar_number, aadhaar_front_key, aadhaar_back_key, photo_key, signature_key, agreed_to_terms,
          store_address, store_contact, upi_id, qr_code_key, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 'Pending')`
      ).bind(
        storeId,
        ownerEmail,
        ownerUsername,
        ownerName,
        hash,
        salt,
        storeName,
        aadhaarNumber,
        aadhaarFrontKey || 'kyc/pending-front',
        aadhaarBackKey || 'kyc/pending-back',
        photoKey || 'kyc/pending-photo',
        signatureKey || 'kyc/pending-sign',
        storeAddress,
        storeContact,
        upiId,
        qrCodeKey
      ),
      c.env.DB_CONTROL.prepare(
        `INSERT INTO admin_notifications (id, title, message, notif_type, related_id)
         VALUES (?, ?, ?, 'seller_registered', ?)`
      ).bind(notifId, 'New Seller Application', `${storeName} (${ownerEmail}) applied for Seller verification.`, storeId),
    ]);

    await publishRealtimeEvent(c.env, 'admin:all', 'SELLER_APPLIED', { storeId, storeName, ownerEmail });

    const sessionId = `ssess_${crypto.randomUUID()}`;
    const token = await signSessionToken(
      {
        sub: storeId,
        sid: sessionId,
        email: ownerEmail,
        name: storeName,
        role: 'seller',
        kind: 'seller',
        storeId,
        exp: Date.now() + 12 * 3600 * 1000,
      },
      await resolveSessionSecret(c.env)
    );
    await c.env.DB_CONTROL.prepare(
      `INSERT INTO portal_sessions (id, actor_id, actor_kind, token_hash, device_label, ip_address, expires_at)
       VALUES (?, ?, 'seller', ?, ?, ?, ?)`
    )
      .bind(
        sessionId,
        storeId,
        await sha256Hex(token),
        c.req.header('User-Agent') ?? 'Browser',
        c.req.header('CF-Connecting-IP') ?? null,
        new Date(Date.now() + 12 * 3600 * 1000).toISOString()
      )
      .run();

    return c.json(
      okEnvelope(
        {
          storeId,
          storeName,
          status: 'Pending',
          message: 'Seller application submitted! Awaiting Super Admin KYC approval.',
          token,
        },
        c.get('requestId')
      ),
      201
    );
  });

  // Public Stores Directory & Single Store Showcase (from DB_CONTROL + R2 Catalog)
  app.get('/stores', async (c) => {
    const stores = await c.env.DB_CONTROL.prepare(
      `SELECT id, store_name, description, logo_key, banner_key, store_address, status, created_at
       FROM store_profiles WHERE status = 'Approved' AND is_active = 1 ORDER BY created_at DESC`
    ).all();
    return c.json(okEnvelope({ stores: stores.results ?? [] }, c.get('requestId')));
  });

  app.get('/stores/:id', async (c) => {
    const store = await c.env.DB_CONTROL.prepare(
      `SELECT id, store_name, description, logo_key, banner_key, store_address, store_contact, status, created_at
       FROM store_profiles WHERE id = ? AND status = 'Approved'`
    )
      .bind(c.req.param('id'))
      .first();
    if (!store) throw new AppError('Seller store not found.', 404, 'STORE_NOT_FOUND');
    const prods = await c.env.DB_CATALOG.prepare(
      'SELECT * FROM products WHERE seller_id = ? AND is_active = 1 ORDER BY created_at DESC'
    )
      .bind(c.req.param('id'))
      .all();
    return c.json(okEnvelope({ store, products: prods.results ?? [] }, c.get('requestId')));
  });

  // Helper to verify approved seller
  const requireApprovedSeller = async (c: { get: (k: 'session') => GatewayVariables['session']; env: VkshopEnv }) => {
    const session = c.get('session');
    if (!session || (session.role !== 'seller' && session.role !== 'admin' && session.role !== 'super_admin')) {
      throw new AppError('Seller authentication required.', 403, 'FORBIDDEN');
    }
    const storeId = session.storeId || (session.role === 'seller' ? session.sub : 'store-vkshop-official');
    const store = await c.env.DB_CONTROL.prepare('SELECT * FROM store_profiles WHERE id = ?')
      .bind(storeId)
      .first<Record<string, unknown>>();
    if (!store) throw new AppError('Store profile not found.', 404, 'STORE_NOT_FOUND');
    return { session, store };
  };

  // Seller Dashboard Overview + Store Performance + Weekly Chart
  app.get('/seller/dashboard', async (c) => {
    const { store } = await requireApprovedSeller(c);
    const storeId = String(store.id);
    const weekOffset = Math.max(0, Number(c.req.query('weekOffset') || 0));

    const [productsRes, ordersRes, returnsRes, reviewsRes, questionsRes, noticesRes, verifiersRes, commRes, reportsRes] =
      await Promise.all([
        c.env.DB_CATALOG.prepare('SELECT * FROM products WHERE seller_id = ? ORDER BY created_at DESC').bind(storeId).all(),
        c.env.DB_ORDERS.prepare('SELECT * FROM orders WHERE seller_id = ? ORDER BY created_at DESC LIMIT 100').bind(storeId).all(),
        c.env.DB_ORDERS.prepare('SELECT * FROM return_requests WHERE seller_id = ? ORDER BY created_at DESC').bind(storeId).all(),
        c.env.DB_CATALOG.prepare(
          `SELECT r.*, p.title_en AS product_title FROM product_reviews r
           JOIN products p ON p.id = r.product_id WHERE p.seller_id = ? ORDER BY r.created_at DESC LIMIT 50`
        ).bind(storeId).all(),
        c.env.DB_CATALOG.prepare(
          `SELECT q.*, p.title_en AS product_title FROM product_questions q
           JOIN products p ON p.id = q.product_id WHERE p.seller_id = ? ORDER BY q.created_at DESC LIMIT 50`
        ).bind(storeId).all(),
        c.env.DB_CONTROL.prepare(
          'SELECT * FROM seller_notices WHERE seller_id IS NULL OR seller_id = ? ORDER BY created_at DESC LIMIT 20'
        ).bind(storeId).all(),
        c.env.DB_CONTROL.prepare(
          'SELECT id, username, email, name, is_suspended, is_active, created_at FROM seller_verifiers WHERE store_id = ? ORDER BY created_at DESC'
        ).bind(storeId).all(),
        c.env.DB_CONTROL.prepare(
          'SELECT * FROM commission_payments WHERE store_id = ? ORDER BY created_at DESC LIMIT 30'
        ).bind(storeId).all(),
        c.env.DB_CONTROL.prepare(
          'SELECT * FROM commission_reports WHERE store_id = ? ORDER BY created_at DESC LIMIT 30'
        ).bind(storeId).all(),
      ]);

    const products = productsRes.results ?? [];
    const orders = ordersRes.results ?? [];

    // Stock levels from DB_INVENTORY
    const invRes = await c.env.DB_INVENTORY.prepare(
      'SELECT product_id, COALESCE(SUM(available_qty), 0) AS qty FROM inventory GROUP BY product_id'
    ).all<{ product_id: string; qty: number }>();
    const stockMap = new Map((invRes.results ?? []).map((r) => [r.product_id, r.qty]));
    const productsWithStock = products.map((p) => ({
      ...p,
      availableStock: stockMap.get(String(p.id)) ?? 0,
    }));

    const commissionDuePaise = calculateCommissionDuePaise({
      total_sales_paise: Number(store.total_sales_paise ?? 0),
      sales_at_last_commission_paise: Number(store.sales_at_last_commission_paise ?? 0),
      commission_percentage: Number(store.commission_percentage ?? 10),
      commission_carryover_paise: Number(store.commission_carryover_paise ?? 0),
    });

    // Weekly sales bar data (Mon-Sun)
    const now = new Date();
    const dayOfWeek = (now.getUTCDay() + 6) % 7; // Mon=0..Sun=6
    const startOfWeek = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - dayOfWeek - weekOffset * 7));
    const labels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const weeklySalesPaise = [0, 0, 0, 0, 0, 0, 0];
    for (const o of orders) {
      const st = String(o.order_status || '');
      if (['CANCELLED', 'REFUNDED'].includes(st)) continue;
      const dt = new Date(String(o.created_at));
      const diffDays = Math.floor((dt.getTime() - startOfWeek.getTime()) / 86400000);
      if (diffDays >= 0 && diffDays < 7) {
        weeklySalesPaise[diffDays] += Number(o.total_paise ?? 0);
      }
    }

    const adminUpiRow = await c.env.DB_CONTROL.prepare(
      "SELECT public_config_json FROM payment_provider_configs WHERE provider = 'direct_upi'"
    ).first<{ public_config_json: string }>();
    const adminUpiConfig = adminUpiRow ? (JSON.parse(adminUpiRow.public_config_json) as { upiId?: string }) : { upiId: 'vkshop@upi' };

    return c.json(
      okEnvelope(
        {
          store: { ...store, commissionDuePaise },
          stats: {
            productCount: products.length,
            totalSalesPaise: Number(store.total_sales_paise ?? 0),
            balancePaise: Number(store.balance_paise ?? 0),
            ordersCount: orders.length,
            totalViews: products.reduce((s, p) => s + Number(p.views_count ?? 0), 0),
            totalClicks: products.reduce((s, p) => s + Number(p.clicks_count ?? 0), 0),
            commissionDuePaise,
          },
          weeklyChart: {
            labels,
            dataPaise: weeklySalesPaise,
            weekStart: startOfWeek.toISOString().slice(0, 10),
          },
          adminUpiId: adminUpiConfig.upiId || 'vkshop@upi',
          products: productsWithStock,
          orders,
          returns: returnsRes.results ?? [],
          reviews: reviewsRes.results ?? [],
          questions: questionsRes.results ?? [],
          notices: noticesRes.results ?? [],
          verifiers: verifiersRes.results ?? [],
          commissionPayments: commRes.results ?? [],
          commissionReports: reportsRes.results ?? [],
        },
        c.get('requestId')
      )
    );
  });

  // Update Seller Store Settings
  app.put('/seller/store', async (c) => {
    const { store } = await requireApprovedSeller(c);
    const body = (await c.req.json()) as {
      storeName?: string;
      description?: string;
      storeAddress?: string;
      storeContact?: string;
      upiId?: string;
      logoKey?: string;
      bannerKey?: string;
    };
    await c.env.DB_CONTROL.prepare(
      `UPDATE store_profiles SET
        store_name = COALESCE(?, store_name),
        description = COALESCE(?, description),
        store_address = COALESCE(?, store_address),
        store_contact = COALESCE(?, store_contact),
        upi_id = COALESCE(?, upi_id),
        logo_key = COALESCE(?, logo_key),
        banner_key = COALESCE(?, banner_key),
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ?`
    )
      .bind(
        body.storeName?.trim() || null,
        body.description ?? null,
        body.storeAddress ?? null,
        body.storeContact ?? null,
        body.upiId ?? null,
        body.logoKey ?? null,
        body.bannerKey ?? null,
        store.id
      )
      .run();
    return c.json(okEnvelope({ updated: true }, c.get('requestId')));
  });

  // Seller Product Create / Edit / Stock / Delete (auto-syncs R2 JSON snapshot!)
  app.post('/seller/products', async (c) => {
    const { store } = await requireApprovedSeller(c);
    if (store.status !== 'Approved') {
      throw new AppError('Your seller account must be approved before adding products.', 403, 'SELLER_NOT_APPROVED');
    }
    const body = (await c.req.json()) as {
      categoryId: string;
      sku?: string;
      titleEn: string;
      titleTa?: string;
      brand?: string;
      descriptionEn: string;
      descriptionTa?: string;
      pricePaise: number;
      mrpPaise?: number;
      gstBps?: number;
      initialStock?: number;
      warranty?: string;
      deliveryDays?: number;
      isDigital?: boolean;
      barcode?: string;
      features?: string[];
      specifications?: Record<string, string>;
      availableCountries?: string[];
      availableStates?: string[];
      availableDistricts?: string[];
      availablePincodes?: string[];
      imageObjectId?: string;
      bucketId?: string;
      objectKey?: string;
      mimeType?: string;
    };

    const id = `prd_${crypto.randomUUID()}`;
    const sku = (body.sku || `VK-${Date.now().toString(36).toUpperCase()}`).trim();
    const slug = `${slugify(body.titleEn)}-${id.slice(4, 10)}`;
    const pricePaise = Math.max(100, Math.round(body.pricePaise));
    const mrpPaise = Math.max(pricePaise, Math.round(body.mrpPaise || pricePaise));

    await c.env.DB_CATALOG.prepare(
      `INSERT INTO products (
        id, category_id, sku, slug, title_en, title_ta, brand, description_en, description_ta,
        price_paise, mrp_paise, gst_bps, seller_id, seller_name, barcode, features_json, specifications_json,
        warranty, delivery_days, is_digital, available_countries_json, available_states_json, available_districts_json, available_pincodes_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        id,
        body.categoryId || 'cat-electronics',
        sku,
        slug,
        body.titleEn.trim(),
        (body.titleTa || body.titleEn).trim(),
        (body.brand || String(store.store_name)).trim(),
        body.descriptionEn.trim(),
        (body.descriptionTa || body.descriptionEn).trim(),
        pricePaise,
        mrpPaise,
        body.gstBps ?? 1800,
        store.id,
        store.store_name,
        body.barcode ?? sku,
        JSON.stringify(body.features ?? []),
        JSON.stringify(body.specifications ?? {}),
        body.warranty || '1 Year Warranty',
        body.deliveryDays ?? 4,
        body.isDigital ? 1 : 0,
        JSON.stringify(body.availableCountries ?? ['India']),
        JSON.stringify(body.availableStates ?? []),
        JSON.stringify(body.availableDistricts ?? []),
        JSON.stringify(body.availablePincodes ?? [])
      )
      .run();

    await c.env.DB_INVENTORY.prepare(
      `INSERT OR IGNORE INTO warehouses (id, code, name, city, state) VALUES ('wh-chennai-01', 'MAA-01', 'VKSHOP Chennai Hub', 'Chennai', 'Tamil Nadu')`
    ).run();
    await c.env.DB_INVENTORY.prepare(
      `INSERT INTO inventory (id, product_id, sku, warehouse_id, available_qty) VALUES (?, ?, ?, 'wh-chennai-01', ?)`
    )
      .bind(`inv_${crypto.randomUUID()}`, id, sku, Math.max(0, body.initialStock ?? 10))
      .run();

    if (body.imageObjectId && body.bucketId && body.objectKey) {
      await c.env.DB_CATALOG.prepare(
        `INSERT INTO product_media (id, product_id, storage_object_id, bucket_id, object_key, media_type, mime_type, is_primary)
         VALUES (?, ?, ?, ?, ?, 'image', ?, 1)`
      )
        .bind(`med_${crypto.randomUUID()}`, id, body.imageObjectId, body.bucketId, body.objectKey, body.mimeType || 'image/webp')
        .run();
    }

    await syncCatalogToR2Snapshot(c.env);
    return c.json(okEnvelope({ id, slug, sku }, c.get('requestId')), 201);
  });

  app.patch('/seller/products/:id/stock', async (c) => {
    const { store } = await requireApprovedSeller(c);
    const prodId = c.req.param('id');
    const prod = await c.env.DB_CATALOG.prepare('SELECT id, seller_id FROM products WHERE id = ?')
      .bind(prodId)
      .first<{ id: string; seller_id: string }>();
    if (!prod || prod.seller_id !== store.id) {
      throw new AppError('Product not found for your store.', 404, 'PRODUCT_NOT_FOUND');
    }
    const { availableQty } = (await c.req.json()) as { availableQty: number };
    await c.env.DB_INVENTORY.prepare('UPDATE inventory SET available_qty = ? WHERE product_id = ?')
      .bind(Math.max(0, Math.round(availableQty)), prodId)
      .run();
    await syncCatalogToR2Snapshot(c.env);
    return c.json(okEnvelope({ updated: true, availableQty }, c.get('requestId')));
  });

  app.delete('/seller/products/:id', async (c) => {
    const { store } = await requireApprovedSeller(c);
    const prodId = c.req.param('id');
    const res = await c.env.DB_CATALOG.prepare('UPDATE products SET is_active = 0 WHERE id = ? AND seller_id = ?')
      .bind(prodId, store.id)
      .run();
    if ((res.meta.changes ?? 0) === 0) throw new AppError('Product not found.', 404, 'NOT_FOUND');
    await syncCatalogToR2Snapshot(c.env);
    return c.json(okEnvelope({ deleted: true }, c.get('requestId')));
  });

  // Seller Order Stage Advancement
  app.post('/seller/orders/:id/stage', async (c) => {
    const { store, session } = await requireApprovedSeller(c);
    const orderId = c.req.param('id');
    const body = (await c.req.json()) as { stage: string; trackingNumber?: string; courierPartner?: string };
    const allowed = ['Confirmed', 'Packed', 'Shipped', 'Out For Delivery', 'Delivered'];
    if (!allowed.includes(body.stage)) {
      throw new AppError('Invalid delivery stage.', 400, 'INVALID_STAGE');
    }
    const mapOrderStatus: Record<string, string> = {
      Confirmed: 'CONFIRMED',
      Packed: 'PACKED',
      Shipped: 'SHIPPED',
      'Out For Delivery': 'SHIPPED',
      Delivered: 'DELIVERED',
    };
    const ord = await c.env.DB_ORDERS.prepare('SELECT id, seller_id, order_status FROM orders WHERE id = ?')
      .bind(orderId)
      .first<{ id: string; seller_id: string; order_status: string }>();
    if (!ord || (ord.seller_id !== store.id && session.role === 'seller')) {
      throw new AppError('Order not found for your store.', 404, 'ORDER_NOT_FOUND');
    }
    await c.env.DB_ORDERS.batch([
      c.env.DB_ORDERS.prepare(
        `UPDATE orders SET delivery_stage = ?, order_status = ?, tracking_number = COALESCE(?, tracking_number),
         courier_partner = COALESCE(?, courier_partner), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?`
      ).bind(body.stage, mapOrderStatus[body.stage] ?? ord.order_status, body.trackingNumber ?? null, body.courierPartner ?? null, orderId),
      c.env.DB_ORDERS.prepare(
        `INSERT INTO order_status_history (id, order_id, from_status, to_status, changed_by, note)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).bind(`osh_${crypto.randomUUID()}`, orderId, ord.order_status, mapOrderStatus[body.stage] ?? body.stage, session.sub, `Seller updated stage to ${body.stage}`),
    ]);
    return c.json(okEnvelope({ updated: true, stage: body.stage }, c.get('requestId')));
  });

  // Seller Answer Buyer Question
  app.post('/seller/questions/:id/answer', async (c) => {
    const { store } = await requireApprovedSeller(c);
    const { answer } = (await c.req.json()) as { answer: string };
    if (!answer?.trim()) throw new AppError('Answer is required.', 400, 'MISSING_ANSWER');
    await c.env.DB_CATALOG.prepare(
      `UPDATE product_questions SET answer = ?, answered_by = ?, answered_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ?`
    )
      .bind(answer.trim(), String(store.store_name), c.req.param('id'))
      .run();
    return c.json(okEnvelope({ answered: true }, c.get('requestId')));
  });

  // Seller Pay Commission & Submit Commission Report
  app.post('/seller/commission/pay', async (c) => {
    const { store } = await requireApprovedSeller(c);
    const body = (await c.req.json()) as {
      transactionId: string;
      contactNumber: string;
      description?: string;
      screenshotKey: string;
    };
    if (!body.transactionId?.trim() || !body.contactNumber?.trim() || !body.screenshotKey?.trim()) {
      throw new AppError('UTR/Transaction ID, contact number, and screenshot are required.', 400, 'INVALID_COMMISSION_PAY');
    }
    const duePaise = calculateCommissionDuePaise({
      total_sales_paise: Number(store.total_sales_paise ?? 0),
      sales_at_last_commission_paise: Number(store.sales_at_last_commission_paise ?? 0),
      commission_percentage: Number(store.commission_percentage ?? 10),
      commission_carryover_paise: Number(store.commission_carryover_paise ?? 0),
    });
    const cpId = `cp_${crypto.randomUUID()}`;
    await c.env.DB_CONTROL.batch([
      c.env.DB_CONTROL.prepare(
        `INSERT INTO commission_payments (id, store_id, amount_paise, screenshot_key, transaction_id, contact_number, description, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'In progress')`
      ).bind(cpId, store.id, duePaise, body.screenshotKey, body.transactionId.trim(), body.contactNumber.trim(), body.description ?? ''),
      c.env.DB_CONTROL.prepare(
        `UPDATE store_profiles SET commission_payment_status = 'Submitted', commission_requested_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
      ).bind(store.id),
      c.env.DB_CONTROL.prepare(
        `INSERT INTO admin_notifications (id, title, message, notif_type, related_id)
         VALUES (?, 'Commission Payment Submitted', ?, 'commission_submitted', ?)`
      ).bind(`notif_${crypto.randomUUID()}`, `${store.store_name} submitted commission UTR ${body.transactionId}`, cpId),
    ]);
    await publishRealtimeEvent(c.env, 'admin:all', 'COMMISSION_SUBMITTED', { storeId: store.id, duePaise });
    return c.json(okEnvelope({ id: cpId, duePaise, status: 'Submitted' }, c.get('requestId')), 201);
  });

  app.post('/seller/commission/report', async (c) => {
    const { store } = await requireApprovedSeller(c);
    const body = (await c.req.json()) as { commissionPaymentId?: string; explanation: string; proofFileKey?: string };
    if (!body.explanation?.trim()) throw new AppError('Explanation is required.', 400, 'INVALID_REPORT');
    const id = `crpt_${crypto.randomUUID()}`;
    await c.env.DB_CONTROL.prepare(
      `INSERT INTO commission_reports (id, store_id, commission_payment_id, explanation, proof_file_key)
       VALUES (?, ?, ?, ?, ?)`
    )
      .bind(id, store.id, body.commissionPaymentId ?? null, body.explanation.trim(), body.proofFileKey ?? null)
      .run();
    return c.json(okEnvelope({ id, status: 'Open' }, c.get('requestId')), 201);
  });

  // Seller Payment Verifiers CRUD (strictly scoped to store_id)
  app.post('/seller/verifiers', async (c) => {
    const { store } = await requireApprovedSeller(c);
    const body = (await c.req.json()) as { username: string; email: string; name?: string; password: string };
    if (!body.username?.trim() || !body.email?.trim() || !body.password || body.password.length < 6) {
      throw new AppError('Username, email, and password (min 6 chars) are required.', 400, 'INVALID_VERIFIER');
    }
    const existing = await c.env.DB_CONTROL.prepare(
      'SELECT id FROM seller_verifiers WHERE username = ? OR email = ?'
    )
      .bind(body.username.trim(), body.email.trim().toLowerCase())
      .first();
    if (existing) throw new AppError('Username or Email already in use.', 409, 'VERIFIER_EXISTS');
    const id = `sver_${crypto.randomUUID()}`;
    const { hash, salt } = await hashPassword(body.password);
    await c.env.DB_CONTROL.prepare(
      `INSERT INTO seller_verifiers (id, store_id, username, email, name, password_hash, password_salt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(id, store.id, body.username.trim(), body.email.trim().toLowerCase(), body.name?.trim() || body.username.trim(), hash, salt)
      .run();
    return c.json(okEnvelope({ id, username: body.username.trim(), email: body.email.trim().toLowerCase() }, c.get('requestId')), 201);
  });

  app.post('/seller/verifiers/:id/toggle-suspend', async (c) => {
    const { store } = await requireApprovedSeller(c);
    const v = await c.env.DB_CONTROL.prepare('SELECT id, is_suspended FROM seller_verifiers WHERE id = ? AND store_id = ?')
      .bind(c.req.param('id'), store.id)
      .first<{ id: string; is_suspended: number }>();
    if (!v) throw new AppError('Verifier not found.', 404, 'NOT_FOUND');
    const next = v.is_suspended ? 0 : 1;
    await c.env.DB_CONTROL.prepare('UPDATE seller_verifiers SET is_suspended = ? WHERE id = ?').bind(next, v.id).run();
    return c.json(okEnvelope({ id: v.id, isSuspended: Boolean(next) }, c.get('requestId')));
  });

  app.delete('/seller/verifiers/:id', async (c) => {
    const { store } = await requireApprovedSeller(c);
    const res = await c.env.DB_CONTROL.prepare('DELETE FROM seller_verifiers WHERE id = ? AND store_id = ?')
      .bind(c.req.param('id'), store.id)
      .run();
    if ((res.meta.changes ?? 0) === 0) throw new AppError('Verifier not found.', 404, 'NOT_FOUND');
    return c.json(okEnvelope({ deleted: true }, c.get('requestId')));
  });

  // Seller Feedback to Admin
  app.post('/seller/feedback', async (c) => {
    const { store } = await requireApprovedSeller(c);
    const body = (await c.req.json()) as { subject: string; message: string };
    if (!body.subject?.trim() || !body.message?.trim()) {
      throw new AppError('Subject and message are required.', 400, 'INVALID_FEEDBACK');
    }
    const id = `sfb_${crypto.randomUUID()}`;
    await c.env.DB_CONTROL.prepare(
      'INSERT INTO seller_feedbacks (id, store_id, store_name, subject, message) VALUES (?, ?, ?, ?, ?)'
    )
      .bind(id, store.id, store.store_name, body.subject.trim(), body.message.trim())
      .run();
    return c.json(okEnvelope({ id }, c.get('requestId')), 201);
  });

  return app;
}
