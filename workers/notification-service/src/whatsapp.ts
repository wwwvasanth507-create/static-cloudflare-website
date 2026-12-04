import { buildWhatsAppDeepLink, formatInternationalPhone } from '@vkshop/shared';
import type { VkshopEnv } from '../../gateway/src/env.ts';
import { unwrapD1 } from '../../gateway/src/free-tier-guard.ts';
import { publishRealtimeEvent } from './index.ts';

export const WHATSAPP_ACTIVITY_EVENTS = [
  'ADDED_TO_CART',
  'UPDATED_CART',
  'REMOVED_FROM_CART',
  'ORDER_PLACED',
  'PAYMENT_SUBMITTED',
  'PAYMENT_APPROVED',
  'PAYMENT_REJECTED',
  'SELLER_ACCEPTED',
  'SELLER_DECLINED',
  'CONFIRMED',
  'PACKED',
  'SHIPPED',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'CANCELLED',
  'RETURN_REQUESTED',
  'RETURN_APPROVED',
  'RETURN_REJECTED',
  'REFUNDED',
  'SELLER_APPROVED',
  'SELLER_REJECTED',
  'SELLER_SUSPENDED',
  'COMPLAINT_RAISED',
  'COMPLAINT_WARNING_ADMIN',
  'COMPLAINT_SELLER_REPLY',
  'NEW_PRODUCT_ADDED',
  'WEEKLY_SELLER_SALES',
  'WALLET_TOPUP_SUBMITTED',
  'WALLET_TOPUP_APPROVED',
  'WALLET_TOPUP_REJECTED',
  'REWARD_POINTS_ADJUSTED',
  'PASSWORD_RESET_TEMP',
] as const;

export type WhatsAppActivityEvent = (typeof WHATSAPP_ACTIVITY_EVENTS)[number];

export interface WhatsAppActivityConfig {
  enabled: boolean;
  autoCloudDispatch: boolean;
  events: Record<string, boolean>;
}

const DEFAULT_WA_CONFIG: WhatsAppActivityConfig = {
  enabled: true,
  autoCloudDispatch: true,
  events: Object.fromEntries(WHATSAPP_ACTIVITY_EVENTS.map((e) => [e, true])),
};

const WA_CONFIG_CACHE = new WeakMap<D1Database, { cfg: WhatsAppActivityConfig; loadedAt: number }>();

export function invalidateWhatsAppConfigCache(env: VkshopEnv): void {
  WA_CONFIG_CACHE.delete(unwrapD1(env.DB_CONTROL));
}

export async function getWhatsAppActivityConfig(env: VkshopEnv): Promise<WhatsAppActivityConfig> {
  const rawControl = unwrapD1(env.DB_CONTROL);
  const cached = WA_CONFIG_CACHE.get(rawControl);
  if (cached && Date.now() - cached.loadedAt < 60_000) {
    return cached.cfg;
  }
  let cfg: WhatsAppActivityConfig = {
    enabled: true,
    autoCloudDispatch: true,
    events: { ...DEFAULT_WA_CONFIG.events },
  };
  try {
    const row = await env.DB_CONTROL.prepare(
      "SELECT setting_value_json FROM system_settings WHERE setting_key = 'whatsapp_activity_config'"
    ).first<{ setting_value_json: string }>();
    if (row?.setting_value_json) {
      const parsed = JSON.parse(row.setting_value_json) as Partial<WhatsAppActivityConfig>;
      cfg = {
        enabled: parsed.enabled !== false,
        autoCloudDispatch: parsed.autoCloudDispatch !== false,
        events: { ...DEFAULT_WA_CONFIG.events, ...(parsed.events ?? {}) },
      };
    }
  } catch {
    // Fallback to all enabled
  }
  WA_CONFIG_CACHE.set(rawControl, { cfg, loadedAt: Date.now() });
  return cfg;
}

async function resolveCustomerPhone(env: VkshopEnv, customerId?: string | null, explicitPhone?: string | null): Promise<string> {
  if (explicitPhone && explicitPhone.trim()) return explicitPhone.trim();
  if (!customerId) return '';
  try {
    const cust = await env.DB_CUSTOMERS.prepare('SELECT phone FROM customers WHERE id = ?')
      .bind(customerId)
      .first<{ phone: string | null }>();
    if (cust?.phone) return cust.phone;
    const addr = await env.DB_CUSTOMERS.prepare(
      'SELECT phone, contact_number FROM customer_addresses WHERE customer_id = ? ORDER BY is_default DESC, created_at DESC LIMIT 1'
    )
      .bind(customerId)
      .first<{ phone: string | null; contact_number: string | null }>();
    return addr?.contact_number || addr?.phone || '';
  } catch {
    return '';
  }
}

export async function enqueueLiveWhatsAppActivity(
  env: VkshopEnv,
  params: {
    eventType: WhatsAppActivityEvent | string;
    orderId: string;
    orderNumber: string;
    customerId?: string | null;
    customerName: string;
    customerPhone?: string | null;
    sellerId?: string | null;
    messageText: string;
    metadata?: Record<string, unknown>;
    notifyAdminBell?: { title: string; message: string; notifType?: string };
  }
): Promise<{ queued: boolean; id?: string; status?: string; deepLink?: string; formattedPhone?: string }> {
  try {
    const cfg = await getWhatsAppActivityConfig(env);
    if (!cfg.enabled || cfg.events[params.eventType] === false) {
      return { queued: false };
    }

    const rawPhone = await resolveCustomerPhone(env, params.customerId, params.customerPhone);
    const formattedPhone = rawPhone ? formatInternationalPhone(rawPhone) : 'NO_PHONE';
    const deepLink = rawPhone ? buildWhatsAppDeepLink(rawPhone, params.messageText) : '';
    const waId = `wa_${crypto.randomUUID()}`;
    let status: 'PENDING' | 'SENT' = 'PENDING';
    let sentByAdminName: string | null = null;
    let sentAt: string | null = null;

    // Optional live automatic dispatch if Meta WhatsApp Cloud API or custom webhook is configured
    if (cfg.autoCloudDispatch && rawPhone) {
      if (env.WHATSAPP_CLOUD_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID) {
        try {
          const resp = await fetch(`https://graph.facebook.com/v20.0/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${env.WHATSAPP_CLOUD_TOKEN}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              messaging_product: 'whatsapp',
              to: formattedPhone,
              type: 'text',
              text: { body: params.messageText },
            }),
          });
          if (resp.ok) {
            status = 'SENT';
            sentByAdminName = 'WhatsApp Cloud Auto';
            sentAt = new Date().toISOString();
          }
        } catch {
          // Keep PENDING in Admin live dispatcher queue
        }
      } else if (env.WHATSAPP_WEBHOOK_URL) {
        try {
          const resp = await fetch(env.WHATSAPP_WEBHOOK_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id: waId,
              eventType: params.eventType,
              orderId: params.orderId,
              orderNumber: params.orderNumber,
              customerName: params.customerName,
              phone: formattedPhone,
              messageText: params.messageText,
              deepLink,
              metadata: params.metadata ?? {},
            }),
          });
          if (resp.ok) {
            status = 'SENT';
            sentByAdminName = 'Webhook Auto Dispatch';
            sentAt = new Date().toISOString();
          }
        } catch {
          // Keep PENDING
        }
      }
    }

    const stmts: D1PreparedStatement[] = [
      env.DB_CONTROL.prepare(
        `INSERT INTO whatsapp_messages
         (id, order_id, order_number, customer_name, customer_phone, formatted_phone, message_text, deep_link, status, sent_by_admin_name, sent_at, event_type, customer_id, seller_id, metadata_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        waId,
        params.orderId,
        params.orderNumber,
        params.customerName,
        rawPhone,
        formattedPhone,
        params.messageText,
        deepLink,
        status,
        sentByAdminName,
        sentAt,
        params.eventType,
        params.customerId ?? null,
        params.sellerId ?? null,
        JSON.stringify(params.metadata ?? {})
      ),
    ];

    if (params.notifyAdminBell) {
      stmts.push(
        env.DB_CONTROL.prepare(
          `INSERT INTO admin_notifications (id, title, message, notif_type, related_id)
           VALUES (?, ?, ?, ?, ?)`
        ).bind(
          `notif_${crypto.randomUUID()}`,
          params.notifyAdminBell.title,
          params.notifyAdminBell.message,
          params.notifyAdminBell.notifType || params.eventType.toLowerCase(),
          params.orderId
        )
      );
    }

    await env.DB_CONTROL.batch(stmts);

    const livePayload = {
      id: waId,
      eventType: params.eventType,
      orderId: params.orderId,
      orderNumber: params.orderNumber,
      customerName: params.customerName,
      formattedPhone,
      messageText: params.messageText,
      deepLink,
      status,
      createdAt: new Date().toISOString(),
    };

    const broadcasts: Array<Promise<void>> = [
      publishRealtimeEvent(env, 'admin:all', 'WHATSAPP_ACTIVITY', livePayload),
    ];
    if (params.customerId) {
      broadcasts.push(publishRealtimeEvent(env, `customer:${params.customerId}`, 'WHATSAPP_ACTIVITY', livePayload));
    }
    if (params.sellerId) {
      broadcasts.push(publishRealtimeEvent(env, `seller:${params.sellerId}`, 'WHATSAPP_ACTIVITY', livePayload));
    }
    await Promise.all(broadcasts);

    return { queued: true, id: waId, status, deepLink, formattedPhone };
  } catch {
    return { queued: false };
  }
}
