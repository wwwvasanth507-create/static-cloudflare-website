import { hashPassword, hasPermission } from '@vkshop/auth';
import { AppError, calculateCommissionDuePaise, formatINR, lockInCommissionRateChange, okEnvelope } from '@vkshop/shared';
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
import { createStorageRouter } from '../../storage-service/src/index.ts';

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
      notifCountRow,
      waPendingRow,
      recentOrdersRes,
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
      c.env.DB_CONTROL.prepare('SELECT COUNT(*) AS cnt FROM admin_notifications WHERE is_read = 0').first<{ cnt: number }>(),
      c.env.DB_CONTROL.prepare("SELECT COUNT(*) AS cnt FROM whatsapp_messages WHERE status = 'PENDING'").first<{ cnt: number }>(),
      c.env.DB_ORDERS.prepare("SELECT total_paise, created_at, order_status FROM orders WHERE order_status != 'CANCELLED' ORDER BY created_at DESC LIMIT 200").all(),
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
          complaints: complaintsRes.results ?? [],
          returns: returnsRes.results ?? [],
          staffUsers: subAdminsRes.results ?? [],
          platformFeatures: featuresRow ? JSON.parse(featuresRow.setting_value_json) : {},
          unreadNotifications: notifCountRow?.cnt ?? 0,
          pendingWhatsappCount: waPendingRow?.cnt ?? 0,
          recentOrdersSample: recentOrdersRes.results ?? [],
        },
        c.get('requestId')
      )
    );
  });

  // Seller KYC Approval / Rejection / Suspension
  app.post('/admin/sellers/:id/approve', async (c) => {
    const actor = requireAdminPerm(c.get('session'), 'sellers:*');
    const storeId = c.req.param('id');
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
    ]);
    return c.json(okEnvelope({ storeId, status: 'Approved' }, c.get('requestId')));
  });

  app.post('/admin/sellers/:id/reject', async (c) => {
    const actor = requireAdminPerm(c.get('session'), 'sellers:*');
    const storeId = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as { reason?: string; status?: 'Rejected' | 'Suspended' | 'Approved' };
    const status = body.status === 'Suspended' ? 'Suspended' : body.status === 'Approved' ? 'Approved' : 'Rejected';
    await c.env.DB_CONTROL.batch([
      c.env.DB_CONTROL.prepare(
        `UPDATE store_profiles SET status = ?, rejection_reason = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
      ).bind(status, status === 'Approved' ? null : (body.reason ?? 'Rejected by Admin'), storeId),
      c.env.DB_CONTROL.prepare(
        `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json)
         VALUES (?, ?, ?, 'SELLER_REJECTED', 'store_profile', ?, ?)`
      ).bind(`aud_${crypto.randomUUID()}`, actor.sub, actor.role, storeId, JSON.stringify({ status, reason: body.reason })),
    ]);
    await Promise.all([
      syncCatalogToR2Snapshot(c.env),
      publishRealtimeEvent(c.env, 'public', 'STORES_UPDATED', { storeId, status }),
    ]);
    return c.json(okEnvelope({ storeId, status }, c.get('requestId')));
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

    await Promise.all([
      syncCatalogToR2Snapshot(c.env),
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
    const { warningMessage } = (await c.req.json()) as { warningMessage: string };
    const comp = await c.env.DB_CONTROL.prepare('SELECT id, seller_id FROM complaints WHERE id = ?')
      .bind(c.req.param('id'))
      .first<{ id: string; seller_id: string | null }>();
    if (!comp) throw new AppError('Complaint not found.', 404, 'NOT_FOUND');
    await c.env.DB_CONTROL.prepare("UPDATE complaints SET warning_message = ?, status = 'Resolved' WHERE id = ?")
      .bind(warningMessage.trim(), comp.id)
      .run();
    if (comp.seller_id) {
      await c.env.DB_CONTROL.prepare(
        `INSERT INTO seller_notices (id, seller_id, title, message, created_by)
         VALUES (?, ?, 'Compliance Warning', ?, ?)`
      )
        .bind(`ntc_${crypto.randomUUID()}`, comp.seller_id, warningMessage.trim(), actor.name)
        .run();
    }
    return c.json(okEnvelope({ warned: true }, c.get('requestId')));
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

  return app;
}
