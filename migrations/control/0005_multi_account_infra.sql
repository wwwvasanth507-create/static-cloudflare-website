-- VKSHOP CONTROL DATABASE: Migration 0005 (Multi-Account D1 Free-Tier Limits, Worker Nodes & Strict 9.5 GB R2 Cap)
PRAGMA foreign_keys = ON;

ALTER TABLE cloudflare_accounts ADD COLUMN worker_url TEXT;
ALTER TABLE cloudflare_accounts ADD COLUMN max_d1_databases INTEGER NOT NULL DEFAULT 10;
ALTER TABLE cloudflare_accounts ADD COLUMN max_r2_bytes INTEGER NOT NULL DEFAULT 10200547328;

ALTER TABLE database_shards ADD COLUMN rows_read_today INTEGER NOT NULL DEFAULT 0;
ALTER TABLE database_shards ADD COLUMN rows_written_today INTEGER NOT NULL DEFAULT 0;
ALTER TABLE database_shards ADD COLUMN storage_bytes_used INTEGER NOT NULL DEFAULT 0;
ALTER TABLE database_shards ADD COLUMN usage_date_ist TEXT DEFAULT '';
ALTER TABLE database_shards ADD COLUMN max_rows_read_daily INTEGER NOT NULL DEFAULT 4500000;
ALTER TABLE database_shards ADD COLUMN max_rows_written_daily INTEGER NOT NULL DEFAULT 85000;
ALTER TABLE database_shards ADD COLUMN max_storage_bytes INTEGER NOT NULL DEFAULT 4831838208;
ALTER TABLE database_shards ADD COLUMN is_external_api INTEGER NOT NULL DEFAULT 0;
ALTER TABLE database_shards ADD COLUMN is_enabled INTEGER NOT NULL DEFAULT 1;

-- Upgrade seeded Primary R2 bucket ceiling from 5 GB to exact 9.5 GB (10,200,547,328 bytes)
UPDATE storage_buckets
SET max_capacity_bytes = 10200547328
WHERE id = 'bkt-primary' AND max_capacity_bytes < 10200547328;

-- Seed local bound D1 databases whenever acc-primary exists
INSERT OR IGNORE INTO database_shards (
  id, account_uuid, domain_name, d1_database_id, binding_name, is_primary, verified_primary, health_status, priority, is_external_api, is_enabled
)
SELECT 'shard-control-primary', 'acc-primary', 'control', 'vkshop-control-binding', 'DB_CONTROL', 1, 1, 'healthy', 1, 0, 1
FROM cloudflare_accounts WHERE id = 'acc-primary';

INSERT OR IGNORE INTO database_shards (
  id, account_uuid, domain_name, d1_database_id, binding_name, is_primary, verified_primary, health_status, priority, is_external_api, is_enabled
)
SELECT 'shard-customers-primary', 'acc-primary', 'customers', 'vkshop-customers-binding', 'DB_CUSTOMERS', 1, 1, 'healthy', 1, 0, 1
FROM cloudflare_accounts WHERE id = 'acc-primary';

INSERT OR IGNORE INTO database_shards (
  id, account_uuid, domain_name, d1_database_id, binding_name, is_primary, verified_primary, health_status, priority, is_external_api, is_enabled
)
SELECT 'shard-catalog-primary', 'acc-primary', 'catalog', 'vkshop-catalog-binding', 'DB_CATALOG', 1, 1, 'healthy', 1, 0, 1
FROM cloudflare_accounts WHERE id = 'acc-primary';

INSERT OR IGNORE INTO database_shards (
  id, account_uuid, domain_name, d1_database_id, binding_name, is_primary, verified_primary, health_status, priority, is_external_api, is_enabled
)
SELECT 'shard-orders-primary', 'acc-primary', 'orders', 'vkshop-orders-binding', 'DB_ORDERS', 1, 1, 'healthy', 1, 0, 1
FROM cloudflare_accounts WHERE id = 'acc-primary';

INSERT OR IGNORE INTO database_shards (
  id, account_uuid, domain_name, d1_database_id, binding_name, is_primary, verified_primary, health_status, priority, is_external_api, is_enabled
)
SELECT 'shard-inventory-primary', 'acc-primary', 'inventory', 'vkshop-inventory-binding', 'DB_INVENTORY', 1, 1, 'healthy', 1, 0, 1
FROM cloudflare_accounts WHERE id = 'acc-primary';

INSERT OR IGNORE INTO database_shards (
  id, account_uuid, domain_name, d1_database_id, binding_name, is_primary, verified_primary, health_status, priority, is_external_api, is_enabled
)
SELECT 'shard-analytics-primary', 'acc-primary', 'analytics', 'vkshop-analytics-binding', 'DB_ANALYTICS', 1, 1, 'healthy', 1, 0, 1
FROM cloudflare_accounts WHERE id = 'acc-primary';

CREATE INDEX IF NOT EXISTS idx_shards_domain_prio ON database_shards(domain_name, is_enabled, priority);
