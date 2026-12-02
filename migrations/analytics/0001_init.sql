-- VKSHOP ANALYTICS DATABASE: Migration 0001
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS migration_versions (
  version TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS analytics_events (
  id TEXT PRIMARY KEY,
  event_name TEXT NOT NULL,
  actor_id TEXT,
  entity_type TEXT,
  entity_id TEXT,
  properties_json TEXT NOT NULL,
  occurred_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS daily_sales (
  sales_date TEXT PRIMARY KEY,
  order_count INTEGER NOT NULL DEFAULT 0 CHECK (order_count >= 0),
  gross_revenue_paise INTEGER NOT NULL DEFAULT 0 CHECK (gross_revenue_paise >= 0),
  discount_paise INTEGER NOT NULL DEFAULT 0 CHECK (discount_paise >= 0),
  tax_paise INTEGER NOT NULL DEFAULT 0 CHECK (tax_paise >= 0),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS customer_metrics (
  customer_id TEXT PRIMARY KEY,
  total_orders INTEGER NOT NULL DEFAULT 0 CHECK (total_orders >= 0),
  lifetime_spend_paise INTEGER NOT NULL DEFAULT 0 CHECK (lifetime_spend_paise >= 0),
  last_order_at TEXT
);

CREATE TABLE IF NOT EXISTS product_metrics (
  product_id TEXT PRIMARY KEY,
  views_count INTEGER NOT NULL DEFAULT 0 CHECK (views_count >= 0),
  units_sold INTEGER NOT NULL DEFAULT 0 CHECK (units_sold >= 0),
  revenue_paise INTEGER NOT NULL DEFAULT 0 CHECK (revenue_paise >= 0),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS payment_metrics (
  metric_date TEXT NOT NULL,
  provider TEXT NOT NULL,
  success_count INTEGER NOT NULL DEFAULT 0 CHECK (success_count >= 0),
  failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  verified_amount_paise INTEGER NOT NULL DEFAULT 0 CHECK (verified_amount_paise >= 0),
  PRIMARY KEY (metric_date, provider)
);

CREATE INDEX IF NOT EXISTS idx_analytics_events_name ON analytics_events(event_name, occurred_at DESC);
