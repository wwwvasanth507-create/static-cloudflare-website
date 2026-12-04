-- VKSHOP CONTROL DATABASE: Migration 0007 (Seller Agreement Gate, Order Complaints Thread, Rewards Config, Live WhatsApp Seller/Wallet Events)
PRAGMA foreign_keys = ON;

ALTER TABLE store_profiles ADD COLUMN agreement_viewed_at TEXT;
ALTER TABLE store_profiles ADD COLUMN agreement_viewed_by TEXT;

ALTER TABLE complaints ADD COLUMN admin_details TEXT;
ALTER TABLE complaints ADD COLUMN seller_reply TEXT;
ALTER TABLE complaints ADD COLUMN seller_replied_at TEXT;
ALTER TABLE complaints ADD COLUMN customer_email TEXT;
ALTER TABLE complaints ADD COLUMN customer_phone TEXT;

INSERT OR IGNORE INTO system_settings (setting_key, setting_value_json, updated_by) VALUES
  (
    'reward_settings',
    '{"enableRewards":true,"pointsPer100Inr":1,"pointValuePaise":100,"maxRedeemPercent":100,"minOrderForRewardsPaise":0}',
    'system'
  );

UPDATE system_settings
SET setting_value_json = '{"enabled":true,"autoCloudDispatch":true,"events":{"ADDED_TO_CART":true,"UPDATED_CART":true,"REMOVED_FROM_CART":true,"ORDER_PLACED":true,"PAYMENT_SUBMITTED":true,"PAYMENT_APPROVED":true,"PAYMENT_REJECTED":true,"SELLER_ACCEPTED":true,"SELLER_DECLINED":true,"CONFIRMED":true,"PACKED":true,"SHIPPED":true,"OUT_FOR_DELIVERY":true,"DELIVERED":true,"CANCELLED":true,"RETURN_REQUESTED":true,"RETURN_APPROVED":true,"RETURN_REJECTED":true,"REFUNDED":true,"SELLER_APPROVED":true,"SELLER_REJECTED":true,"SELLER_SUSPENDED":true,"COMPLAINT_RAISED":true,"COMPLAINT_WARNING_ADMIN":true,"COMPLAINT_SELLER_REPLY":true,"NEW_PRODUCT_ADDED":true,"WEEKLY_SELLER_SALES":true,"WALLET_TOPUP_SUBMITTED":true,"WALLET_TOPUP_APPROVED":true,"WALLET_TOPUP_REJECTED":true,"REWARD_POINTS_ADJUSTED":true}}'
WHERE setting_key = 'whatsapp_activity_config';

CREATE INDEX IF NOT EXISTS idx_complaints_seller ON complaints(seller_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_complaints_order ON complaints(order_id);
