-- VKSHOP CONTROL DATABASE: Migration 0006 (Live All-Activity WhatsApp Dispatch & Activity Toggles)
PRAGMA foreign_keys = ON;

ALTER TABLE whatsapp_messages ADD COLUMN event_type TEXT NOT NULL DEFAULT 'ORDER_PLACED';
ALTER TABLE whatsapp_messages ADD COLUMN customer_id TEXT;
ALTER TABLE whatsapp_messages ADD COLUMN seller_id TEXT;
ALTER TABLE whatsapp_messages ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}';

INSERT OR IGNORE INTO system_settings (setting_key, setting_value_json, updated_by) VALUES
  (
    'whatsapp_activity_config',
    '{"enabled":true,"autoCloudDispatch":true,"events":{"ADDED_TO_CART":true,"UPDATED_CART":true,"REMOVED_FROM_CART":true,"ORDER_PLACED":true,"PAYMENT_SUBMITTED":true,"PAYMENT_APPROVED":true,"PAYMENT_REJECTED":true,"SELLER_ACCEPTED":true,"SELLER_DECLINED":true,"CONFIRMED":true,"PACKED":true,"SHIPPED":true,"OUT_FOR_DELIVERY":true,"DELIVERED":true,"CANCELLED":true,"RETURN_REQUESTED":true,"RETURN_APPROVED":true,"RETURN_REJECTED":true,"REFUNDED":true}}',
    'system'
  );

CREATE INDEX IF NOT EXISTS idx_whatsapp_event ON whatsapp_messages(event_type, created_at DESC);
