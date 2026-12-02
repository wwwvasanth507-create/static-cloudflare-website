-- VKSHOP CONTROL DATABASE: Migration 0003 (VKShop Parity — Sellers KYC, Commissions, Verifiers, Banners, Complaints, WhatsApp Queue, Sub-Admins)
PRAGMA foreign_keys = ON;

ALTER TABLE admin_users ADD COLUMN staff_type TEXT NOT NULL DEFAULT 'admin';
ALTER TABLE admin_users ADD COLUMN custom_permissions_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE admin_users ADD COLUMN username TEXT;

CREATE TABLE IF NOT EXISTS store_profiles (
  id TEXT PRIMARY KEY,
  owner_email TEXT NOT NULL UNIQUE,
  owner_username TEXT NOT NULL UNIQUE,
  owner_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  store_name TEXT NOT NULL UNIQUE,
  description TEXT DEFAULT '',
  logo_key TEXT,
  banner_key TEXT,
  aadhaar_number TEXT NOT NULL,
  aadhaar_front_key TEXT NOT NULL,
  aadhaar_back_key TEXT NOT NULL,
  photo_key TEXT NOT NULL,
  signature_key TEXT NOT NULL,
  agreed_to_terms INTEGER NOT NULL DEFAULT 1 CHECK (agreed_to_terms IN (0, 1)),
  store_address TEXT DEFAULT '',
  store_contact TEXT NOT NULL,
  upi_id TEXT NOT NULL,
  qr_code_key TEXT,
  status TEXT NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Approved', 'Suspended', 'Rejected')),
  rejection_reason TEXT,
  balance_paise INTEGER NOT NULL DEFAULT 0,
  commission_percentage REAL NOT NULL DEFAULT 10.0,
  total_sales_paise INTEGER NOT NULL DEFAULT 0,
  sales_at_last_commission_paise INTEGER NOT NULL DEFAULT 0,
  commission_payment_status TEXT NOT NULL DEFAULT 'Paid' CHECK (commission_payment_status IN ('Paid', 'Requested', 'Submitted', 'Suspended')),
  commission_requested_at TEXT,
  commission_carryover_paise INTEGER NOT NULL DEFAULT 0,
  last_commission_paid_at TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS seller_verifiers (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES store_profiles(id) ON DELETE CASCADE,
  username TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  is_suspended INTEGER NOT NULL DEFAULT 0 CHECK (is_suspended IN (0, 1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS banners (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  subtitle TEXT DEFAULT '',
  badge_text TEXT DEFAULT 'Limited Offer',
  image_key TEXT,
  link_url TEXT DEFAULT '/?view=shop',
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  expires_at TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS commission_payments (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES store_profiles(id) ON DELETE CASCADE,
  amount_paise INTEGER NOT NULL CHECK (amount_paise >= 0),
  screenshot_key TEXT NOT NULL,
  transaction_id TEXT NOT NULL,
  contact_number TEXT NOT NULL,
  description TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'In progress' CHECK (status IN ('In progress', 'Paid', 'Rejected')),
  rejected_reason TEXT,
  reviewed_by TEXT,
  reviewed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS commission_reports (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES store_profiles(id) ON DELETE CASCADE,
  commission_payment_id TEXT REFERENCES commission_payments(id) ON DELETE SET NULL,
  explanation TEXT NOT NULL,
  proof_file_key TEXT,
  status TEXT NOT NULL DEFAULT 'Open' CHECK (status IN ('Open', 'Under Review', 'Resolved', 'Closed')),
  admin_reply TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS seller_notices (
  id TEXT PRIMARY KEY,
  seller_id TEXT REFERENCES store_profiles(id) ON DELETE CASCADE,
  title TEXT DEFAULT 'Platform Notice',
  message TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS seller_feedbacks (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES store_profiles(id) ON DELETE CASCADE,
  store_name TEXT NOT NULL,
  subject TEXT NOT NULL,
  message TEXT NOT NULL,
  is_read INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS complaints (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  seller_id TEXT REFERENCES store_profiles(id) ON DELETE SET NULL,
  order_id TEXT,
  subject TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Open' CHECK (status IN ('Open', 'Investigating', 'Resolved')),
  warning_message TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS whatsapp_messages (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  order_number TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_phone TEXT NOT NULL,
  formatted_phone TEXT NOT NULL,
  message_text TEXT NOT NULL,
  deep_link TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'OPENED', 'SENDING', 'SENT', 'CANCELLED', 'FAILED')),
  version INTEGER NOT NULL DEFAULT 1,
  sent_by_admin_id TEXT,
  sent_by_admin_name TEXT,
  sent_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS whatsapp_message_audits (
  id TEXT PRIMARY KEY,
  whatsapp_message_id TEXT NOT NULL REFERENCES whatsapp_messages(id) ON DELETE CASCADE,
  actor_admin_id TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS admin_notifications (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  notif_type TEXT NOT NULL DEFAULT 'order_created',
  is_read INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0, 1)),
  related_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

INSERT OR IGNORE INTO system_settings (setting_key, setting_value_json, updated_by) VALUES
  ('platform_features', '{"enableOutForDelivery":true,"enableDelivered":true,"enableReturns":true,"enableUpi":true,"enableCod":true,"taxGstPercentage":18,"shippingFeePaise":4900,"freeShippingThresholdPaise":99900,"globalCommissionPercent":10}', 'system');

INSERT OR IGNORE INTO store_profiles (
  id, owner_email, owner_username, owner_name, password_hash, password_salt, store_name, description,
  aadhaar_number, aadhaar_front_key, aadhaar_back_key, photo_key, signature_key, agreed_to_terms,
  store_address, store_contact, upi_id, status, commission_percentage, is_active
) VALUES (
  'store-vkshop-official', 'official@vkshop.in', 'vkshop_official', 'VKSHOP Official Flagship',
  'seed_locked', 'seed_salt', 'VKSHOP Official Store', 'Verified flagship store offering curated electronics, fashion, cookware, and heritage books.',
  '000000000000', 'kyc/seed-front', 'kyc/seed-back', 'kyc/seed-photo', 'kyc/seed-sign', 1,
  'Chennai, Tamil Nadu, India', '9876543210', 'vkshop@upi', 'Approved', 10.0, 1
);

INSERT OR IGNORE INTO banners (id, title, subtitle, badge_text, link_url, sort_order, is_active) VALUES
  ('bnr-1', 'Discover The Best Tech & Heritage Deals', 'Explore smartphones, AMOLED wearables, South Indian brass craft, and pure handloom apparel at unbeatable prices.', 'Limited Offer', '/?view=shop', 1, 1),
  ('bnr-2', 'Flat 10% Off With Code VKSHOP10', 'Shop verified sellers across India with instant UPI & Cash on Delivery.', 'Mega Sale', '/?category=electronics', 2, 1);

CREATE INDEX IF NOT EXISTS idx_store_profiles_status ON store_profiles(status, is_active);
CREATE INDEX IF NOT EXISTS idx_seller_verifiers_store ON seller_verifiers(store_id);
CREATE INDEX IF NOT EXISTS idx_whatsapp_status ON whatsapp_messages(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_notif_read ON admin_notifications(is_read, created_at DESC);
