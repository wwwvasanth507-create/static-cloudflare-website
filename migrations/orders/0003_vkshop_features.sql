-- VKSHOP ORDER DATABASE: Migration 0003 (COD/Wallet/Points channels, Delivery stage, Seller tracking, Return requests)
PRAGMA foreign_keys = ON;

ALTER TABLE orders ADD COLUMN payment_channel TEXT NOT NULL DEFAULT 'direct_upi';
ALTER TABLE orders ADD COLUMN delivery_stage TEXT NOT NULL DEFAULT 'Ordered';
ALTER TABLE orders ADD COLUMN seller_id TEXT DEFAULT 'store-vkshop-official';
ALTER TABLE orders ADD COLUMN tracking_number TEXT;
ALTER TABLE orders ADD COLUMN courier_partner TEXT DEFAULT 'VKshop Logistics';
ALTER TABLE orders ADD COLUMN wallet_deduction_paise INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN reward_points_used INTEGER NOT NULL DEFAULT 0;

ALTER TABLE order_items ADD COLUMN seller_id TEXT DEFAULT 'store-vkshop-official';
ALTER TABLE order_items ADD COLUMN variant_details TEXT;

CREATE TABLE IF NOT EXISTS return_requests (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  order_item_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  seller_id TEXT,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Approved', 'Rejected', 'Refunded')),
  admin_note TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_orders_seller ON orders(seller_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_return_requests_status ON return_requests(status, created_at DESC);
