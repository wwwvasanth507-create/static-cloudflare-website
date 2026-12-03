import { hashPassword, hasPermission } from '@vkshop/auth';
import { AppError, calculateCommissionDuePaise, lockInCommissionRateChange, okEnvelope } from '@vkshop/shared';
import { Hono } from 'hono';
import { syncCatalogToR2Snapshot } from '../../catalog-service/src/r2-catalog.ts';
import type { GatewayVariables, VkshopEnv } from '../../gateway/src/env.ts';
import { publishRealtimeEvent } from '../../notification-service/src/index.ts';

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
    await publishRealtimeEvent(c.env, `seller:${storeId}`, 'SELLER_APPROVED', { storeId });
    return c.json(okEnvelope({ storeId, status: 'Approved' }, c.get('requestId')));
  });

  app.post('/admin/sellers/:id/reject', async (c) => {
    const actor = requireAdminPerm(c.get('session'), 'sellers:*');
    const storeId = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as { reason?: string; status?: 'Rejected' | 'Suspended' };
    const status = body.status === 'Suspended' ? 'Suspended' : 'Rejected';
    await c.env.DB_CONTROL.batch([
      c.env.DB_CONTROL.prepare(
        `UPDATE store_profiles SET status = ?, rejection_reason = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`
      ).bind(status, body.reason ?? 'Rejected by Admin', storeId),
      c.env.DB_CONTROL.prepare(
        `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json)
         VALUES (?, ?, ?, 'SELLER_REJECTED', 'store_profile', ?, ?)`
      ).bind(`aud_${crypto.randomUUID()}`, actor.sub, actor.role, storeId, JSON.stringify({ status, reason: body.reason })),
    ]);
    return c.json(okEnvelope({ storeId, status }, c.get('requestId')));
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
    requireAdminPerm(c.get('session'), 'orders:update');
    const id = c.req.param('id');
    const action = c.req.param('action');
    const rr = await c.env.DB_ORDERS.prepare('SELECT * FROM return_requests WHERE id = ?')
      .bind(id)
      .first<{ id: string; order_id: string; customer_id: string; status: string }>();
    if (!rr) throw new AppError('Return request not found.', 404, 'NOT_FOUND');
    if (action === 'approve') {
      const ord = await c.env.DB_ORDERS.prepare('SELECT total_paise FROM orders WHERE id = ?')
        .bind(rr.order_id)
        .first<{ total_paise: number }>();
      await c.env.DB_ORDERS.batch([
        c.env.DB_ORDERS.prepare("UPDATE return_requests SET status = 'Refunded', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").bind(id),
        c.env.DB_ORDERS.prepare("UPDATE orders SET order_status = 'REFUNDED', payment_status = 'REFUNDED', delivery_stage = 'Refunded' WHERE id = ?").bind(rr.order_id),
      ]);
      if (ord) {
        await c.env.DB_CUSTOMERS.prepare(
          `INSERT INTO wallet_transactions (id, customer_id, amount_paise, tx_type, description, order_id)
           VALUES (?, ?, ?, 'credit', 'Refund for returned order', ?)`
        )
          .bind(`wtx_${crypto.randomUUID()}`, rr.customer_id, ord.total_paise, rr.order_id)
          .run();
      }
      return c.json(okEnvelope({ status: 'Refunded' }, c.get('requestId')));
    }
    await c.env.DB_ORDERS.prepare("UPDATE return_requests SET status = 'Rejected' WHERE id = ?").bind(id).run();
    return c.json(okEnvelope({ status: 'Rejected' }, c.get('requestId')));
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

  // Live Multi-Admin WhatsApp Order Notification Queue (Optimistic Version Lock!)
  app.get('/admin/whatsapp/messages', async (c) => {
    requireAdminPerm(c.get('session'), 'whatsapp:*');
    const status = (c.req.query('status') || 'PENDING').toUpperCase();
    const [msgsRes, countsRes] = await Promise.all([
      c.env.DB_CONTROL.prepare('SELECT * FROM whatsapp_messages WHERE status = ? ORDER BY created_at DESC LIMIT 100')
        .bind(status)
        .all(),
      c.env.DB_CONTROL.prepare('SELECT status, COUNT(*) AS cnt FROM whatsapp_messages GROUP BY status').all<{ status: string; cnt: number }>(),
    ]);
    const counts: Record<string, number> = { PENDING: 0, SENDING: 0, SENT: 0, FAILED: 0, CANCELLED: 0 };
    for (const r of countsRes.results ?? []) counts[r.status] = r.cnt;
    return c.json(okEnvelope({ messages: msgsRes.results ?? [], counts }, c.get('requestId')));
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
    return c.json(okEnvelope({ saved: true, platformFeatures: merged }, c.get('requestId')));
  });

  return app;
}
