import { hashPassword, sha256Hex, signSessionToken } from '@vkshop/auth';
import { AppError, calculateCommissionDuePaise, formatINR, okEnvelope } from '@vkshop/shared';
import { Hono } from 'hono';
import { invalidateCatalogSnapshotCache, loadCatalogSnapshot, syncCatalogToR2Snapshot } from '../../catalog-service/src/r2-catalog.ts';
import type { GatewayVariables, VkshopEnv } from '../../gateway/src/env.ts';
import { publishRealtimeEvent } from '../../notification-service/src/index.ts';
import { enqueueLiveWhatsAppActivity } from '../../notification-service/src/whatsapp.ts';
import { resolveSessionSecret } from '../../gateway/src/session-secret.ts';
import { releaseInventoryReservation } from '../../inventory-service/src/index.ts';
import {
  buildOrderInvoiceHtml,
  buildOrderInvoicePdf,
  creditSellerForOrder,
  reconcileSellerCredits,
  reverseSellerCreditForOrder,
} from '../../order-service/src/order-helpers.ts';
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
    let logoKey: string | null = null;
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
      const fLogo = form.get('store_logo');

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
      if (fLogo instanceof File && fLogo.size > 0) {
        logoKey = await uploadKycAsset(c.env, fLogo, storeId, storeId, 'Store Picture');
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
      logoKey = body.logoKey ? String(body.logoKey).trim() : null;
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
          logo_key, aadhaar_number, aadhaar_front_key, aadhaar_back_key, photo_key, signature_key, agreed_to_terms,
          store_address, store_contact, upi_id, qr_code_key, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 'Pending')`
      ).bind(
        storeId,
        ownerEmail,
        ownerUsername,
        ownerName,
        hash,
        salt,
        storeName,
        logoKey,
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
    const persistMs = 365 * 24 * 3600 * 1000;
    const token = await signSessionToken(
      {
        sub: storeId,
        sid: sessionId,
        email: ownerEmail,
        name: storeName,
        role: 'seller',
        kind: 'seller',
        storeId,
        exp: Date.now() + persistMs,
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
        new Date(Date.now() + persistMs).toISOString()
      )
      .run();

    const expDate = new Date(Date.now() + persistMs).toUTCString();
    c.header(
      'Set-Cookie',
      `vkshop_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=${365 * 24 * 3600}; Expires=${expDate}`
    );
    c.header(
      'Set-Cookie',
      `vkshop_logged_in=1; Path=/; SameSite=Lax; Secure; Max-Age=${365 * 24 * 3600}; Expires=${expDate}`,
      { append: true }
    );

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

  // Public Stores Directory & Single Store Showcase (Edge Cache / R2 JSON with enriched products)
  app.get('/stores', async (c) => {
    const { snapshot, servedFrom } = await loadCatalogSnapshot(c.env);
    c.header('Cache-Control', 'public, max-age=60, s-maxage=120, stale-while-revalidate=300');
    return c.json(okEnvelope({ stores: snapshot.stores ?? [], servedFrom }, c.get('requestId')));
  });

  app.get('/stores/:id', async (c) => {
    const storeId = c.req.param('id');
    const { snapshot, servedFrom } = await loadCatalogSnapshot(c.env);
    let store = (snapshot.stores ?? []).find((s) => s.id === storeId) as Record<string, unknown> | undefined;
    if (!store) {
      const dbStore = await c.env.DB_CONTROL.prepare(
        `SELECT id, store_name, description, logo_key, banner_key, store_address, store_contact, status, created_at
         FROM store_profiles WHERE id = ? AND status = 'Approved' AND is_active = 1`
      )
        .bind(storeId)
        .first<Record<string, unknown>>();
      if (!dbStore) throw new AppError('Seller store not found.', 404, 'STORE_NOT_FOUND');
      store = dbStore;
    }
    const products = (snapshot.products ?? []).filter(
      (p) => (p.seller_id || 'store-vkshop-official') === storeId
    );
    c.header('Cache-Control', 'public, max-age=60, s-maxage=120, stale-while-revalidate=300');
    return c.json(okEnvelope({ store, products, servedFrom }, c.get('requestId')));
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

  // Helper for Seller OR Seller's Payment Verifier (Stage-2 order acceptance, details & invoices)
  const requireStoreOrderActor = async (c: { get: (k: 'session') => GatewayVariables['session']; env: VkshopEnv }) => {
    const session = c.get('session');
    if (
      !session ||
      !['seller', 'verifier', 'admin', 'super_admin'].includes(session.role)
    ) {
      throw new AppError('Seller or Store Verifier authentication required.', 403, 'FORBIDDEN');
    }
    const storeId =
      session.storeId ||
      (session.role === 'seller' ? session.sub : 'store-vkshop-official');
    const store = await c.env.DB_CONTROL.prepare('SELECT * FROM store_profiles WHERE id = ?')
      .bind(storeId)
      .first<Record<string, unknown>>();
    if (!store) throw new AppError('Store profile not found.', 404, 'STORE_NOT_FOUND');
    return { session, store };
  };

  // Seller Dashboard Overview + Store Performance + Weekly Chart
  app.get('/seller/dashboard', async (c) => {
    const { store: initialStore } = await requireApprovedSeller(c);
    const storeId = String(initialStore.id);
    const weekOffset = Math.max(0, Number(c.req.query('weekOffset') || 0));

    // Reconcile any uncredited PAID orders before reading store balance & lifetime sales
    await reconcileSellerCredits(c.env, storeId);
    const store =
      (await c.env.DB_CONTROL.prepare('SELECT * FROM store_profiles WHERE id = ?')
        .bind(storeId)
        .first<Record<string, unknown>>()) ?? initialStore;

    const [
      productsRes,
      mediaRes,
      ordersRes,
      awaitingAdminRow,
      returnsRes,
      reviewsRes,
      questionsRes,
      noticesRes,
      verifiersRes,
      commRes,
      reportsRes,
      complaintsRes,
    ] = await Promise.all([
      c.env.DB_CATALOG.prepare('SELECT * FROM products WHERE seller_id = ? AND is_active = 1 ORDER BY created_at DESC').bind(storeId).all(),
      c.env.DB_CATALOG.prepare(
        `SELECT pm.id, pm.product_id, pm.storage_object_id, pm.bucket_id, pm.object_key, pm.mime_type, pm.is_primary
         FROM product_media pm JOIN products p ON p.id = pm.product_id
         WHERE p.seller_id = ? ORDER BY pm.is_primary DESC, pm.sort_order ASC`
      ).bind(storeId).all<{
        id: string;
        product_id: string;
        storage_object_id: string;
        bucket_id: string;
        object_key: string;
        mime_type: string;
        is_primary: number;
      }>(),
      c.env.DB_ORDERS.prepare(
        `SELECT DISTINCT o.*
         FROM orders o
         LEFT JOIN order_items oi ON oi.order_id = o.id
         WHERE (o.seller_id = ? OR oi.seller_id = ?)
           AND o.admin_verified_status = 'APPROVED'
         ORDER BY o.created_at DESC LIMIT 100`
      ).bind(storeId, storeId).all<Record<string, unknown>>(),
      c.env.DB_ORDERS.prepare(
        `SELECT COUNT(DISTINCT o.id) AS cnt
         FROM orders o
         LEFT JOIN order_items oi ON oi.order_id = o.id
         WHERE (o.seller_id = ? OR oi.seller_id = ?)
           AND o.admin_verified_status = 'PENDING'`
      ).bind(storeId, storeId).first<{ cnt: number }>(),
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
      c.env.DB_CONTROL.prepare(
        'SELECT * FROM complaints WHERE seller_id = ? ORDER BY created_at DESC LIMIT 50'
      ).bind(storeId).all(),
    ]);

    const products = productsRes.results ?? [];
    const orders = ordersRes.results ?? [];

    // Attach order items & UTR reference to live orders
    for (const o of orders) {
      const [oiRes, pvRow] = await Promise.all([
        c.env.DB_ORDERS.prepare('SELECT * FROM order_items WHERE order_id = ?').bind(String(o.id)).all(),
        c.env.DB_ORDERS.prepare('SELECT utr_number, verifier_name, verified_at FROM payment_verifications WHERE order_id = ?')
          .bind(String(o.id))
          .first<{ utr_number: string; verifier_name: string | null; verified_at: string | null }>(),
      ]);
      o.items = oiRes.results ?? [];
      o.utr_number = pvRow?.utr_number ?? null;
      o.admin_verifier_name = pvRow?.verifier_name ?? null;
    }

    const mediaMap = new Map<string, Array<Record<string, unknown>>>();
    for (const m of mediaRes.results ?? []) {
      const arr = mediaMap.get(m.product_id) ?? [];
      arr.push(m);
      mediaMap.set(m.product_id, arr);
    }

    // Stock levels from DB_INVENTORY
    const invRes = await c.env.DB_INVENTORY.prepare(
      'SELECT product_id, COALESCE(SUM(available_qty), 0) AS qty FROM inventory GROUP BY product_id'
    ).all<{ product_id: string; qty: number }>();
    const stockMap = new Map((invRes.results ?? []).map((r) => [r.product_id, r.qty]));
    const productsWithStock = products.map((p) => ({
      ...p,
      availableStock: stockMap.get(String(p.id)) ?? 0,
      media: mediaMap.get(String(p.id)) ?? [],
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
      if (['CANCELLED', 'REFUNDED'].includes(st) || o.seller_acceptance_status === 'DECLINED') continue;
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

    const rawComplaints = (complaintsRes.results ?? []) as Array<Record<string, unknown>>;
    const compOrderIds = Array.from(new Set(rawComplaints.map((cmp) => cmp.order_id).filter(Boolean).map(String)));
    const orderNumById = new Map<string, string>(orders.map((o) => [String(o.id), String(o.order_number || '')]));
    const missingOrderIds = compOrderIds.filter((oid) => !orderNumById.has(oid));
    if (missingOrderIds.length > 0) {
      const ordNumRows = await c.env.DB_ORDERS.prepare(
        `SELECT id, order_number FROM orders WHERE id IN (${missingOrderIds.map(() => '?').join(',')})`
      )
        .bind(...missingOrderIds)
        .all<{ id: string; order_number: string }>();
      for (const r of ordNumRows.results ?? []) orderNumById.set(r.id, r.order_number);
    }
    const enrichedComplaints = rawComplaints.map((cmp) => ({
      ...cmp,
      order_number: cmp.order_id ? (orderNumById.get(String(cmp.order_id)) ?? null) : null,
    }));

    return c.json(
      okEnvelope(
        {
          store: { ...store, commissionDuePaise },
          stats: {
            productCount: products.length,
            totalSalesPaise: Number(store.total_sales_paise ?? 0),
            balancePaise: Number(store.balance_paise ?? 0),
            ordersCount: orders.length,
            pendingAcceptanceCount: orders.filter((o) => o.seller_acceptance_status === 'PENDING').length,
            awaitingAdminVerificationCount: awaitingAdminRow?.cnt ?? 0,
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
          complaints: enrichedComplaints,
        },
        c.get('requestId')
      )
    );
  });

  // Update Seller Store Settings (including custom Store Logo or resetting to default VKSHOP logo)
  app.put('/seller/store', async (c) => {
    const { store } = await requireApprovedSeller(c);
    const body = (await c.req.json()) as {
      storeName?: string;
      description?: string;
      storeAddress?: string;
      storeContact?: string;
      upiId?: string;
      logoKey?: string | null;
      clearLogo?: boolean;
      bannerKey?: string;
    };
    const nextLogoSql = body.clearLogo ? 'NULL' : 'COALESCE(?, logo_key)';
    const stmt = c.env.DB_CONTROL.prepare(
      `UPDATE store_profiles SET
        store_name = COALESCE(?, store_name),
        description = COALESCE(?, description),
        store_address = COALESCE(?, store_address),
        store_contact = COALESCE(?, store_contact),
        upi_id = COALESCE(?, upi_id),
        logo_key = ${nextLogoSql},
        banner_key = COALESCE(?, banner_key),
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ?`
    );
    const params: unknown[] = [
      body.storeName?.trim() || null,
      body.description ?? null,
      body.storeAddress ?? null,
      body.storeContact ?? null,
      body.upiId ?? null,
    ];
    if (!body.clearLogo) {
      params.push(body.logoKey ?? null);
    }
    params.push(body.bannerKey ?? null, store.id);
    await stmt.bind(...params).run();

    invalidateCatalogSnapshotCache(c.env);
    await Promise.all([
      syncCatalogToR2Snapshot(c.env),
      publishRealtimeEvent(c.env, 'public', 'STORES_UPDATED', { storeId: store.id }),
    ]);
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

    await Promise.all([
      syncCatalogToR2Snapshot(c.env),
      publishRealtimeEvent(c.env, 'public', 'CATALOG_UPDATED', { productId: id, sellerId: store.id }),
      enqueueLiveWhatsAppActivity(c.env, {
        eventType: 'NEW_PRODUCT_ADDED',
        orderId: id,
        orderNumber: sku,
        customerName: String(store.store_name || 'Seller'),
        customerPhone: store.store_contact ? String(store.store_contact) : '',
        sellerId: String(store.id),
        messageText: `VKSHOP New Product Listed!\nStore: ${store.store_name}\nProduct: ${body.titleEn.trim()}\nSKU: ${sku}\nPrice: ${formatINR(pricePaise)}\nStock: ${Math.max(0, body.initialStock ?? 10)} units`,
        metadata: { productId: id, sku, sellerId: store.id, pricePaise },
        notifyAdminBell: {
          title: `New Product: ${body.titleEn.trim()}`,
          message: `Added by ${store.store_name} at ${formatINR(pricePaise)}`,
          notifType: 'new_product',
        },
      }),
    ]);
    return c.json(okEnvelope({ id, slug, sku }, c.get('requestId')), 201);
  });

  const handleSellerProductUpdate = async (c: {
    get: (k: 'session' | 'requestId') => unknown;
    env: VkshopEnv;
    req: { param: (k: string) => string; json: () => Promise<unknown> };
    json: (data: unknown, status?: number) => Response;
  }) => {
    const { store } = await requireApprovedSeller(c as Parameters<typeof requireApprovedSeller>[0]);
    const prodId = c.req.param('id');
    const prod = await c.env.DB_CATALOG.prepare('SELECT * FROM products WHERE id = ? AND seller_id = ?')
      .bind(prodId, store.id)
      .first<Record<string, unknown>>();
    if (!prod) {
      throw new AppError('Product not found for your store.', 404, 'PRODUCT_NOT_FOUND');
    }

    const body = (await c.req.json()) as {
      categoryId?: string;
      titleEn?: string;
      titleTa?: string;
      brand?: string;
      descriptionEn?: string;
      descriptionTa?: string;
      pricePaise?: number;
      mrpPaise?: number;
      gstBps?: number;
      warranty?: string;
      deliveryDays?: number;
      isDigital?: boolean;
      availableCountries?: string[];
      availableStates?: string[];
      availableDistricts?: string[];
      availablePincodes?: string[];
      availableStock?: number;
      stockDelta?: number;
      imageObjectId?: string;
      bucketId?: string;
      objectKey?: string;
      mimeType?: string;
    };

    const nextPrice =
      body.pricePaise !== undefined ? Math.max(100, Math.round(body.pricePaise)) : Number(prod.price_paise);
    const nextMrp =
      body.mrpPaise !== undefined
        ? Math.max(nextPrice, Math.round(body.mrpPaise))
        : Math.max(nextPrice, Number(prod.mrp_paise));

    await c.env.DB_CATALOG.prepare(
      `UPDATE products SET
         category_id = COALESCE(?, category_id),
         title_en = COALESCE(?, title_en),
         title_ta = COALESCE(?, title_ta),
         brand = COALESCE(?, brand),
         description_en = COALESCE(?, description_en),
         description_ta = COALESCE(?, description_ta),
         price_paise = ?,
         mrp_paise = ?,
         gst_bps = COALESCE(?, gst_bps),
         warranty = COALESCE(?, warranty),
         delivery_days = COALESCE(?, delivery_days),
         is_digital = COALESCE(?, is_digital),
         available_countries_json = COALESCE(?, available_countries_json),
         available_states_json = COALESCE(?, available_states_json),
         available_districts_json = COALESCE(?, available_districts_json),
         available_pincodes_json = COALESCE(?, available_pincodes_json),
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ? AND seller_id = ?`
    )
      .bind(
        body.categoryId ?? null,
        body.titleEn?.trim() || null,
        (body.titleTa ?? body.titleEn)?.trim() || null,
        body.brand?.trim() || null,
        body.descriptionEn?.trim() || null,
        (body.descriptionTa ?? body.descriptionEn)?.trim() || null,
        nextPrice,
        nextMrp,
        body.gstBps ?? null,
        body.warranty ?? null,
        body.deliveryDays ?? null,
        typeof body.isDigital === 'boolean' ? (body.isDigital ? 1 : 0) : null,
        body.availableCountries ? JSON.stringify(body.availableCountries) : null,
        body.availableStates ? JSON.stringify(body.availableStates) : null,
        body.availableDistricts ? JSON.stringify(body.availableDistricts) : null,
        body.availablePincodes ? JSON.stringify(body.availablePincodes) : null,
        prodId,
        store.id
      )
      .run();

    // Update live stock if specified
    if (body.availableStock !== undefined || body.stockDelta !== undefined) {
      const inv = await c.env.DB_INVENTORY.prepare(
        'SELECT id, available_qty FROM inventory WHERE product_id = ? LIMIT 1'
      )
        .bind(prodId)
        .first<{ id: string; available_qty: number }>();

      if (inv) {
        const nextQty =
          body.availableStock !== undefined
            ? Math.max(0, Math.round(body.availableStock))
            : Math.max(0, inv.available_qty + Math.round(body.stockDelta ?? 0));
        const delta = nextQty - inv.available_qty;
        await c.env.DB_INVENTORY.batch([
          c.env.DB_INVENTORY.prepare(
            `UPDATE inventory SET available_qty = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
          ).bind(nextQty, inv.id),
          c.env.DB_INVENTORY.prepare(
            `INSERT INTO stock_movements (id, inventory_id, movement_type, quantity_delta, reference_type, reference_id)
             VALUES (?, ?, 'ADJUST', ?, 'seller_edit', ?)`
          ).bind(`smov_${crypto.randomUUID()}`, inv.id, delta, prodId),
        ]);
      } else {
        const initQty = Math.max(0, Math.round(body.availableStock ?? body.stockDelta ?? 0));
        await c.env.DB_INVENTORY.prepare(
          `INSERT OR IGNORE INTO warehouses (id, code, name, city, state) VALUES ('wh-chennai-01', 'MAA-01', 'VKSHOP Chennai Hub', 'Chennai', 'Tamil Nadu')`
        ).run();
        await c.env.DB_INVENTORY.prepare(
          `INSERT INTO inventory (id, product_id, sku, warehouse_id, available_qty) VALUES (?, ?, ?, 'wh-chennai-01', ?)`
        )
          .bind(`inv_${crypto.randomUUID()}`, prodId, String(prod.sku), initQty)
          .run();
      }
    }

    // Update/replace product primary image if uploaded
    if (body.imageObjectId && body.bucketId && body.objectKey) {
      await c.env.DB_CATALOG.batch([
        c.env.DB_CATALOG.prepare('UPDATE product_media SET is_primary = 0 WHERE product_id = ?').bind(prodId),
        c.env.DB_CATALOG.prepare(
          `INSERT INTO product_media (id, product_id, storage_object_id, bucket_id, object_key, media_type, mime_type, is_primary)
           VALUES (?, ?, ?, ?, ?, 'image', ?, 1)`
        ).bind(
          `med_${crypto.randomUUID()}`,
          prodId,
          body.imageObjectId,
          body.bucketId,
          body.objectKey,
          body.mimeType || 'image/jpeg'
        ),
      ]);
    }

    await syncCatalogToR2Snapshot(c.env);
    return c.json(okEnvelope({ updated: true, productId: prodId }, String(c.get('requestId'))));
  };

  app.put('/seller/products/:id', handleSellerProductUpdate);
  app.patch('/seller/products/:id', handleSellerProductUpdate);

  app.patch('/seller/products/:id/stock', async (c) => {
    const { store } = await requireApprovedSeller(c);
    const prodId = c.req.param('id');
    const prod = await c.env.DB_CATALOG.prepare('SELECT id, sku, seller_id FROM products WHERE id = ?')
      .bind(prodId)
      .first<{ id: string; sku: string; seller_id: string }>();
    if (!prod || prod.seller_id !== store.id) {
      throw new AppError('Product not found for your store.', 404, 'PRODUCT_NOT_FOUND');
    }
    const body = (await c.req.json()) as { availableQty?: number; delta?: number };
    const inv = await c.env.DB_INVENTORY.prepare(
      'SELECT id, available_qty FROM inventory WHERE product_id = ? LIMIT 1'
    )
      .bind(prodId)
      .first<{ id: string; available_qty: number }>();

    let nextQty = 0;
    if (inv) {
      nextQty =
        body.availableQty !== undefined
          ? Math.max(0, Math.round(body.availableQty))
          : Math.max(0, inv.available_qty + Math.round(body.delta ?? 0));
      const delta = nextQty - inv.available_qty;
      await c.env.DB_INVENTORY.batch([
        c.env.DB_INVENTORY.prepare(
          `UPDATE inventory SET available_qty = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
        ).bind(nextQty, inv.id),
        c.env.DB_INVENTORY.prepare(
          `INSERT INTO stock_movements (id, inventory_id, movement_type, quantity_delta, reference_type, reference_id)
           VALUES (?, ?, 'ADJUST', ?, 'seller_stock', ?)`
        ).bind(`smov_${crypto.randomUUID()}`, inv.id, delta, prodId),
      ]);
    } else {
      nextQty = Math.max(0, Math.round(body.availableQty ?? body.delta ?? 0));
      await c.env.DB_INVENTORY.prepare(
        `INSERT OR IGNORE INTO warehouses (id, code, name, city, state) VALUES ('wh-chennai-01', 'MAA-01', 'VKSHOP Chennai Hub', 'Chennai', 'Tamil Nadu')`
      ).run();
      await c.env.DB_INVENTORY.prepare(
        `INSERT INTO inventory (id, product_id, sku, warehouse_id, available_qty) VALUES (?, ?, ?, 'wh-chennai-01', ?)`
      )
        .bind(`inv_${crypto.randomUUID()}`, prodId, prod.sku, nextQty)
        .run();
    }

    await syncCatalogToR2Snapshot(c.env);
    return c.json(okEnvelope({ updated: true, availableQty: nextQty }, c.get('requestId')));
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

  // Seller / Store Verifier: Full Order Details (Customer delivery address, items, timeline, payment/UTR)
  const handleGetStoreOrderDetail = async (c: {
    get: (k: 'session' | 'requestId') => unknown;
    env: VkshopEnv;
    req: { param: (k: string) => string };
    json: (data: unknown, status?: number) => Response;
  }) => {
    const { store } = await requireStoreOrderActor(c as Parameters<typeof requireStoreOrderActor>[0]);
    const storeId = String(store.id);
    const orderId = c.req.param('id');
    const order = await c.env.DB_ORDERS.prepare('SELECT * FROM orders WHERE id = ? OR order_number = ?')
      .bind(orderId, orderId)
      .first<Record<string, unknown>>();
    if (!order) throw new AppError('Order not found.', 404, 'ORDER_NOT_FOUND');

    const belongsToStore =
      order.seller_id === storeId ||
      Boolean(
        await c.env.DB_ORDERS.prepare('SELECT id FROM order_items WHERE order_id = ? AND seller_id = ? LIMIT 1')
          .bind(String(order.id), storeId)
          .first()
      );
    if (!belongsToStore) {
      throw new AppError('Order does not belong to your store.', 403, 'FORBIDDEN');
    }

    const [itemsRes, historyRes, paymentRow, verifRow] = await Promise.all([
      c.env.DB_ORDERS.prepare('SELECT * FROM order_items WHERE order_id = ?').bind(String(order.id)).all(),
      c.env.DB_ORDERS.prepare('SELECT * FROM order_status_history WHERE order_id = ? ORDER BY created_at ASC')
        .bind(String(order.id))
        .all(),
      c.env.DB_ORDERS.prepare('SELECT id, provider, amount_paise, status, upi_uri, created_at FROM payments WHERE order_id = ?')
        .bind(String(order.id))
        .first(),
      c.env.DB_ORDERS.prepare('SELECT * FROM payment_verifications WHERE order_id = ?')
        .bind(String(order.id))
        .first(),
    ]);

    return c.json(
      okEnvelope(
        {
          order,
          items: itemsRes.results ?? [],
          history: historyRes.results ?? [],
          payment: paymentRow,
          verification: verifRow,
          store: {
            id: store.id,
            store_name: store.store_name,
            store_address: store.store_address,
            store_contact: store.store_contact,
          },
        },
        String(c.get('requestId'))
      )
    );
  };
  app.get('/seller/orders/:id', handleGetStoreOrderDetail);
  app.get('/verifier/seller-orders/:id', handleGetStoreOrderDetail);

  // Stage 2: Seller OR Seller's Payment Verifier Accepts or Declines Order after Admin Payment Verification
  const handleStoreOrderDecision = async (c: {
    get: (k: 'session' | 'requestId') => unknown;
    env: VkshopEnv;
    req: { param: (k: string) => string; json: () => Promise<unknown> };
    json: (data: unknown, status?: number) => Response;
  }) => {
    const { store, session } = await requireStoreOrderActor(c as Parameters<typeof requireStoreOrderActor>[0]);
    const storeId = String(store.id);
    const orderId = c.req.param('id');
    const body = (await c.req.json()) as { decision: 'ACCEPT' | 'DECLINE'; reason?: string };
    if (body.decision !== 'ACCEPT' && body.decision !== 'DECLINE') {
      throw new AppError('Decision must be ACCEPT or DECLINE.', 400, 'INVALID_DECISION');
    }
    if (body.decision === 'DECLINE' && !body.reason?.trim()) {
      throw new AppError('A reason is required when declining an order.', 400, 'REASON_REQUIRED');
    }

    const order = await c.env.DB_ORDERS.prepare('SELECT * FROM orders WHERE id = ?')
      .bind(orderId)
      .first<Record<string, unknown>>();
    if (!order) throw new AppError('Order not found.', 404, 'ORDER_NOT_FOUND');

    const belongsToStore =
      order.seller_id === storeId ||
      Boolean(
        await c.env.DB_ORDERS.prepare('SELECT id FROM order_items WHERE order_id = ? AND seller_id = ? LIMIT 1')
          .bind(orderId, storeId)
          .first()
      );
    if (!belongsToStore && !['admin', 'super_admin'].includes(session.role)) {
      throw new AppError('Order does not belong to your store.', 403, 'FORBIDDEN');
    }

    if (order.admin_verified_status !== 'APPROVED') {
      throw new AppError(
        'Order cannot be accepted or declined before Admin Payment Verifier confirmation.',
        409,
        'ADMIN_VERIFICATION_REQUIRED'
      );
    }
    if (order.seller_acceptance_status !== 'PENDING') {
      throw new AppError(
        `Order already finalized by store with status "${String(order.seller_acceptance_status)}".`,
        409,
        'ALREADY_DECIDED'
      );
    }

    if (body.decision === 'ACCEPT') {
      const upd = await c.env.DB_ORDERS.prepare(
        `UPDATE orders
         SET seller_acceptance_status = 'ACCEPTED',
             seller_decision_by = ?,
             seller_decision_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
             seller_decision_reason = ?,
             order_status = 'CONFIRMED',
             delivery_stage = 'Confirmed',
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ? AND seller_acceptance_status = 'PENDING'`
      )
        .bind(session.sub, body.reason?.trim() || null, orderId)
        .run();
      if ((upd.meta.changes ?? 0) === 0) {
        throw new AppError('Concurrent order decision conflict.', 409, 'RACE_CONFLICT');
      }

      await c.env.DB_ORDERS.prepare(
        `INSERT INTO order_status_history (id, order_id, from_status, to_status, changed_by, note)
         VALUES (?, ?, ?, 'CONFIRMED', ?, ?)`
      )
        .bind(
          `osh_${crypto.randomUUID()}`,
          orderId,
          String(order.order_status),
          session.sub,
          `Order accepted by ${session.name} (${session.role})`
        )
        .run();

      await Promise.all([
        enqueueLiveWhatsAppActivity(c.env, {
          eventType: 'SELLER_ACCEPTED',
          orderId,
          orderNumber: String(order.order_number || orderId),
          customerId: String(order.customer_id),
          customerName: String(order.customer_name || 'Customer'),
          sellerId: storeId,
          messageText: `VKSHOP Update: Seller "${String(store.store_name)}" ACCEPTED your order ${String(order.order_number)} and is preparing it for dispatch!`,
          metadata: { storeName: store.store_name, decision: 'ACCEPT' },
        }),
        publishRealtimeEvent(c.env, `customer:${String(order.customer_id)}`, 'ORDER_ACCEPTED', {
          orderId,
          orderNumber: order.order_number,
        }),
        publishRealtimeEvent(c.env, `seller:${storeId}`, 'ORDER_DECISION_UPDATED', {
          orderId,
          decision: 'ACCEPTED',
        }),
      ]);

      return c.json(okEnvelope({ orderId, sellerAcceptanceStatus: 'ACCEPTED' }, String(c.get('requestId'))));
    }

    // DECLINE order: release inventory, reverse seller credit, and refund wallet if customer already paid online
    const reason = body.reason!.trim();
    const shouldRefundWallet = order.payment_status === 'PAID' && order.payment_channel !== 'cod';
    const upd = await c.env.DB_ORDERS.prepare(
      `UPDATE orders
       SET seller_acceptance_status = 'DECLINED',
           seller_decision_by = ?,
           seller_decision_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
           seller_decision_reason = ?,
           order_status = 'CANCELLED',
           delivery_stage = 'Declined by Seller',
           payment_status = CASE WHEN ? = 1 THEN 'REFUNDED' ELSE payment_status END,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ? AND seller_acceptance_status = 'PENDING'`
    )
      .bind(session.sub, reason, shouldRefundWallet ? 1 : 0, orderId)
      .run();
    if ((upd.meta.changes ?? 0) === 0) {
      throw new AppError('Concurrent order decision conflict.', 409, 'RACE_CONFLICT');
    }

    await c.env.DB_ORDERS.prepare(
      `INSERT INTO order_status_history (id, order_id, from_status, to_status, changed_by, note)
       VALUES (?, ?, ?, 'CANCELLED', ?, ?)`
    )
      .bind(
        `osh_${crypto.randomUUID()}`,
        orderId,
        String(order.order_status),
        session.sub,
        `Order declined by ${session.name} (${session.role}): ${reason}`
      )
      .run();

    await releaseInventoryReservation({ db: c.env.DB_INVENTORY, orderId });
    await reverseSellerCreditForOrder(c.env, orderId);

    if (shouldRefundWallet) {
      await c.env.DB_ORDERS.prepare("UPDATE payments SET status = 'REFUNDED' WHERE order_id = ?").bind(orderId).run();
      await c.env.DB_CUSTOMERS.prepare(
        `INSERT INTO wallet_transactions (id, customer_id, amount_paise, tx_type, description, order_id)
         VALUES (?, ?, ?, 'credit', ?, ?)`
      )
        .bind(
          `wtx_${crypto.randomUUID()}`,
          String(order.customer_id),
          Number(order.total_paise || 0),
          `Refund: Seller declined order #${String(order.order_number)} (${reason})`,
          orderId
        )
        .run();
    }

    await Promise.all([
      enqueueLiveWhatsAppActivity(c.env, {
        eventType: 'SELLER_DECLINED',
        orderId,
        orderNumber: String(order.order_number || orderId),
        customerId: String(order.customer_id),
        customerName: String(order.customer_name || 'Customer'),
        sellerId: storeId,
        messageText: `VKSHOP Order Declined: Seller "${String(store.store_name)}" could not fulfill order ${String(order.order_number)}. Reason: ${reason}${shouldRefundWallet ? `. ${formatINR(Number(order.total_paise || 0))} has been credited to your VKSHOP Wallet.` : ''}`,
        metadata: { reason, refundedToWallet: shouldRefundWallet },
      }),
      publishRealtimeEvent(c.env, `customer:${String(order.customer_id)}`, 'ORDER_DECLINED', {
        orderId,
        orderNumber: order.order_number,
        reason,
      }),
      publishRealtimeEvent(c.env, `seller:${storeId}`, 'ORDER_DECISION_UPDATED', {
        orderId,
        decision: 'DECLINED',
      }),
      publishRealtimeEvent(c.env, 'admin:all', 'SELLER_DECLINED_ORDER', {
        orderId,
        orderNumber: order.order_number,
        storeId,
        reason,
      }),
    ]);

    return c.json(okEnvelope({ orderId, sellerAcceptanceStatus: 'DECLINED', refundedToWallet: shouldRefundWallet }, String(c.get('requestId'))));
  };
  app.post('/seller/orders/:id/decision', handleStoreOrderDecision);
  app.post('/verifier/seller-orders/:id/decision', handleStoreOrderDecision);

  // Download Order Invoice (PDF or HTML) with full live status timeline for Seller / Store Verifier
  app.get('/seller/orders/:id/invoice', async (c) => {
    const { store } = await requireStoreOrderActor(c);
    const storeId = String(store.id);
    const orderId = c.req.param('id');
    const order = await c.env.DB_ORDERS.prepare('SELECT * FROM orders WHERE id = ? OR order_number = ?')
      .bind(orderId, orderId)
      .first<Record<string, unknown>>();
    if (!order) throw new AppError('Order not found.', 404, 'ORDER_NOT_FOUND');

    const belongsToStore =
      order.seller_id === storeId ||
      Boolean(
        await c.env.DB_ORDERS.prepare('SELECT id FROM order_items WHERE order_id = ? AND seller_id = ? LIMIT 1')
          .bind(String(order.id), storeId)
          .first()
      );
    if (!belongsToStore) throw new AppError('Forbidden.', 403, 'FORBIDDEN');

    const [itemsRes, verifRow, historyRes, returnRes] = await Promise.all([
      c.env.DB_ORDERS.prepare('SELECT * FROM order_items WHERE order_id = ?').bind(String(order.id)).all(),
      c.env.DB_ORDERS.prepare('SELECT utr_number, verification_status, decision_reason FROM payment_verifications WHERE order_id = ?')
        .bind(String(order.id))
        .first(),
      c.env.DB_ORDERS.prepare('SELECT * FROM order_status_history WHERE order_id = ? ORDER BY created_at ASC')
        .bind(String(order.id))
        .all(),
      c.env.DB_ORDERS.prepare('SELECT * FROM return_requests WHERE order_id = ? ORDER BY created_at DESC')
        .bind(String(order.id))
        .all(),
    ]);

    const format = (c.req.query('format') || 'pdf').toLowerCase();
    const orderNum = String(order.order_number || order.id);
    const invoiceInput = {
      order,
      items: itemsRes.results ?? [],
      store,
      verification: verifRow,
      history: historyRes.results ?? [],
      returnRequests: returnRes.results ?? [],
    };

    if (format === 'html') {
      const html = buildOrderInvoiceHtml(invoiceInput);
      return new Response(html, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'private, no-store, no-cache',
          'Content-Disposition': `attachment; filename="VKSHOP-Invoice-${orderNum}.html"`,
        },
      });
    }

    const pdfBytes = buildOrderInvoicePdf(invoiceInput);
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

  // Custom-date Print CID Dispatch Sheets endpoint
  app.get('/seller/cid-sheets', async (c) => {
    const { store } = await requireApprovedSeller(c);
    const storeId = String(store.id);
    const fromDate = (c.req.query('from') || '').trim();
    const toDate = (c.req.query('to') || '').trim();
    const statusFilter = (c.req.query('status') || '').trim();

    const conditions: string[] = [
      '(o.seller_id = ? OR EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND oi.seller_id = ?))',
      "o.admin_verified_status = 'APPROVED'",
      "o.seller_acceptance_status != 'DECLINED'",
      "o.order_status NOT IN ('CANCELLED', 'REFUNDED')",
    ];
    const binds: unknown[] = [storeId, storeId];

    // IST (+05:30) day boundaries converted to ISO UTC
    if (/^\d{4}-\d{2}-\d{2}$/.test(fromDate)) {
      const fromUtc = new Date(`${fromDate}T00:00:00+05:30`).toISOString();
      conditions.push('o.created_at >= ?');
      binds.push(fromUtc);
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(toDate)) {
      const toUtc = new Date(`${toDate}T23:59:59.999+05:30`).toISOString();
      conditions.push('o.created_at <= ?');
      binds.push(toUtc);
    }
    if (statusFilter && statusFilter !== 'ALL') {
      conditions.push('o.order_status = ?');
      binds.push(statusFilter);
    }

    const rows = await c.env.DB_ORDERS.prepare(
      `SELECT o.* FROM orders o WHERE ${conditions.join(' AND ')} ORDER BY o.created_at DESC LIMIT 250`
    )
      .bind(...binds)
      .all<Record<string, unknown>>();

    const orders = rows.results ?? [];
    for (const o of orders) {
      const oi = await c.env.DB_ORDERS.prepare(
        'SELECT title_snapshot, sku, quantity, line_total_paise FROM order_items WHERE order_id = ?'
      )
        .bind(String(o.id))
        .all();
      o.items = oi.results ?? [];
    }

    return c.json(
      okEnvelope(
        {
          orders,
          store: {
            store_name: store.store_name,
            store_address: store.store_address,
            store_contact: store.store_contact,
          },
        },
        c.get('requestId')
      )
    );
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
    const mapWaEvent: Record<string, string> = {
      Confirmed: 'CONFIRMED',
      Packed: 'PACKED',
      Shipped: 'SHIPPED',
      'Out For Delivery': 'OUT_FOR_DELIVERY',
      Delivered: 'DELIVERED',
    };
    const ord = await c.env.DB_ORDERS.prepare(
      'SELECT id, order_number, seller_id, customer_id, customer_name, tracking_number, courier_partner, order_status, payment_channel, admin_verified_status, seller_acceptance_status FROM orders WHERE id = ?'
    )
      .bind(orderId)
      .first<{
        id: string;
        order_number: string;
        seller_id: string;
        customer_id: string;
        customer_name: string;
        tracking_number: string | null;
        courier_partner: string | null;
        order_status: string;
        payment_channel: string;
        admin_verified_status: string;
        seller_acceptance_status: string;
      }>();
    if (!ord) throw new AppError('Order not found for your store.', 404, 'ORDER_NOT_FOUND');
    const ownsOrder =
      ord.seller_id === store.id ||
      Boolean(
        await c.env.DB_ORDERS.prepare('SELECT id FROM order_items WHERE order_id = ? AND seller_id = ? LIMIT 1')
          .bind(orderId, store.id)
          .first()
      );
    if (!ownsOrder && session.role === 'seller') {
      throw new AppError('Order not found for your store.', 404, 'ORDER_NOT_FOUND');
    }
    if (ord.admin_verified_status !== 'APPROVED') {
      throw new AppError('Order must be verified by Admin Payment Verifier first.', 409, 'ADMIN_VERIFICATION_REQUIRED');
    }
    if (ord.seller_acceptance_status !== 'ACCEPTED') {
      throw new AppError('Please Accept the order before advancing fulfillment stage.', 409, 'SELLER_ACCEPTANCE_REQUIRED');
    }

    const markCodPaid = body.stage === 'Delivered' && ord.payment_channel === 'cod';
    const nextTracking = body.trackingNumber ?? ord.tracking_number ?? 'Pending';
    const nextCourier = body.courierPartner ?? ord.courier_partner ?? 'VKshop Logistics';
    const stmts: D1PreparedStatement[] = [
      c.env.DB_ORDERS.prepare(
        `UPDATE orders
         SET delivery_stage = ?,
             order_status = ?,
             payment_status = CASE WHEN ? = 1 THEN 'PAID' ELSE payment_status END,
             tracking_number = COALESCE(?, tracking_number),
             courier_partner = COALESCE(?, courier_partner),
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?`
      ).bind(
        body.stage,
        mapOrderStatus[body.stage] ?? ord.order_status,
        markCodPaid ? 1 : 0,
        body.trackingNumber ?? null,
        body.courierPartner ?? null,
        orderId
      ),
      c.env.DB_ORDERS.prepare(
        `INSERT INTO order_status_history (id, order_id, from_status, to_status, changed_by, note)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).bind(
        `osh_${crypto.randomUUID()}`,
        orderId,
        ord.order_status,
        mapWaEvent[body.stage] ?? body.stage,
        session.sub,
        `Seller updated stage to ${body.stage}`
      ),
    ];
    if (markCodPaid) {
      stmts.push(
        c.env.DB_ORDERS.prepare(
          `UPDATE payments SET status = 'PAID', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE order_id = ?`
        ).bind(orderId)
      );
    }
    await c.env.DB_ORDERS.batch(stmts);

    if (markCodPaid) {
      await creditSellerForOrder(c.env, orderId);
    }

    await Promise.all([
      enqueueLiveWhatsAppActivity(c.env, {
        eventType: mapWaEvent[body.stage] ?? 'SHIPPED',
        orderId,
        orderNumber: ord.order_number,
        customerId: ord.customer_id,
        customerName: ord.customer_name,
        sellerId: String(store.id),
        messageText: `VKSHOP Delivery Update: Your order ${ord.order_number} is now "${body.stage}"! Tracking ID: ${nextTracking} (${nextCourier}).`,
        metadata: { stage: body.stage, trackingNumber: nextTracking, courierPartner: nextCourier },
      }),
      publishRealtimeEvent(c.env, `customer:${ord.customer_id}`, 'ORDER_STATUS_UPDATED', {
        orderId,
        stage: body.stage,
        status: mapOrderStatus[body.stage] ?? ord.order_status,
      }),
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

  // Seller Reply to Order Complaint / Admin Warning
  app.post('/seller/complaints/:id/reply', async (c) => {
    const { store } = await requireApprovedSeller(c);
    const body = (await c.req.json()) as { reply: string; status?: 'Investigating' | 'Resolved' };
    const replyText = body.reply?.trim();
    if (!replyText) throw new AppError('Reply message cannot be empty.', 400, 'INVALID_REPLY');

    const comp = await c.env.DB_CONTROL.prepare('SELECT * FROM complaints WHERE id = ? AND seller_id = ?')
      .bind(c.req.param('id'), store.id)
      .first<Record<string, unknown>>();
    if (!comp) throw new AppError('Complaint not found for your store.', 404, 'NOT_FOUND');

    const nextStatus = body.status === 'Resolved' ? 'Resolved' : 'Investigating';
    const repliedAt = new Date().toISOString();
    await c.env.DB_CONTROL.prepare(
      'UPDATE complaints SET seller_reply = ?, seller_replied_at = ?, status = ? WHERE id = ?'
    )
      .bind(replyText, repliedAt, nextStatus, String(comp.id))
      .run();

    const customerId = comp.customer_id ? String(comp.customer_id) : null;
    const tasks: Promise<unknown>[] = [
      publishRealtimeEvent(c.env, 'admin:all', 'COMPLAINT_UPDATED', {
        complaintId: comp.id,
        sellerId: store.id,
        sellerReply: replyText,
        status: nextStatus,
      }),
      publishRealtimeEvent(c.env, `seller:${store.id}`, 'COMPLAINT_UPDATED', {
        complaintId: comp.id,
        sellerReply: replyText,
        status: nextStatus,
      }),
      enqueueLiveWhatsAppActivity(c.env, {
        eventType: 'COMPLAINT_SELLER_REPLY',
        orderId: String(comp.order_id || comp.id),
        orderNumber: String(comp.order_number || comp.id),
        customerId,
        customerName: String(comp.customer_name || store.store_name || 'Customer'),
        customerPhone: comp.customer_phone ? String(comp.customer_phone) : store.store_contact ? String(store.store_contact) : '',
        sellerId: String(store.id),
        messageText: `VKSHOP Seller Reply on Complaint (${comp.order_number || comp.id})\nStore: ${store.store_name}\nReply: ${replyText}\nStatus: ${nextStatus}`,
        metadata: { complaintId: comp.id, sellerId: store.id, status: nextStatus },
        notifyAdminBell: {
          title: `Seller Reply: ${store.store_name}`,
          message: `Replied on ${comp.order_number || comp.id}: ${replyText.slice(0, 120)}`,
          notifType: 'complaint_reply',
        },
      }),
    ];
    if (customerId) {
      tasks.push(
        publishRealtimeEvent(c.env, `customer:${customerId}`, 'COMPLAINT_UPDATED', {
          complaintId: comp.id,
          sellerReply: replyText,
          sellerRepliedAt: repliedAt,
          status: nextStatus,
        })
      );
    }
    await Promise.all(tasks);
    return c.json(okEnvelope({ id: comp.id, sellerReply: replyText, sellerRepliedAt: repliedAt, status: nextStatus }, c.get('requestId')));
  });

  // Seller Self-Trigger Weekly Sales Summary on WhatsApp
  app.post('/seller/weekly-sales-whatsapp', async (c) => {
    const { store } = await requireApprovedSeller(c);
    const sinceIso = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const agg = await c.env.DB_ORDERS.prepare(
      `SELECT COUNT(DISTINCT o.id) AS order_count,
              COALESCE(SUM(oi.line_total_paise), 0) AS gross_paise
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       WHERE COALESCE(oi.seller_id, o.seller_id) = ?
         AND o.created_at >= ?
         AND o.order_status NOT IN ('CANCELLED')
         AND o.payment_channel != 'wallet_topup'`
    )
      .bind(store.id, sinceIso)
      .first<{ order_count: number; gross_paise: number }>();

    const orderCount = Number(agg?.order_count ?? 0);
    const grossPaise = Number(agg?.gross_paise ?? 0);
    const commissionDuePaise = calculateCommissionDuePaise({
      total_sales_paise: Number(store.total_sales_paise ?? 0),
      sales_at_last_commission_paise: Number(store.sales_at_last_commission_paise ?? 0),
      commission_percentage: Number(store.commission_percentage ?? 10),
      commission_carryover_paise: Number(store.commission_carryover_paise ?? 0),
    });

    await enqueueLiveWhatsAppActivity(c.env, {
      eventType: 'WEEKLY_SELLER_SALES',
      orderId: `weekly-${store.id}-${sinceIso.slice(0, 10)}`,
      orderNumber: `WEEKLY-${sinceIso.slice(0, 10)}`,
      customerName: String(store.store_name || 'Seller'),
      customerPhone: store.store_contact ? String(store.store_contact) : '',
      sellerId: String(store.id),
      messageText: `VKSHOP Weekly Sales Report (${store.store_name})\nPeriod: Last 7 Days\nOrders: ${orderCount}\n7-Day Gross Sales: ${formatINR(grossPaise)}\nLifetime Sales: ${formatINR(Number(store.total_sales_paise ?? 0))}\nCommission Due: ${formatINR(commissionDuePaise)}`,
      metadata: { storeId: store.id, orderCount, grossPaise, commissionDuePaise },
      notifyAdminBell: {
        title: `Weekly Sales WA: ${store.store_name}`,
        message: `${orderCount} orders | ${formatINR(grossPaise)} in last 7 days`,
        notifType: 'weekly_sales',
      },
    });
    return c.json(okEnvelope({ dispatched: true, orderCount, grossPaise, commissionDuePaise }, c.get('requestId')));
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
