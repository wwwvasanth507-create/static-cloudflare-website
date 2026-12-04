import { hashPassword, hasPermission } from '@vkshop/auth';
import {
  AppError,
  buildWhatsAppDeepLink,
  calculateCommissionDuePaise,
  formatINR,
  lockInCommissionRateChange,
  okEnvelope,
} from '@vkshop/shared';
import { Hono } from 'hono';
import { scheduleCatalogSync, syncCatalogToR2Snapshot } from '../../catalog-service/src/r2-catalog.ts';
import type { GatewayVariables, VkshopEnv } from '../../gateway/src/env.ts';
import { publishRealtimeEvent } from '../../notification-service/src/index.ts';
import {
  WHATSAPP_ACTIVITY_EVENTS,
  enqueueLiveWhatsAppActivity,
  getWhatsAppActivityConfig,
  invalidateWhatsAppConfigCache,
} from '../../notification-service/src/whatsapp.ts';
import { broadcastDeletesToPeers, type DeleteTombstone } from '../../infra-service/src/cluster-mesh.ts';
import { createStorageRouter } from '../../storage-service/src/index.ts';
import { buildSellerAgreementHtml, buildSellerAgreementPdf } from './seller-agreement.ts';

function generateReadableTempPassword(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const rnd = new Uint8Array(8);
  crypto.getRandomValues(rnd);
  let raw = '';
  for (let i = 0; i < rnd.length; i += 1) {
    raw += chars[rnd[i] % chars.length];
  }
  return `VK-${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}

const DEFAULT_REWARD_SETTINGS = {
  enableRewards: true,
  pointsPer100Inr: 10,
  pointValuePaise: 100,
  maxRedeemPercent: 100,
  minOrderForRewardsPaise: 0,
};

export async function dispatchWeeklySellerSalesWhatsApp(
  env: VkshopEnv,
  targetStoreId?: string | null
): Promise<{ sentCount: number; summaries: Array<{ storeId: string; storeName: string; orderCount: number; grossPaise: number }> }> {
  const sinceIso = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const storesRes = targetStoreId
    ? await env.DB_CONTROL.prepare("SELECT * FROM store_profiles WHERE id = ? AND status = 'Approved'").bind(targetStoreId).all<Record<string, unknown>>()
    : await env.DB_CONTROL.prepare("SELECT * FROM store_profiles WHERE status = 'Approved' AND is_active = 1").all<Record<string, unknown>>();
  const stores = storesRes.results ?? [];
  const salesRes = await env.DB_ORDERS.prepare(
    `SELECT COALESCE(oi.seller_id, o.seller_id) AS sid,
            COUNT(DISTINCT o.id) AS order_count,
            COALESCE(SUM(oi.line_total_paise), 0) AS gross_paise
     FROM order_items oi
     JOIN orders o ON o.id = oi.order_id
     WHERE o.created_at >= ?
       AND o.order_status NOT IN ('CANCELLED')
       AND o.payment_channel != 'wallet_topup'
     GROUP BY COALESCE(oi.seller_id, o.seller_id)`
  )
    .bind(sinceIso)
    .all<{ sid: string | null; order_count: number; gross_paise: number }>();

  const salesMap = new Map<string, { orderCount: number; grossPaise: number }>();
  for (const r of salesRes.results ?? []) {
    if (r.sid) salesMap.set(r.sid, { orderCount: Number(r.order_count || 0), grossPaise: Number(r.gross_paise || 0) });
  }

  const summaries: Array<{ storeId: string; storeName: string; orderCount: number; grossPaise: number }> = [];
  for (const store of stores) {
    const storeId = String(store.id);
    const storeName = String(store.store_name || storeId);
    const agg = salesMap.get(storeId) ?? { orderCount: 0, grossPaise: 0 };
    const commissionDuePaise = calculateCommissionDuePaise({
      total_sales_paise: Number(store.total_sales_paise ?? 0),
      sales_at_last_commission_paise: Number(store.sales_at_last_commission_paise ?? 0),
      commission_percentage: Number(store.commission_percentage ?? 10),
      commission_carryover_paise: Number(store.commission_carryover_paise ?? 0),
    });
    summaries.push({ storeId, storeName, orderCount: agg.orderCount, grossPaise: agg.grossPaise });
    await enqueueLiveWhatsAppActivity(env, {
      eventType: 'WEEKLY_SELLER_SALES',
      orderId: `weekly-${storeId}-${sinceIso.slice(0, 10)}`,
      orderNumber: `WEEKLY-${sinceIso.slice(0, 10)}`,
      customerName: storeName,
      customerPhone: store.store_contact ? String(store.store_contact) : '',
      sellerId: storeId,
      messageText: `VKSHOP Weekly Sales Report (${storeName})\nPeriod: Last 7 Days\nOrders: ${agg.orderCount}\n7-Day Gross Sales: ${formatINR(agg.grossPaise)}\nLifetime Sales: ${formatINR(Number(store.total_sales_paise ?? 0))}\nCommission Due: ${formatINR(commissionDuePaise)}`,
      metadata: { storeId, storeName, ...agg, commissionDuePaise },
      notifyAdminBell: {
        title: `Weekly Sales WA: ${storeName}`,
        message: `${agg.orderCount} orders | ${formatINR(agg.grossPaise)} in last 7 days`,
        notifType: 'weekly_sales',
      },
    });
  }
  return { sentCount: summaries.length, summaries };
}

function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
}

function requireAdminPerm(
  session: GatewayVariables['session'],
  perm: string,
  requireSuperAdmin = false
): NonNullable<GatewayVariables['session']> {
  if (!session) throw new AppError('Authentication required.', 401, 'UNAUTHORIZED');
  if (requireSuperAdmin && session.role !== 'super_admin' && session.role !== 'admin') {
    throw new AppError('Super Admin privileges required.', 403, 'FORBIDDEN');
  }
  if (!['super_admin', 'admin', 'sub_admin'].includes(session.role)) {
    throw new AppError('Admin access required.', 403, 'FORBIDDEN');
  }
  if (!hasPermission(session.role, perm, session.permissions)) {
    throw new AppError(`Missing permission: ${perm}`, 403, 'FORBIDDEN');
  }
  return session;
}

export function createAdminRoutes() {
  const app = new Hono<{ Bindings: VkshopEnv; Variables: GatewayVariables }>();

  // Admin Extended Overview (Sales Series + Pending Sellers + Open Reports + Unread Feedbacks + WhatsApp Badge)
  app.get('/admin/vkshop-summary', async (c) => {
    requireAdminPerm(c.get('session'), 'analytics:read');
    const [
      sellersRes,
      brandsRes,
      bannersRes,
      noticesRes,
      feedbackRes,
      commPayRes,
      commRptRes,
      complaintsRes,
      returnsRes,
      subAdminsRes,
      featuresRow,
      rewardSettingsRow,
      notifCountRow,
      waPendingRow,
      recentOrdersRes,
      pwdResetRes,
    ] = await Promise.all([
      c.env.DB_CONTROL.prepare('SELECT * FROM store_profiles ORDER BY created_at DESC').all(),
      c.env.DB_CATALOG.prepare('SELECT * FROM brands ORDER BY name ASC').all(),
      c.env.DB_CONTROL.prepare('SELECT * FROM banners ORDER BY sort_order ASC, created_at DESC').all(),
      c.env.DB_CONTROL.prepare('SELECT * FROM seller_notices ORDER BY created_at DESC LIMIT 30').all(),
      c.env.DB_CONTROL.prepare('SELECT * FROM seller_feedbacks ORDER BY created_at DESC LIMIT 50').all(),
      c.env.DB_CONTROL.prepare(
        `SELECT cp.*, sp.store_name FROM commission_payments cp
         JOIN store_profiles sp ON sp.id = cp.store_id ORDER BY cp.created_at DESC LIMIT 50`
      ).all(),
      c.env.DB_CONTROL.prepare(
        `SELECT cr.*, sp.store_name FROM commission_reports cr
         JOIN store_profiles sp ON sp.id = cr.store_id ORDER BY cr.created_at DESC LIMIT 50`
      ).all(),
      c.env.DB_CONTROL.prepare('SELECT * FROM complaints ORDER BY created_at DESC LIMIT 50').all(),
      c.env.DB_ORDERS.prepare(
        `SELECT rr.*, o.order_number, o.customer_name FROM return_requests rr
         JOIN orders o ON o.id = rr.order_id ORDER BY rr.created_at DESC LIMIT 50`
      ).all(),
      c.env.DB_CONTROL.prepare(
        `SELECT id, name, username, email, role_code, staff_type, custom_permissions_json, is_active, created_at
         FROM admin_users WHERE staff_type = 'sub_admin' OR role_code IN ('admin', 'payment_verifier') ORDER BY created_at DESC`
      ).all(),
      c.env.DB_CONTROL.prepare("SELECT setting_value_json FROM system_settings WHERE setting_key = 'platform_features'").first<{ setting_value_json: string }>(),
      c.env.DB_CONTROL.prepare("SELECT setting_value_json FROM system_settings WHERE setting_key = 'reward_settings'").first<{ setting_value_json: string }>(),
      c.env.DB_CONTROL.prepare('SELECT COUNT(*) AS cnt FROM admin_notifications WHERE is_read = 0').first<{ cnt: number }>(),
      c.env.DB_CONTROL.prepare("SELECT COUNT(*) AS cnt FROM whatsapp_messages WHERE status = 'PENDING'").first<{ cnt: number }>(),
      c.env.DB_ORDERS.prepare("SELECT total_paise, created_at, order_status FROM orders WHERE order_status != 'CANCELLED' ORDER BY created_at DESC LIMIT 200").all(),
      c.env.DB_CONTROL.prepare(
        `SELECT * FROM password_reset_requests
         ORDER BY CASE status WHEN 'PENDING' THEN 0 WHEN 'TEMP_SENT' THEN 1 ELSE 2 END, created_at DESC LIMIT 60`
      ).all().catch(() => ({ results: [] })),
    ]);

    const stores = (sellersRes.results ?? []).map((s) => ({
      ...s,
      commissionDuePaise: calculateCommissionDuePaise({
        total_sales_paise: Number(s.total_sales_paise ?? 0),
        sales_at_last_commission_paise: Number(s.sales_at_last_commission_paise ?? 0),
        commission_percentage: Number(s.commission_percentage ?? 10),
        commission_carryover_paise: Number(s.commission_carryover_paise ?? 0),
      }),
    }));

    const rawComplaints = (complaintsRes.results ?? []) as Array<Record<string, unknown>>;
    const compOrderIds = Array.from(new Set(rawComplaints.map((cmp) => cmp.order_id).filter(Boolean).map(String)));
    const compOrderNumMap = new Map<string, string>();
    if (compOrderIds.length > 0) {
      const ordRows = await c.env.DB_ORDERS.prepare(
        `SELECT id, order_number FROM orders WHERE id IN (${compOrderIds.map(() => '?').join(',')})`
      )
        .bind(...compOrderIds)
        .all<{ id: string; order_number: string }>();
      for (const r of ordRows.results ?? []) compOrderNumMap.set(r.id, r.order_number);
    }
    const enrichedComplaints = rawComplaints.map((cmp) => ({
      ...cmp,
      order_number: cmp.order_id ? (compOrderNumMap.get(String(cmp.order_id)) ?? null) : null,
    }));

    return c.json(
      okEnvelope(
        {
          stores,
          brands: brandsRes.results ?? [],
          banners: bannersRes.results ?? [],
          notices: noticesRes.results ?? [],
          feedbacks: feedbackRes.results ?? [],
          commissionPayments: commPayRes.results ?? [],
          commissionReports: commRptRes.results ?? [],
          complaints: enrichedComplaints,
          returns: returnsRes.results ?? [],
          staffUsers: subAdminsRes.results ?? [],
          platformFeatures: featuresRow ? JSON.parse(featuresRow.setting_value_json) : {},
          rewardSettings: rewardSettingsRow
            ? { ...DEFAULT_REWARD_SETTINGS, ...(JSON.parse(rewardSettingsRow.setting_value_json) as Record<string, unknown>) }
            : DEFAULT_REWARD_SETTINGS,
          unreadNotifications: notifCountRow?.cnt ?? 0,
          pendingWhatsappCount: waPendingRow?.cnt ?? 0,
          recentOrdersSample: recentOrdersRes.results ?? [],
          passwordResetRequests: pwdResetRes.results ?? [],
        },
        c.get('requestId')
      )
    );
  });

  // Seller Legal KYC Agreement (View First Gate + Anytime Downloadable PDF)
  app.get('/admin/sellers/:id/agreement-pdf', async (c) => {
    const actor = requireAdminPerm(c.get('session'), 'sellers:*');
    const storeId = c.req.param('id');
    const store = await c.env.DB_CONTROL.prepare('SELECT * FROM store_profiles WHERE id = ?')
      .bind(storeId)
      .first<Record<string, unknown>>();
    if (!store) throw new AppError('Seller store not found.', 404, 'STORE_NOT_FOUND');

    const viewedAt = new Date().toISOString();
    await c.env.DB_CONTROL.batch([
      c.env.DB_CONTROL.prepare(
        `UPDATE store_profiles
         SET agreement_viewed_at = COALESCE(agreement_viewed_at, ?),
             agreement_viewed_by = COALESCE(agreement_viewed_by, ?),
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?`
      ).bind(viewedAt, actor.name || actor.email || actor.sub, storeId),
      c.env.DB_CONTROL.prepare(
        `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json)
         VALUES (?, ?, ?, 'SELLER_AGREEMENT_VIEWED', 'store_profile', ?, ?)`
      ).bind(`aud_${crypto.randomUUID()}`, actor.sub, actor.role, storeId, JSON.stringify({ format: c.req.query('format') || 'pdf' })),
    ]);

    const format = (c.req.query('format') || 'pdf').toLowerCase();
    const viewerLabel = actor.name || actor.email || actor.sub;
    if (format === 'html') {
      const html = buildSellerAgreementHtml(store, viewerLabel);
      return new Response(html, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }
    if (format === 'json') {
      const html = buildSellerAgreementHtml(store, viewerLabel);
      return c.json(okEnvelope({ storeId, agreementViewedAt: String(store.agreement_viewed_at || viewedAt), html }, c.get('requestId')));
    }

    const pdfBytes = buildSellerAgreementPdf(store, viewerLabel);
    const safeSlug = slugify(String(store.store_slug || store.store_name || storeId)) || 'seller';
    const pdfBuf = pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength) as ArrayBuffer;
    return new Response(pdfBuf, {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="VKSHOP-Seller-Agreement-${safeSlug}.pdf"`,
        'Cache-Control': 'no-store',
      },
    });
  });

  app.post('/admin/sellers/:id/view-agreement', async (c) => {
    const actor = requireAdminPerm(c.get('session'), 'sellers:*');
    const storeId = c.req.param('id');
    const store = await c.env.DB_CONTROL.prepare('SELECT * FROM store_profiles WHERE id = ?')
      .bind(storeId)
      .first<Record<string, unknown>>();
    if (!store) throw new AppError('Seller store not found.', 404, 'STORE_NOT_FOUND');

    const viewedAt = String(store.agreement_viewed_at || new Date().toISOString());
    const viewerLabel = String(store.agreement_viewed_by || actor.name || actor.email || actor.sub);
    await c.env.DB_CONTROL.batch([
      c.env.DB_CONTROL.prepare(
        `UPDATE store_profiles
         SET agreement_viewed_at = COALESCE(agreement_viewed_at, ?),
             agreement_viewed_by = COALESCE(agreement_viewed_by, ?),
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?`
      ).bind(viewedAt, viewerLabel, storeId),
      c.env.DB_CONTROL.prepare(
        `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json)
         VALUES (?, ?, ?, 'SELLER_AGREEMENT_VIEWED', 'store_profile', ?, '{}')`
      ).bind(`aud_${crypto.randomUUID()}`, actor.sub, actor.role, storeId),
    ]);
    const html = buildSellerAgreementHtml(store, viewerLabel);
    return c.json(okEnvelope({ storeId, agreementViewedAt: viewedAt, agreementViewedBy: viewerLabel, html }, c.get('requestId')));
  });

  // Seller KYC Approval / Rejection / Suspension (Requires Legal Agreement First-View Gate)
  app.post('/admin/sellers/:id/approve', async (c) => {
    const actor = requireAdminPerm(c.get('session'), 'sellers:*');
    const storeId = c.req.param('id');
    const store = await c.env.DB_CONTROL.prepare('SELECT * FROM store_profiles WHERE id = ?')
      .bind(storeId)
      .first<Record<string, unknown>>();
    if (!store) throw new AppError('Seller store not found.', 404, 'STORE_NOT_FOUND');
    if (!store.agreement_viewed_at) {
      throw new AppError(
        'Please view the Seller Legal KYC Agreement PDF first before accepting or rejecting this seller.',
        409,
        'AGREEMENT_VIEW_REQUIRED'
      );
    }

    await c.env.DB_CONTROL.batch([
      c.env.DB_CONTROL.prepare(
        `UPDATE store_profiles SET status = 'Approved', commission_payment_status = 'Paid', rejection_reason = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
      ).bind(storeId),
      c.env.DB_CONTROL.prepare(
        `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json)
         VALUES (?, ?, ?, 'SELLER_APPROVED', 'store_profile', ?, '{}')`
      ).bind(`aud_${crypto.randomUUID()}`, actor.sub, actor.role, storeId),
    ]);
    await Promise.all([
      syncCatalogToR2Snapshot(c.env),
      publishRealtimeEvent(c.env, `seller:${storeId}`, 'SELLER_APPROVED', { storeId }),
      publishRealtimeEvent(c.env, 'public', 'STORES_UPDATED', { storeId, status: 'Approved' }),
      enqueueLiveWhatsAppActivity(c.env, {
        eventType: 'SELLER_APPROVED',
        orderId: storeId,
        orderNumber: String(store.store_name || storeId),
        customerName: String(store.owner_name || store.store_name || 'Seller'),
        customerPhone: store.store_contact ? String(store.store_contact) : '',
        sellerId: storeId,
        messageText: `VKSHOP Seller Approved!\nStore: ${store.store_name}\nOwner: ${store.owner_name}\nStatus: Approved & Active\nYour KYC Legal Agreement is archived by Admin. You can now add products and receive orders.`,
        metadata: { storeId, status: 'Approved', approvedBy: actor.name },
        notifyAdminBell: {
          title: `Seller Approved: ${store.store_name}`,
          message: `Approved by ${actor.name} after Legal Agreement review.`,
          notifType: 'seller_approved',
        },
      }),
    ]);
    return c.json(okEnvelope({ storeId, status: 'Approved' }, c.get('requestId')));
  });

  app.post('/admin/sellers/:id/reject', async (c) => {
    const actor = requireAdminPerm(c.get('session'), 'sellers:*');
    const storeId = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as { reason?: string; status?: 'Rejected' | 'Suspended' | 'Approved' };
    const status = body.status === 'Suspended' ? 'Suspended' : body.status === 'Approved' ? 'Approved' : 'Rejected';
    const store = await c.env.DB_CONTROL.prepare('SELECT * FROM store_profiles WHERE id = ?')
      .bind(storeId)
      .first<Record<string, unknown>>();
    if (!store) throw new AppError('Seller store not found.', 404, 'STORE_NOT_FOUND');

    if ((status === 'Approved' || (store.status === 'Pending' && status === 'Rejected')) && !store.agreement_viewed_at) {
      throw new AppError(
        'Please view the Seller Legal KYC Agreement PDF first before accepting or rejecting this pending seller.',
        409,
        'AGREEMENT_VIEW_REQUIRED'
      );
    }

    const reasonText = status === 'Approved' ? null : (body.reason?.trim() || `${status} by Admin`);
    await c.env.DB_CONTROL.batch([
      c.env.DB_CONTROL.prepare(
        `UPDATE store_profiles SET status = ?, rejection_reason = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
      ).bind(status, reasonText, storeId),
      c.env.DB_CONTROL.prepare(
        `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json)
         VALUES (?, ?, ?, 'SELLER_REJECTED', 'store_profile', ?, ?)`
      ).bind(`aud_${crypto.randomUUID()}`, actor.sub, actor.role, storeId, JSON.stringify({ status, reason: reasonText })),
    ]);

    const waEvent = status === 'Approved' ? 'SELLER_APPROVED' : status === 'Suspended' ? 'SELLER_SUSPENDED' : 'SELLER_REJECTED';
    await Promise.all([
      syncCatalogToR2Snapshot(c.env),
      publishRealtimeEvent(c.env, `seller:${storeId}`, waEvent, { storeId, status, reason: reasonText }),
      publishRealtimeEvent(c.env, 'public', 'STORES_UPDATED', { storeId, status }),
      enqueueLiveWhatsAppActivity(c.env, {
        eventType: waEvent,
        orderId: storeId,
        orderNumber: String(store.store_name || storeId),
        customerName: String(store.owner_name || store.store_name || 'Seller'),
        customerPhone: store.store_contact ? String(store.store_contact) : '',
        sellerId: storeId,
        messageText: `VKSHOP Seller Status Update\nStore: ${store.store_name}\nStatus: ${status}${reasonText ? `\nReason: ${reasonText}` : ''}`,
        metadata: { storeId, status, reason: reasonText },
        notifyAdminBell: {
          title: `Seller ${status}: ${store.store_name}`,
          message: reasonText || `Updated by ${actor.name}`,
          notifType: 'seller_status',
        },
      }),
    ]);
    return c.json(okEnvelope({ storeId, status, reason: reasonText }, c.get('requestId')));
  });

  // Super Admin: Permanently Delete a Store and ALL Store Products, Media (R2), Orders, Inventory & Records Across All DBs
  app.delete('/admin/sellers/:id', async (c) => {
    const actor = requireAdminPerm(c.get('session'), 'sellers:*', true);
    const storeId = c.req.param('id');
    if (storeId === 'store-vkshop-official') {
      throw new AppError('Official VKSHOP flagship store cannot be permanently deleted.', 400, 'PROTECTED_STORE');
    }

    const store = await c.env.DB_CONTROL.prepare('SELECT * FROM store_profiles WHERE id = ?')
      .bind(storeId)
      .first<Record<string, unknown>>();
    if (!store) throw new AppError('Store not found.', 404, 'STORE_NOT_FOUND');

    // 1. Gather all store products, product media, orders, and store-level R2 asset keys
    const [prodRows, cpRows, crRows, verifRows, orderRows, itemOrderRows] = await Promise.all([
      c.env.DB_CATALOG.prepare('SELECT id, sku FROM products WHERE seller_id = ?')
        .bind(storeId)
        .all<{ id: string; sku: string }>(),
      c.env.DB_CONTROL.prepare('SELECT screenshot_key FROM commission_payments WHERE store_id = ?')
        .bind(storeId)
        .all<{ screenshot_key: string | null }>(),
      c.env.DB_CONTROL.prepare('SELECT proof_file_key FROM commission_reports WHERE store_id = ?')
        .bind(storeId)
        .all<{ proof_file_key: string | null }>(),
      c.env.DB_CONTROL.prepare('SELECT id FROM seller_verifiers WHERE store_id = ?')
        .bind(storeId)
        .all<{ id: string }>(),
      c.env.DB_ORDERS.prepare('SELECT id FROM orders WHERE seller_id = ?')
        .bind(storeId)
        .all<{ id: string }>(),
      c.env.DB_ORDERS.prepare('SELECT DISTINCT order_id FROM order_items WHERE seller_id = ?')
        .bind(storeId)
        .all<{ order_id: string }>(),
    ]);

    const productIds = (prodRows.results ?? []).map((p) => p.id);
    const orderIds = Array.from(
      new Set([
        ...(orderRows.results ?? []).map((o) => o.id),
        ...(itemOrderRows.results ?? []).map((o) => o.order_id),
      ])
    );

    const r2ObjectIds = new Set<string>();
    const r2ObjectKeys = new Set<string>();

    for (const k of ['logo_key', 'banner_key', 'aadhaar_front_key', 'aadhaar_back_key', 'photo_key', 'signature_key', 'qr_code_key']) {
      const val = String(store[k] || '').trim();
      if (val) {
        r2ObjectIds.add(val);
        r2ObjectKeys.add(val);
      }
    }
    for (const r of cpRows.results ?? []) {
      if (r.screenshot_key) {
        r2ObjectIds.add(r.screenshot_key);
        r2ObjectKeys.add(r.screenshot_key);
      }
    }
    for (const r of crRows.results ?? []) {
      if (r.proof_file_key) {
        r2ObjectIds.add(r.proof_file_key);
        r2ObjectKeys.add(r.proof_file_key);
      }
    }

    for (const pid of productIds) {
      const mediaRes = await c.env.DB_CATALOG.prepare(
        'SELECT storage_object_id, object_key FROM product_media WHERE product_id = ?'
      )
        .bind(pid)
        .all<{ storage_object_id: string; object_key: string }>();
      for (const m of mediaRes.results ?? []) {
        if (m.storage_object_id) r2ObjectIds.add(m.storage_object_id);
        if (m.object_key) r2ObjectKeys.add(m.object_key);
      }
    }

    for (const oid of orderIds) {
      const invRes = await c.env.DB_ORDERS.prepare(
        'SELECT storage_object_id, object_key FROM invoices WHERE order_id = ?'
      )
        .bind(oid)
        .all<{ storage_object_id: string | null; object_key: string | null }>();
      for (const inv of invRes.results ?? []) {
        if (inv.storage_object_id) r2ObjectIds.add(inv.storage_object_id);
        if (inv.object_key) r2ObjectKeys.add(inv.object_key);
      }
    }

    // Also include any remaining storage_objects uploaded by the store or tied to its entities
    const extraStorageRes = await c.env.DB_CONTROL.prepare(
      'SELECT id, object_key FROM storage_objects WHERE entity_id = ? OR uploaded_by = ?'
    )
      .bind(storeId, storeId)
      .all<{ id: string; object_key: string }>();
    for (const sObj of extraStorageRes.results ?? []) {
      r2ObjectIds.add(sObj.id);
      r2ObjectKeys.add(sObj.object_key);
    }

    // 2. Permanently delete R2 objects across primary/external buckets & reclaim capacity
    const storageRouter = createStorageRouter(c.env);
    const r2Cleanup = await storageRouter.deleteStoredObjects({
      objectIds: Array.from(r2ObjectIds),
      objectKeys: Array.from(r2ObjectKeys),
    });

    // 3. Permanently purge all store & product records across Inventory, Orders, Customers, Catalog & Control DBs
    const invStmts: D1PreparedStatement[] = [];
    const ordStmts: D1PreparedStatement[] = [];
    const custStmts: D1PreparedStatement[] = [];

    for (const pid of productIds) {
      invStmts.push(c.env.DB_INVENTORY.prepare('DELETE FROM inventory WHERE product_id = ?').bind(pid));
      ordStmts.push(c.env.DB_ORDERS.prepare('DELETE FROM cart_items WHERE product_id = ?').bind(pid));
      custStmts.push(
        c.env.DB_CUSTOMERS.prepare('DELETE FROM customer_wishlists WHERE product_id = ?').bind(pid),
        c.env.DB_CUSTOMERS.prepare('DELETE FROM recently_viewed WHERE product_id = ?').bind(pid)
      );
    }

    ordStmts.push(
      c.env.DB_ORDERS.prepare('DELETE FROM return_requests WHERE seller_id = ?').bind(storeId),
      c.env.DB_ORDERS.prepare('DELETE FROM order_items WHERE seller_id = ?').bind(storeId),
      c.env.DB_ORDERS.prepare('DELETE FROM orders WHERE seller_id = ?').bind(storeId)
    );
    for (const oid of orderIds) {
      invStmts.push(c.env.DB_INVENTORY.prepare('DELETE FROM stock_reservations WHERE order_id = ?').bind(oid));
    }

    const ctrlStmts: D1PreparedStatement[] = [
      c.env.DB_CONTROL.prepare('DELETE FROM portal_sessions WHERE actor_id = ?').bind(storeId),
      c.env.DB_CONTROL.prepare('DELETE FROM whatsapp_messages WHERE seller_id = ?').bind(storeId),
      c.env.DB_CONTROL.prepare('DELETE FROM complaints WHERE seller_id = ?').bind(storeId),
      c.env.DB_CONTROL.prepare('DELETE FROM seller_notices WHERE seller_id = ?').bind(storeId),
      c.env.DB_CONTROL.prepare('DELETE FROM seller_feedbacks WHERE store_id = ?').bind(storeId),
      c.env.DB_CONTROL.prepare('DELETE FROM commission_reports WHERE store_id = ?').bind(storeId),
      c.env.DB_CONTROL.prepare('DELETE FROM commission_payments WHERE store_id = ?').bind(storeId),
      c.env.DB_CONTROL.prepare('DELETE FROM seller_verifiers WHERE store_id = ?').bind(storeId),
      c.env.DB_CONTROL.prepare('DELETE FROM store_profiles WHERE id = ?').bind(storeId),
      c.env.DB_CONTROL.prepare(
        `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json)
         VALUES (?, ?, ?, 'STORE_PERMANENTLY_DELETED', 'store_profile', ?, ?)`
      ).bind(
        `aud_${crypto.randomUUID()}`,
        actor.sub,
        actor.role,
        storeId,
        JSON.stringify({
          storeName: store.store_name,
          deletedProducts: productIds.length,
          deletedR2Objects: r2Cleanup.deletedCount,
          freedBytes: r2Cleanup.freedBytes,
        })
      ),
    ];
    for (const v of verifRows.results ?? []) {
      ctrlStmts.unshift(c.env.DB_CONTROL.prepare('DELETE FROM portal_sessions WHERE actor_id = ?').bind(v.id));
    }

    await Promise.all([
      invStmts.length > 0 ? c.env.DB_INVENTORY.batch(invStmts) : Promise.resolve(),
      ordStmts.length > 0 ? c.env.DB_ORDERS.batch(ordStmts) : Promise.resolve(),
      custStmts.length > 0 ? c.env.DB_CUSTOMERS.batch(custStmts) : Promise.resolve(),
      c.env.DB_CATALOG.prepare('DELETE FROM products WHERE seller_id = ?').bind(storeId).run(),
      c.env.DB_CONTROL.batch(ctrlStmts),
    ]);

    const peerDeleteTombstones: DeleteTombstone[] = [
      { domain: 'control', table: 'store_profiles', column: 'id', value: storeId },
      { domain: 'control', table: 'whatsapp_messages', column: 'seller_id', value: storeId },
      { domain: 'control', table: 'complaints', column: 'seller_id', value: storeId },
      { domain: 'control', table: 'seller_notices', column: 'seller_id', value: storeId },
      { domain: 'control', table: 'seller_feedbacks', column: 'store_id', value: storeId },
      { domain: 'control', table: 'commission_reports', column: 'store_id', value: storeId },
      { domain: 'control', table: 'commission_payments', column: 'store_id', value: storeId },
      { domain: 'control', table: 'seller_verifiers', column: 'store_id', value: storeId },
      { domain: 'catalog', table: 'products', column: 'seller_id', value: storeId },
      ...orderIds.map((oid) => ({ domain: 'orders' as const, table: 'orders', column: 'id', value: oid })),
      ...orderIds.map((oid) => ({ domain: 'inventory' as const, table: 'stock_reservations', column: 'order_id', value: oid })),
    ];

    await Promise.all([
      syncCatalogToR2Snapshot(c.env),
      broadcastDeletesToPeers(c.env, peerDeleteTombstones, Array.from(r2ObjectKeys)).catch(() => {}),
      publishRealtimeEvent(c.env, 'public', 'STORE_DELETED', { storeId, deletedProducts: productIds.length }),
      publishRealtimeEvent(c.env, 'admin:all', 'STORE_DELETED', { storeId, storeName: store.store_name }),
    ]);

    return c.json(
      okEnvelope(
        {
          deleted: true,
          storeId,
          storeName: store.store_name,
          deletedProducts: productIds.length,
          deletedR2Objects: r2Cleanup.deletedCount,
          freedBytes: r2Cleanup.freedBytes,
        },
        c.get('requestId')
      )
    );
  });

  // Individual Store Commission Rate Update (uses exact VKShop lock_in_commission_rate_change!)
  app.post('/admin/sellers/:id/commission', async (c) => {
    const actor = requireAdminPerm(c.get('session'), 'commissions:*');
    const storeId = c.req.param('id');
    const { commissionPercentage } = (await c.req.json()) as { commissionPercentage: number };
    const newPct = Math.max(0, Math.min(80, Number(commissionPercentage)));
    const store = await c.env.DB_CONTROL.prepare('SELECT * FROM store_profiles WHERE id = ?')
      .bind(storeId)
      .first<{
        total_sales_paise: number;
        sales_at_last_commission_paise: number;
        commission_percentage: number;
        commission_carryover_paise: number;
      }>();
    if (!store) throw new AppError('Store not found.', 404, 'STORE_NOT_FOUND');

    const locked = lockInCommissionRateChange(store, newPct);
    await c.env.DB_CONTROL.prepare(
      `UPDATE store_profiles
       SET commission_percentage = ?, sales_at_last_commission_paise = ?, commission_carryover_paise = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ?`
    )
      .bind(locked.commission_percentage, locked.sales_at_last_commission_paise, locked.commission_carryover_paise, storeId)
      .run();
    await c.env.DB_CONTROL.prepare(
      `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json)
       VALUES (?, ?, ?, 'COMMISSION_RATE_CHANGED', 'store_profile', ?, ?)`
    )
      .bind(`aud_${crypto.randomUUID()}`, actor.sub, actor.role, storeId, JSON.stringify({ newPct, carryoverPaise: locked.commission_carryover_paise }))
      .run();
    return c.json(okEnvelope({ storeId, ...locked, commissionDuePaise: calculateCommissionDuePaise(locked) }, c.get('requestId')));
  });

  // Global Commission Rate Change (locks carryover on EVERY store before changing %)
  app.post('/admin/commissions/global-rate', async (c) => {
    requireAdminPerm(c.get('session'), 'commissions:*', true);
    const { commissionPercentage } = (await c.req.json()) as { commissionPercentage: number };
    const newPct = Math.max(0, Math.min(80, Number(commissionPercentage)));
    const allStores = await c.env.DB_CONTROL.prepare(
      'SELECT id, total_sales_paise, sales_at_last_commission_paise, commission_percentage, commission_carryover_paise FROM store_profiles'
    ).all<{
      id: string;
      total_sales_paise: number;
      sales_at_last_commission_paise: number;
      commission_percentage: number;
      commission_carryover_paise: number;
    }>();

    const stmts: D1PreparedStatement[] = [];
    for (const st of allStores.results ?? []) {
      const locked = lockInCommissionRateChange(st, newPct);
      stmts.push(
        c.env.DB_CONTROL.prepare(
          `UPDATE store_profiles SET commission_percentage = ?, sales_at_last_commission_paise = ?, commission_carryover_paise = ? WHERE id = ?`
        ).bind(locked.commission_percentage, locked.sales_at_last_commission_paise, locked.commission_carryover_paise, st.id)
      );
    }
    if (stmts.length > 0) await c.env.DB_CONTROL.batch(stmts);
    return c.json(okEnvelope({ updatedStores: stmts.length, globalCommissionPercent: newPct }, c.get('requestId')));
  });

  app.post('/admin/sellers/:id/request-commission', async (c) => {
    requireAdminPerm(c.get('session'), 'commissions:*');
    await c.env.DB_CONTROL.prepare(
      `UPDATE store_profiles SET commission_payment_status = 'Requested', commission_requested_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
    )
      .bind(c.req.param('id'))
      .run();
    return c.json(okEnvelope({ requested: true }, c.get('requestId')));
  });

  app.post('/admin/commission-payments/:id/approve', async (c) => {
    const actor = requireAdminPerm(c.get('session'), 'commissions:*');
    const cp = await c.env.DB_CONTROL.prepare('SELECT * FROM commission_payments WHERE id = ?')
      .bind(c.req.param('id'))
      .first<{ id: string; store_id: string; amount_paise: number }>();
    if (!cp) throw new AppError('Commission payment not found.', 404, 'NOT_FOUND');
    await c.env.DB_CONTROL.batch([
      c.env.DB_CONTROL.prepare(
        `UPDATE commission_payments SET status = 'Paid', reviewed_by = ?, reviewed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
      ).bind(actor.sub, cp.id),
      c.env.DB_CONTROL.prepare(
        `UPDATE store_profiles SET sales_at_last_commission_paise = total_sales_paise, commission_carryover_paise = 0,
         commission_payment_status = 'Paid', last_commission_paid_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
         status = CASE WHEN status = 'Suspended' THEN 'Approved' ELSE status END
         WHERE id = ?`
      ).bind(cp.store_id),
    ]);
    return c.json(okEnvelope({ approved: true, paymentId: cp.id }, c.get('requestId')));
  });

  app.post('/admin/commission-payments/:id/reject', async (c) => {
    const actor = requireAdminPerm(c.get('session'), 'commissions:*');
    const { reason } = (await c.req.json()) as { reason?: string };
    const cp = await c.env.DB_CONTROL.prepare('SELECT id, store_id FROM commission_payments WHERE id = ?')
      .bind(c.req.param('id'))
      .first<{ id: string; store_id: string }>();
    if (!cp) throw new AppError('Commission payment not found.', 404, 'NOT_FOUND');
    await c.env.DB_CONTROL.batch([
      c.env.DB_CONTROL.prepare(
        `UPDATE commission_payments SET status = 'Rejected', rejected_reason = ?, reviewed_by = ?, reviewed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
      ).bind(reason ?? 'Payment verification failed', actor.sub, cp.id),
      c.env.DB_CONTROL.prepare("UPDATE store_profiles SET commission_payment_status = 'Requested' WHERE id = ?").bind(cp.store_id),
    ]);
    return c.json(okEnvelope({ rejected: true, paymentId: cp.id }, c.get('requestId')));
  });

  // Commission Reports Reply & Close
  app.post('/admin/commission-reports/:id/reply', async (c) => {
    requireAdminPerm(c.get('session'), 'commissions:*');
    const { reply, status } = (await c.req.json()) as { reply: string; status?: 'Under Review' | 'Resolved' | 'Closed' };
    await c.env.DB_CONTROL.prepare(
      `UPDATE commission_reports SET admin_reply = ?, status = COALESCE(?, 'Under Review'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
    )
      .bind(reply.trim(), status ?? null, c.req.param('id'))
      .run();
    return c.json(okEnvelope({ updated: true }, c.get('requestId')));
  });

  // Brands & Banners CRUD (syncs R2 JSON Snapshot!)
  app.post('/admin/brands', async (c) => {
    requireAdminPerm(c.get('session'), 'catalog:*');
    const body = (await c.req.json()) as { name: string; categoryId?: string; logoKey?: string };
    const id = `brd_${crypto.randomUUID()}`;
    const slug = slugify(body.name);
    await c.env.DB_CATALOG.prepare('INSERT INTO brands (id, name, slug, category_id, logo_key) VALUES (?, ?, ?, ?, ?)')
      .bind(id, body.name.trim(), slug, body.categoryId ?? null, body.logoKey ?? null)
      .run();
    await syncCatalogToR2Snapshot(c.env);
    return c.json(okEnvelope({ id, name: body.name.trim(), slug }, c.get('requestId')), 201);
  });

  app.delete('/admin/brands/:id', async (c) => {
    requireAdminPerm(c.get('session'), 'catalog:*');
    await c.env.DB_CATALOG.prepare('DELETE FROM brands WHERE id = ?').bind(c.req.param('id')).run();
    await syncCatalogToR2Snapshot(c.env);
    return c.json(okEnvelope({ deleted: true }, c.get('requestId')));
  });

  app.post('/admin/banners', async (c) => {
    requireAdminPerm(c.get('session'), 'banners:*');
    const body = (await c.req.json()) as { title: string; subtitle?: string; badgeText?: string; linkUrl?: string; imageKey?: string };
    const id = `bnr_${crypto.randomUUID()}`;
    await c.env.DB_CONTROL.prepare(
      `INSERT INTO banners (id, title, subtitle, badge_text, link_url, image_key) VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(id, body.title.trim(), body.subtitle ?? '', body.badgeText ?? 'Limited Offer', body.linkUrl ?? '/?view=shop', body.imageKey ?? null)
      .run();
    await syncCatalogToR2Snapshot(c.env);
    return c.json(okEnvelope({ id }, c.get('requestId')), 201);
  });

  app.delete('/admin/banners/:id', async (c) => {
    requireAdminPerm(c.get('session'), 'banners:*');
    await c.env.DB_CONTROL.prepare('DELETE FROM banners WHERE id = ?').bind(c.req.param('id')).run();
    await syncCatalogToR2Snapshot(c.env);
    return c.json(okEnvelope({ deleted: true }, c.get('requestId')));
  });

  // Seller Notices & Feedbacks
  app.post('/admin/notices', async (c) => {
    const actor = requireAdminPerm(c.get('session'), 'catalog:*');
    const body = (await c.req.json()) as { sellerId?: string | null; title?: string; message: string };
    if (!body.message?.trim()) throw new AppError('Notice message required.', 400, 'MISSING_MESSAGE');
    const id = `ntc_${crypto.randomUUID()}`;
    await c.env.DB_CONTROL.prepare('INSERT INTO seller_notices (id, seller_id, title, message, created_by) VALUES (?, ?, ?, ?, ?)')
      .bind(id, body.sellerId || null, body.title?.trim() || 'Platform Notice', body.message.trim(), actor.name)
      .run();
    return c.json(okEnvelope({ id }, c.get('requestId')), 201);
  });

  app.delete('/admin/notices/:id', async (c) => {
    requireAdminPerm(c.get('session'), 'catalog:*');
    await c.env.DB_CONTROL.prepare('DELETE FROM seller_notices WHERE id = ?').bind(c.req.param('id')).run();
    return c.json(okEnvelope({ deleted: true }, c.get('requestId')));
  });

  app.post('/admin/feedbacks/:id/read', async (c) => {
    requireAdminPerm(c.get('session'), 'catalog:*');
    await c.env.DB_CONTROL.prepare('UPDATE seller_feedbacks SET is_read = 1 WHERE id = ?').bind(c.req.param('id')).run();
    return c.json(okEnvelope({ read: true }, c.get('requestId')));
  });

  // Returns Approval (credits customer Wallet!) & Complaints Warning
  app.post('/admin/returns/:id/:action', async (c) => {
    const actor = requireAdminPerm(c.get('session'), 'orders:update');
    const id = c.req.param('id');
    const action = c.req.param('action');
    const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
    const rr = await c.env.DB_ORDERS.prepare('SELECT * FROM return_requests WHERE id = ?')
      .bind(id)
      .first<{ id: string; order_id: string; customer_id: string; seller_id: string | null; status: string }>();
    if (!rr) throw new AppError('Return request not found.', 404, 'NOT_FOUND');
    const ord = await c.env.DB_ORDERS.prepare('SELECT order_number, customer_name, total_paise FROM orders WHERE id = ?')
      .bind(rr.order_id)
      .first<{ order_number: string; customer_name: string; total_paise: number }>();

    if (action === 'approve') {
      await c.env.DB_ORDERS.batch([
        c.env.DB_ORDERS.prepare("UPDATE return_requests SET status = 'Refunded', admin_note = 'Approved & refunded to wallet', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").bind(id),
        c.env.DB_ORDERS.prepare("UPDATE orders SET order_status = 'REFUNDED', payment_status = 'REFUNDED', delivery_stage = 'Refunded', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").bind(rr.order_id),
        c.env.DB_ORDERS.prepare(
          `INSERT INTO order_status_history (id, order_id, from_status, to_status, changed_by, note)
           VALUES (?, ?, 'RETURN_REQUESTED', 'REFUNDED', ?, ?)`
        ).bind(`osh_${crypto.randomUUID()}`, rr.order_id, actor.sub, `Return approved & ${formatINR(ord?.total_paise ?? 0)} refunded to wallet`),
      ]);
      if (ord) {
        await c.env.DB_CUSTOMERS.prepare(
          `INSERT INTO wallet_transactions (id, customer_id, amount_paise, tx_type, description, order_id)
           VALUES (?, ?, ?, 'credit', 'Refund for returned order', ?)`
        )
          .bind(`wtx_${crypto.randomUUID()}`, rr.customer_id, ord.total_paise, rr.order_id)
          .run();
      }
      await Promise.all([
        enqueueLiveWhatsAppActivity(c.env, {
          eventType: 'REFUNDED',
          orderId: rr.order_id,
          orderNumber: ord?.order_number || rr.order_id,
          customerId: rr.customer_id,
          customerName: ord?.customer_name || 'Customer',
          sellerId: rr.seller_id,
          messageText: `VKSHOP Refund Processed: Your return for order ${ord?.order_number || rr.order_id} is APPROVED and ${formatINR(ord?.total_paise || 0)} has been credited to your VKSHOP Wallet.`,
        }),
        publishRealtimeEvent(c.env, `customer:${rr.customer_id}`, 'ORDER_STATUS_UPDATED', { orderId: rr.order_id, status: 'REFUNDED' }),
      ]);
      return c.json(okEnvelope({ status: 'Refunded' }, c.get('requestId')));
    }
    const rejectReason = body.reason?.trim() || 'Return request rejected by Admin';
    await c.env.DB_ORDERS.batch([
      c.env.DB_ORDERS.prepare("UPDATE return_requests SET status = 'Rejected', admin_note = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?")
        .bind(rejectReason, id),
      c.env.DB_ORDERS.prepare(
        `INSERT INTO order_status_history (id, order_id, from_status, to_status, changed_by, note)
         VALUES (?, ?, 'RETURN_REQUESTED', 'RETURN_REJECTED', ?, ?)`
      ).bind(`osh_${crypto.randomUUID()}`, rr.order_id, actor.sub, rejectReason),
    ]);
    await Promise.all([
      enqueueLiveWhatsAppActivity(c.env, {
        eventType: 'RETURN_REJECTED',
        orderId: rr.order_id,
        orderNumber: ord?.order_number || rr.order_id,
        customerId: rr.customer_id,
        customerName: ord?.customer_name || 'Customer',
        sellerId: rr.seller_id,
        messageText: `VKSHOP Return Update: Your return request for order ${ord?.order_number || rr.order_id} was rejected. Reason: ${rejectReason}`,
        metadata: { reason: rejectReason },
      }),
      publishRealtimeEvent(c.env, `customer:${rr.customer_id}`, 'ORDER_STATUS_UPDATED', { orderId: rr.order_id, status: 'RETURN_REJECTED', reason: rejectReason }),
    ]);
    return c.json(okEnvelope({ status: 'Rejected', reason: rejectReason }, c.get('requestId')));
  });

  app.post('/admin/complaints/:id/warn', async (c) => {
    const actor = requireAdminPerm(c.get('session'), 'complaints:*');
    const { warningMessage, adminDetails, status } = (await c.req.json()) as {
      warningMessage: string;
      adminDetails?: string;
      status?: 'Investigating' | 'Resolved';
    };
    if (!warningMessage?.trim()) {
      throw new AppError('Warning message is required.', 400, 'INVALID_WARNING');
    }
    const comp = await c.env.DB_CONTROL.prepare('SELECT * FROM complaints WHERE id = ?')
      .bind(c.req.param('id'))
      .first<Record<string, unknown>>();
    if (!comp) throw new AppError('Complaint not found.', 404, 'NOT_FOUND');

    const nextStatus = status === 'Investigating' ? 'Investigating' : 'Resolved';
    const warnText = warningMessage.trim();
    const detailText = adminDetails?.trim() || null;

    await c.env.DB_CONTROL.prepare(
      'UPDATE complaints SET warning_message = ?, admin_details = ?, status = ? WHERE id = ?'
    )
      .bind(warnText, detailText, nextStatus, String(comp.id))
      .run();

    const sellerId = comp.seller_id ? String(comp.seller_id) : null;
    const customerId = comp.customer_id ? String(comp.customer_id) : null;
    const fullNotice = detailText ? `${warnText}\n\nAdmin Details: ${detailText}` : warnText;

    const tasks: Promise<unknown>[] = [
      publishRealtimeEvent(c.env, 'admin:all', 'COMPLAINT_UPDATED', { complaintId: comp.id, status: nextStatus }),
    ];

    if (sellerId) {
      await c.env.DB_CONTROL.prepare(
        `INSERT INTO seller_notices (id, seller_id, title, message, created_by)
         VALUES (?, ?, 'Compliance Warning', ?, ?)`
      )
        .bind(`ntc_${crypto.randomUUID()}`, sellerId, fullNotice, actor.name)
        .run();

      const store = await c.env.DB_CONTROL.prepare('SELECT store_name, store_contact FROM store_profiles WHERE id = ?')
        .bind(sellerId)
        .first<{ store_name: string; store_contact: string | null }>();

      tasks.push(
        publishRealtimeEvent(c.env, `seller:${sellerId}`, 'COMPLAINT_WARNING', {
          complaintId: comp.id,
          warningMessage: warnText,
          adminDetails: detailText,
          status: nextStatus,
        }),
        enqueueLiveWhatsAppActivity(c.env, {
          eventType: 'COMPLAINT_WARNING_ADMIN',
          orderId: String(comp.order_id || comp.id),
          orderNumber: String(comp.order_number || comp.id),
          customerName: store?.store_name || sellerId,
          customerPhone: store?.store_contact || '',
          sellerId,
          messageText: `VKSHOP Admin Warning (${store?.store_name || sellerId})\nComplaint #${comp.id}\nOrder: ${comp.order_number || 'General'}\nWarning: ${warnText}${detailText ? `\nDetails: ${detailText}` : ''}\nPlease reply via Seller Portal -> Complaints.`,
          metadata: { complaintId: comp.id, sellerId, status: nextStatus },
        })
      );
    }

    if (customerId) {
      tasks.push(
        publishRealtimeEvent(c.env, `customer:${customerId}`, 'COMPLAINT_UPDATED', {
          complaintId: comp.id,
          warningMessage: warnText,
          adminDetails: detailText,
          status: nextStatus,
        })
      );
      if (comp.customer_phone) {
        tasks.push(
          enqueueLiveWhatsAppActivity(c.env, {
            eventType: 'COMPLAINT_WARNING_ADMIN',
            orderId: String(comp.order_id || comp.id),
            orderNumber: String(comp.order_number || comp.id),
            customerId,
            customerName: String(comp.customer_name || 'Customer'),
            customerPhone: String(comp.customer_phone),
            sellerId,
            messageText: `VKSHOP Complaint Update (${comp.order_number || comp.id})\nAdmin Action: ${warnText}${detailText ? `\nDetails: ${detailText}` : ''}\nStatus: ${nextStatus}`,
            metadata: { complaintId: comp.id, target: 'customer' },
          })
        );
      }
    }

    await Promise.all(tasks);
    return c.json(okEnvelope({ warned: true, status: nextStatus }, c.get('requestId')));
  });

  // Live Multi-Admin WhatsApp Activity Queue & Configuration (All Activities & States!)
  app.get('/admin/whatsapp/messages', async (c) => {
    requireAdminPerm(c.get('session'), 'whatsapp:*');
    const status = (c.req.query('status') || 'PENDING').toUpperCase();
    const eventType = (c.req.query('eventType') || '').toUpperCase();
    const conditions: string[] = [];
    const binds: unknown[] = [];
    if (status !== 'ALL') {
      conditions.push('status = ?');
      binds.push(status);
    }
    if (eventType && eventType !== 'ALL') {
      conditions.push('event_type = ?');
      binds.push(eventType);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const [msgsRes, countsRes, cfg] = await Promise.all([
      c.env.DB_CONTROL.prepare(`SELECT * FROM whatsapp_messages ${where} ORDER BY created_at DESC LIMIT 120`)
        .bind(...binds)
        .all(),
      c.env.DB_CONTROL.prepare('SELECT status, COUNT(*) AS cnt FROM whatsapp_messages GROUP BY status').all<{ status: string; cnt: number }>(),
      getWhatsAppActivityConfig(c.env),
    ]);
    const counts: Record<string, number> = { PENDING: 0, SENDING: 0, SENT: 0, FAILED: 0, CANCELLED: 0 };
    for (const r of countsRes.results ?? []) counts[r.status] = r.cnt;
    return c.json(okEnvelope({ messages: msgsRes.results ?? [], counts, config: cfg, availableEvents: WHATSAPP_ACTIVITY_EVENTS }, c.get('requestId')));
  });

  app.get('/admin/whatsapp/config', async (c) => {
    requireAdminPerm(c.get('session'), 'whatsapp:*');
    const config = await getWhatsAppActivityConfig(c.env);
    return c.json(okEnvelope({ config, availableEvents: WHATSAPP_ACTIVITY_EVENTS }, c.get('requestId')));
  });

  app.put('/admin/whatsapp/config', async (c) => {
    const actor = requireAdminPerm(c.get('session'), 'whatsapp:*');
    const body = (await c.req.json()) as {
      enabled?: boolean;
      autoCloudDispatch?: boolean;
      events?: Record<string, boolean>;
    };
    const current = await getWhatsAppActivityConfig(c.env);
    const next = {
      enabled: body.enabled ?? current.enabled,
      autoCloudDispatch: body.autoCloudDispatch ?? current.autoCloudDispatch,
      events: { ...current.events, ...(body.events ?? {}) },
    };
    await c.env.DB_CONTROL.prepare(
      `INSERT INTO system_settings (setting_key, setting_value_json, updated_by)
       VALUES ('whatsapp_activity_config', ?, ?)
       ON CONFLICT(setting_key) DO UPDATE SET setting_value_json = excluded.setting_value_json, updated_by = excluded.updated_by, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
    )
      .bind(JSON.stringify(next), actor.sub)
      .run();
    invalidateWhatsAppConfigCache(c.env);
    await publishRealtimeEvent(c.env, 'admin:all', 'WHATSAPP_CONFIG_UPDATED', next);
    return c.json(okEnvelope({ saved: true, config: next }, c.get('requestId')));
  });

  app.post('/admin/whatsapp/claim/:id', async (c) => {
    const actor = requireAdminPerm(c.get('session'), 'whatsapp:*');
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as { version?: number };
    const upd = await c.env.DB_CONTROL.prepare(
      `UPDATE whatsapp_messages
       SET status = 'SENDING', version = version + 1, sent_by_admin_id = ?, sent_by_admin_name = ?,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE id = ? AND status = 'PENDING' AND (? IS NULL OR version = ?)`
    )
      .bind(actor.sub, actor.name, id, body.version ?? null, body.version ?? null)
      .run();

    if ((upd.meta.changes ?? 0) === 0) {
      throw new AppError('Message already claimed by another admin.', 409, 'ALREADY_CLAIMED');
    }
    await c.env.DB_CONTROL.prepare(
      `INSERT INTO whatsapp_message_audits (id, whatsapp_message_id, actor_admin_id, actor_name, from_status, to_status, note)
       VALUES (?, ?, ?, ?, 'PENDING', 'SENDING', 'Claimed for WhatsApp dispatch')`
    )
      .bind(`waa_${crypto.randomUUID()}`, id, actor.sub, actor.name)
      .run();
    const msg = await c.env.DB_CONTROL.prepare('SELECT * FROM whatsapp_messages WHERE id = ?').bind(id).first();
    await publishRealtimeEvent(c.env, 'admin:all', 'WHATSAPP_CLAIMED', { id, claimedBy: actor.name });
    return c.json(okEnvelope({ claimed: true, message: msg }, c.get('requestId')));
  });

  app.post('/admin/whatsapp/confirm/:id', async (c) => {
    const actor = requireAdminPerm(c.get('session'), 'whatsapp:*');
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as { isSent?: boolean };
    const isSent = body.isSent !== false;
    const nextStatus = isSent ? 'SENT' : 'PENDING';
    await c.env.DB_CONTROL.batch([
      c.env.DB_CONTROL.prepare(
        `UPDATE whatsapp_messages SET status = ?, version = version + 1,
         sent_at = CASE WHEN ? = 'SENT' THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ELSE sent_at END,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
      ).bind(nextStatus, nextStatus, id),
      c.env.DB_CONTROL.prepare(
        `INSERT INTO whatsapp_message_audits (id, whatsapp_message_id, actor_admin_id, actor_name, from_status, to_status, note)
         VALUES (?, ?, ?, ?, 'SENDING', ?, ?)`
      ).bind(`waa_${crypto.randomUUID()}`, id, actor.sub, actor.name, nextStatus, isSent ? 'Confirmed Sent' : 'Released back to PENDING'),
    ]);
    await publishRealtimeEvent(c.env, 'admin:all', 'WHATSAPP_UPDATED', { id, status: nextStatus });
    return c.json(okEnvelope({ id, status: nextStatus }, c.get('requestId')));
  });

  app.post('/admin/whatsapp/cancel/:id', async (c) => {
    const actor = requireAdminPerm(c.get('session'), 'whatsapp:*');
    const id = c.req.param('id');
    await c.env.DB_CONTROL.batch([
      c.env.DB_CONTROL.prepare("UPDATE whatsapp_messages SET status = 'CANCELLED', version = version + 1 WHERE id = ?").bind(id),
      c.env.DB_CONTROL.prepare(
        `INSERT INTO whatsapp_message_audits (id, whatsapp_message_id, actor_admin_id, actor_name, from_status, to_status, note)
         VALUES (?, ?, ?, ?, 'PENDING', 'CANCELLED', 'Cancelled by Admin')`
      ).bind(`waa_${crypto.randomUUID()}`, id, actor.sub, actor.name),
    ]);
    return c.json(okEnvelope({ id, status: 'CANCELLED' }, c.get('requestId')));
  });

  // Admin Notifications Bell
  app.get('/admin/notifications', async (c) => {
    requireAdminPerm(c.get('session'), 'analytics:read');
    const rows = await c.env.DB_CONTROL.prepare(
      'SELECT * FROM admin_notifications ORDER BY created_at DESC LIMIT 30'
    ).all();
    return c.json(okEnvelope({ notifications: rows.results ?? [] }, c.get('requestId')));
  });

  app.post('/admin/notifications/read-all', async (c) => {
    requireAdminPerm(c.get('session'), 'analytics:read');
    await c.env.DB_CONTROL.prepare('UPDATE admin_notifications SET is_read = 1 WHERE is_read = 0').run();
    return c.json(okEnvelope({ ok: true }, c.get('requestId')));
  });

  // Sub-Admin Creation, Permissions & Toggle Block
  app.post('/admin/sub-admins', async (c) => {
    requireAdminPerm(c.get('session'), '*', true);
    const body = (await c.req.json()) as {
      name: string;
      username?: string;
      email: string;
      password: string;
      permissions?: string[];
    };
    if (!body.name?.trim() || !body.email?.trim() || !body.password || body.password.length < 8) {
      throw new AppError('Name, email, and password (min 8 chars) required.', 400, 'INVALID_SUB_ADMIN');
    }
    const email = body.email.trim().toLowerCase();
    const exists = await c.env.DB_CONTROL.prepare('SELECT id FROM admin_users WHERE email = ?').bind(email).first();
    if (exists) throw new AppError('Email already exists.', 409, 'EMAIL_EXISTS');
    const id = `adm_${crypto.randomUUID()}`;
    const { hash, salt } = await hashPassword(body.password);
    const perms = body.permissions && body.permissions.length > 0 ? body.permissions : ['catalog:*', 'orders:read', 'sellers:*', 'whatsapp:*'];
    await c.env.DB_CONTROL.prepare(
      `INSERT INTO admin_users (id, name, username, email, role_code, staff_type, custom_permissions_json, password_hash, password_salt)
       VALUES (?, ?, ?, ?, 'admin', 'sub_admin', ?, ?, ?)`
    )
      .bind(id, body.name.trim(), body.username?.trim() || email.split('@')[0], email, JSON.stringify(perms), hash, salt)
      .run();
    return c.json(okEnvelope({ id, name: body.name.trim(), email, permissions: perms }, c.get('requestId')), 201);
  });

  app.post('/admin/sub-admins/:id/toggle', async (c) => {
    requireAdminPerm(c.get('session'), '*', true);
    const user = await c.env.DB_CONTROL.prepare('SELECT id, is_active FROM admin_users WHERE id = ?')
      .bind(c.req.param('id'))
      .first<{ id: string; is_active: number }>();
    if (!user) throw new AppError('Sub-Admin not found.', 404, 'NOT_FOUND');
    const next = user.is_active ? 0 : 1;
    await c.env.DB_CONTROL.prepare('UPDATE admin_users SET is_active = ? WHERE id = ?').bind(next, user.id).run();
    return c.json(okEnvelope({ id: user.id, isActive: Boolean(next) }, c.get('requestId')));
  });

  app.put('/admin/sub-admins/:id/permissions', async (c) => {
    requireAdminPerm(c.get('session'), '*', true);
    const { permissions } = (await c.req.json()) as { permissions: string[] };
    await c.env.DB_CONTROL.prepare('UPDATE admin_users SET custom_permissions_json = ? WHERE id = ?')
      .bind(JSON.stringify(permissions ?? []), c.req.param('id'))
      .run();
    return c.json(okEnvelope({ updated: true, permissions }, c.get('requestId')));
  });

  // Platform Features Toggle (OUT_FOR_DELIVERY, DELIVERED, RETURNS, UPI, COD, GST %, SHIPPING)
  app.put('/admin/platform-features', async (c) => {
    const actor = requireAdminPerm(c.get('session'), '*', true);
    const body = (await c.req.json()) as Record<string, unknown>;
    const existingRow = await c.env.DB_CONTROL.prepare(
      "SELECT setting_value_json FROM system_settings WHERE setting_key = 'platform_features'"
    ).first<{ setting_value_json: string }>();
    const existing = existingRow ? (JSON.parse(existingRow.setting_value_json) as Record<string, unknown>) : {};
    const merged = { ...existing, ...body };
    const stmts: D1PreparedStatement[] = [
      c.env.DB_CONTROL.prepare(
        `INSERT INTO system_settings (setting_key, setting_value_json, updated_by)
         VALUES ('platform_features', ?, ?)
         ON CONFLICT(setting_key) DO UPDATE SET setting_value_json = excluded.setting_value_json, updated_by = excluded.updated_by, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
      ).bind(JSON.stringify(merged), actor.sub),
    ];
    if (typeof merged.enableUpi === 'boolean') {
      stmts.push(
        c.env.DB_CONTROL.prepare(
          `UPDATE payment_provider_configs SET is_enabled = ?, updated_by = ? WHERE provider = 'direct_upi'`
        ).bind(merged.enableUpi ? 1 : 0, actor.sub)
      );
    }
    await c.env.DB_CONTROL.batch(stmts);
    await Promise.all([
      scheduleCatalogSync(c.env),
      publishRealtimeEvent(c.env, 'public', 'PLATFORM_FEATURES_UPDATED', merged),
      publishRealtimeEvent(c.env, 'admin:all', 'PLATFORM_FEATURES_UPDATED', merged),
    ]);
    return c.json(okEnvelope({ saved: true, platformFeatures: merged }, c.get('requestId')));
  });

  // Admin Rewards & Points Configuration + Customer Point Adjustment
  app.get('/admin/rewards/settings', async (c) => {
    requireAdminPerm(c.get('session'), 'analytics:read');
    const row = await c.env.DB_CONTROL.prepare(
      "SELECT setting_value_json FROM system_settings WHERE setting_key = 'reward_settings'"
    ).first<{ setting_value_json: string }>();
    const rewardSettings = row
      ? { ...DEFAULT_REWARD_SETTINGS, ...(JSON.parse(row.setting_value_json) as Record<string, unknown>) }
      : DEFAULT_REWARD_SETTINGS;
    return c.json(okEnvelope({ rewardSettings }, c.get('requestId')));
  });

  app.put('/admin/rewards/settings', async (c) => {
    const actor = requireAdminPerm(c.get('session'), '*', true);
    const body = (await c.req.json()) as Partial<typeof DEFAULT_REWARD_SETTINGS>;
    const row = await c.env.DB_CONTROL.prepare(
      "SELECT setting_value_json FROM system_settings WHERE setting_key = 'reward_settings'"
    ).first<{ setting_value_json: string }>();
    const current = row
      ? { ...DEFAULT_REWARD_SETTINGS, ...(JSON.parse(row.setting_value_json) as Record<string, unknown>) }
      : DEFAULT_REWARD_SETTINGS;
    const merged = {
      enableRewards: typeof body.enableRewards === 'boolean' ? body.enableRewards : current.enableRewards,
      pointsPer100Inr: Math.max(0, Math.min(1000, Number(body.pointsPer100Inr ?? current.pointsPer100Inr))),
      pointValuePaise: Math.max(1, Math.min(10000, Number(body.pointValuePaise ?? current.pointValuePaise))),
      maxRedeemPercent: Math.max(0, Math.min(100, Number(body.maxRedeemPercent ?? current.maxRedeemPercent))),
      minOrderForRewardsPaise: Math.max(0, Number(body.minOrderForRewardsPaise ?? current.minOrderForRewardsPaise)),
    };
    await c.env.DB_CONTROL.prepare(
      `INSERT INTO system_settings (setting_key, setting_value_json, updated_by)
       VALUES ('reward_settings', ?, ?)
       ON CONFLICT(setting_key) DO UPDATE SET setting_value_json = excluded.setting_value_json, updated_by = excluded.updated_by, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
    )
      .bind(JSON.stringify(merged), actor.sub)
      .run();
    await Promise.all([
      scheduleCatalogSync(c.env),
      publishRealtimeEvent(c.env, 'public', 'REWARD_SETTINGS_UPDATED', merged),
      publishRealtimeEvent(c.env, 'admin:all', 'REWARD_SETTINGS_UPDATED', merged),
    ]);
    return c.json(okEnvelope({ saved: true, rewardSettings: merged }, c.get('requestId')));
  });

  app.get('/admin/customers-rewards', async (c) => {
    requireAdminPerm(c.get('session'), 'analytics:read');
    const [customersRes, walletRes, rewardsRes] = await Promise.all([
      c.env.DB_CUSTOMERS.prepare(
        'SELECT id, full_name, username, email, phone, is_active, created_at FROM customers ORDER BY created_at DESC LIMIT 120'
      ).all<{ id: string; full_name: string; username: string | null; email: string; phone: string | null; is_active: number; created_at: string }>(),
      c.env.DB_CUSTOMERS.prepare(
        `SELECT customer_id, COALESCE(SUM(CASE WHEN tx_type = 'credit' THEN amount_paise ELSE -amount_paise END), 0) AS bal
         FROM wallet_transactions GROUP BY customer_id`
      ).all<{ customer_id: string; bal: number }>(),
      c.env.DB_CUSTOMERS.prepare(
        `SELECT customer_id, COALESCE(SUM(CASE WHEN tx_type = 'credit' THEN points ELSE -points END), 0) AS pts
         FROM reward_points GROUP BY customer_id`
      ).all<{ customer_id: string; pts: number }>(),
    ]);
    const walletMap = new Map<string, number>();
    for (const r of walletRes.results ?? []) walletMap.set(r.customer_id, Number(r.bal || 0));
    const pointsMap = new Map<string, number>();
    for (const r of rewardsRes.results ?? []) pointsMap.set(r.customer_id, Number(r.pts || 0));

    const customers = (customersRes.results ?? []).map((cust) => ({
      ...cust,
      walletBalancePaise: walletMap.get(cust.id) ?? 0,
      rewardPoints: pointsMap.get(cust.id) ?? 0,
    }));
    return c.json(okEnvelope({ customers }, c.get('requestId')));
  });

  app.post('/admin/customers/:id/rewards', async (c) => {
    const actor = requireAdminPerm(c.get('session'), '*', true);
    const customerId = c.req.param('id');
    const body = (await c.req.json()) as { points: number; txType?: 'credit' | 'debit'; description?: string };
    const pts = Math.round(Number(body.points || 0));
    const txType = body.txType === 'debit' ? 'debit' : 'credit';
    if (!pts || pts <= 0) throw new AppError('Points must be a positive integer.', 400, 'INVALID_POINTS');

    const cust = await c.env.DB_CUSTOMERS.prepare('SELECT id, full_name, phone FROM customers WHERE id = ?')
      .bind(customerId)
      .first<{ id: string; full_name: string; phone: string | null }>();
    if (!cust) throw new AppError('Customer not found.', 404, 'CUSTOMER_NOT_FOUND');

    const desc = body.description?.trim() || (txType === 'credit' ? `Admin Reward Bonus (${actor.name})` : `Admin Point Adjustment (${actor.name})`);
    await c.env.DB_CUSTOMERS.prepare(
      `INSERT INTO reward_points (id, customer_id, points, tx_type, description)
       VALUES (?, ?, ?, ?, ?)`
    )
      .bind(`rwd_${crypto.randomUUID()}`, customerId, pts, txType, desc)
      .run();

    const balRow = await c.env.DB_CUSTOMERS.prepare(
      `SELECT COALESCE(SUM(CASE WHEN tx_type = 'credit' THEN points ELSE -points END), 0) AS bal
       FROM reward_points WHERE customer_id = ?`
    )
      .bind(customerId)
      .first<{ bal: number }>();
    const newBalance = Number(balRow?.bal || 0);

    await Promise.all([
      publishRealtimeEvent(c.env, `customer:${customerId}`, 'REWARD_POINTS_UPDATED', { customerId, balance: newBalance, delta: pts, txType }),
      enqueueLiveWhatsAppActivity(c.env, {
        eventType: 'REWARD_POINTS_ADJUSTED',
        orderId: `rwd-${customerId}`,
        orderNumber: `RWD-${pts}`,
        customerId,
        customerName: cust.full_name,
        customerPhone: cust.phone || '',
        messageText: `VKSHOP Rewards Update!\nHi ${cust.full_name}, ${txType === 'credit' ? `+${pts} bonus points credited` : `-${pts} points adjusted`}.\nReason: ${desc}\nTotal Reward Balance: ${newBalance} pts`,
        metadata: { customerId, pts, txType, newBalance },
      }),
    ]);
    return c.json(okEnvelope({ customerId, points: pts, txType, newBalance }, c.get('requestId')));
  });

  // Trigger Weekly Seller Sales Summary to All Active Sellers (or specific sellerId) via WhatsApp
  app.post('/admin/sellers/weekly-sales-whatsapp', async (c) => {
    requireAdminPerm(c.get('session'), 'whatsapp:*');
    const body = (await c.req.json().catch(() => ({}))) as { storeId?: string };
    const res = await dispatchWeeklySellerSalesWhatsApp(c.env, body.storeId || null);
    return c.json(okEnvelope(res, c.get('requestId')));
  });

  // Admin: List All Password Reset Requests (Customer, Seller, Verifier, Admin / Sub-Admin)
  app.get('/admin/password-resets', async (c) => {
    requireAdminPerm(c.get('session'), 'whatsapp:*');
    const rows = await c.env.DB_CONTROL.prepare(
      `SELECT * FROM password_reset_requests
       ORDER BY CASE status WHEN 'PENDING' THEN 0 WHEN 'TEMP_SENT' THEN 1 ELSE 2 END, created_at DESC LIMIT 80`
    ).all();
    return c.json(okEnvelope({ requests: rows.results ?? [] }, c.get('requestId')));
  });

  // Admin: Issue One-Time Temporary Password & Dispatch via WhatsApp
  app.post('/admin/password-resets/:id/send-temp-password', async (c) => {
    const actor = requireAdminPerm(c.get('session'), 'whatsapp:*');
    const reqId = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as { customPhone?: string };

    const resetReq = await c.env.DB_CONTROL.prepare('SELECT * FROM password_reset_requests WHERE id = ?')
      .bind(reqId)
      .first<{
        id: string;
        user_id: string;
        user_role: string;
        actor_kind: 'customer' | 'seller' | 'verifier' | 'staff';
        user_name: string;
        email: string;
        username: string | null;
        phone: string | null;
        status: string;
      }>();
    if (!resetReq) {
      throw new AppError('Password reset request not found.', 404, 'RESET_REQUEST_NOT_FOUND');
    }

    const phoneToUse = (body.customPhone || resetReq.phone || '').trim();
    if (!phoneToUse) {
      throw new AppError('Enter a WhatsApp mobile number for this user before sending the temporary password.', 400, 'WHATSAPP_PHONE_REQUIRED');
    }

    const tempPassword = generateReadableTempPassword();
    const { hash, salt } = await hashPassword(tempPassword);

    if (resetReq.actor_kind === 'customer') {
      await c.env.DB_CUSTOMERS.batch([
        c.env.DB_CUSTOMERS.prepare(
          `UPDATE customers SET password_hash = ?, password_salt = ?, failed_login_count = 0, locked_until = NULL,
           must_change_password = 1, temp_password_claimed = 0, temp_password_issued_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           WHERE id = ?`
        ).bind(hash, salt, resetReq.user_id),
        c.env.DB_CUSTOMERS.prepare(
          `UPDATE customer_sessions SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE customer_id = ?`
        ).bind(resetReq.user_id),
      ]);
    } else if (resetReq.actor_kind === 'staff') {
      await c.env.DB_CONTROL.batch([
        c.env.DB_CONTROL.prepare(
          `UPDATE admin_users SET password_hash = ?, password_salt = ?, failed_login_count = 0, locked_until = NULL,
           must_change_password = 1, temp_password_claimed = 0, temp_password_issued_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           WHERE id = ?`
        ).bind(hash, salt, resetReq.user_id),
        c.env.DB_CONTROL.prepare(
          `UPDATE admin_sessions SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE admin_user_id = ?`
        ).bind(resetReq.user_id),
      ]);
    } else {
      const table = resetReq.actor_kind === 'seller' ? 'store_profiles' : 'seller_verifiers';
      await c.env.DB_CONTROL.batch([
        c.env.DB_CONTROL.prepare(
          `UPDATE ${table} SET password_hash = ?, password_salt = ?,
           must_change_password = 1, temp_password_claimed = 0, temp_password_issued_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           WHERE id = ?`
        ).bind(hash, salt, resetReq.user_id),
        c.env.DB_CONTROL.prepare(
          `UPDATE portal_sessions SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE actor_id = ?`
        ).bind(resetReq.user_id),
      ]);
    }

    await c.env.DB_CONTROL.batch([
      c.env.DB_CONTROL.prepare(
        `UPDATE password_reset_requests
         SET status = 'TEMP_SENT', phone = ?, issued_by_admin_id = ?, issued_by_admin_name = ?,
             issued_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?`
      ).bind(phoneToUse, actor.sub, actor.name, reqId),
      c.env.DB_CONTROL.prepare(
        `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json)
         VALUES (?, ?, ?, 'TEMP_PASSWORD_ISSUED', ?, ?, ?)`
      ).bind(
        `aud_${crypto.randomUUID()}`,
        actor.sub,
        actor.role,
        resetReq.actor_kind,
        resetReq.user_id,
        JSON.stringify({ email: resetReq.email, role: resetReq.user_role, phone: phoneToUse })
      ),
    ]);

    const portalHint =
      resetReq.actor_kind === 'staff'
        ? '/admin/'
        : resetReq.actor_kind === 'verifier'
          ? '/verifier/'
          : resetReq.actor_kind === 'seller'
            ? '/?view=seller'
            : '/';

    const messageText = `VKSHOP Password Recovery (${resetReq.user_role.toUpperCase()})\nHello ${resetReq.user_name},\n\nYour ONE-TIME temporary password is:\n${tempPassword}\n\nAccount: ${resetReq.email}\nPortal: ${portalHint}\n\nNote: This temporary password works for ONE login only. Right after signing in, you must set a new password to unlock your account.`;

    const waRes = await enqueueLiveWhatsAppActivity(c.env, {
      eventType: 'PASSWORD_RESET_TEMP',
      orderId: reqId,
      orderNumber: `PWD-${resetReq.user_role.toUpperCase()}`,
      customerId: resetReq.actor_kind === 'customer' ? resetReq.user_id : null,
      sellerId: resetReq.actor_kind === 'seller' ? resetReq.user_id : null,
      customerName: resetReq.user_name,
      customerPhone: phoneToUse,
      messageText,
      metadata: { reqId, userRole: resetReq.user_role, email: resetReq.email },
    });

    const deepLink = waRes.deepLink || buildWhatsAppDeepLink(phoneToUse, messageText);
    return c.json(
      okEnvelope(
        {
          reqId,
          tempPassword,
          deepLink,
          phone: phoneToUse,
          whatsappStatus: waRes.status || 'PENDING',
        },
        c.get('requestId')
      )
    );
  });

  app.post('/admin/password-resets/:id/cancel', async (c) => {
    requireAdminPerm(c.get('session'), 'whatsapp:*');
    const reqId = c.req.param('id');
    await c.env.DB_CONTROL.prepare(
      `UPDATE password_reset_requests SET status = 'CANCELLED', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
    )
      .bind(reqId)
      .run();
    return c.json(okEnvelope({ cancelled: true, reqId }, c.get('requestId')));
  });

  return app;
}
