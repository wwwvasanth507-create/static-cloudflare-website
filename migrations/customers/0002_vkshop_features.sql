-- VKSHOP CUSTOMER DATABASE: Migration 0002 (CID Address Fields, Wallet, Rewards, Support Thread, Recently Viewed, Search History)
PRAGMA foreign_keys = ON;

ALTER TABLE customers ADD COLUMN username TEXT;

ALTER TABLE customer_addresses ADD COLUMN door_no TEXT DEFAULT '';
ALTER TABLE customer_addresses ADD COLUMN street TEXT DEFAULT '';
ALTER TABLE customer_addresses ADD COLUMN village_city TEXT DEFAULT '';
ALTER TABLE customer_addresses ADD COLUMN post_name TEXT DEFAULT '';
ALTER TABLE customer_addresses ADD COLUMN taluk_name TEXT DEFAULT '';
ALTER TABLE customer_addresses ADD COLUMN district TEXT DEFAULT '';
ALTER TABLE customer_addresses ADD COLUMN landmark TEXT DEFAULT '';
ALTER TABLE customer_addresses ADD COLUMN contact_number TEXT DEFAULT '';

CREATE TABLE IF NOT EXISTS wallet_transactions (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  amount_paise INTEGER NOT NULL CHECK (amount_paise >= 0),
  tx_type TEXT NOT NULL CHECK (tx_type IN ('credit', 'debit')),
  description TEXT NOT NULL,
  order_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS reward_points (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  points INTEGER NOT NULL CHECK (points >= 0),
  tx_type TEXT NOT NULL CHECK (tx_type IN ('credit', 'debit')),
  description TEXT NOT NULL,
  order_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS support_messages (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
  sender_id TEXT NOT NULL,
  sender_role TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS recently_viewed (
  customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL,
  viewed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (customer_id, product_id)
);

CREATE TABLE IF NOT EXISTS search_history (
  id TEXT PRIMARY KEY,
  customer_id TEXT REFERENCES customers(id) ON DELETE CASCADE,
  query TEXT NOT NULL,
  searched_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_wallet_cust ON wallet_transactions(customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_rewards_cust ON reward_points(customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_recently_viewed_cust ON recently_viewed(customer_id, viewed_at DESC);
