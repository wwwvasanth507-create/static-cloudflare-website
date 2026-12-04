-- VKSHOP CONTROL DATABASE: Migration 0008 (Multi-Worker Cluster Mesh, Auto-Discovery, Free-Limit Failover & Cross-Worker Sync)
PRAGMA foreign_keys = ON;

ALTER TABLE service_registry ADD COLUMN node_key TEXT;
ALTER TABLE service_registry ADD COLUMN requests_today INTEGER NOT NULL DEFAULT 0;
ALTER TABLE service_registry ADD COLUMN max_requests_daily INTEGER NOT NULL DEFAULT 95000;
ALTER TABLE service_registry ADD COLUMN observability_events_today INTEGER NOT NULL DEFAULT 0;
ALTER TABLE service_registry ADD COLUMN max_observability_daily INTEGER NOT NULL DEFAULT 180000;
ALTER TABLE service_registry ADD COLUMN usage_date_ist TEXT DEFAULT '';
ALTER TABLE service_registry ADD COLUMN last_latency_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE service_registry ADD COLUMN is_enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE service_registry ADD COLUMN is_primary_hub INTEGER NOT NULL DEFAULT 0;
ALTER TABLE service_registry ADD COLUMN cluster_role TEXT NOT NULL DEFAULT 'peer';
ALTER TABLE service_registry ADD COLUMN r2_bucket_id TEXT;
ALTER TABLE service_registry ADD COLUMN d1_shards_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE service_registry ADD COLUMN last_synced_at TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_service_registry_node_key
  ON service_registry(node_key) WHERE node_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_service_registry_workers_active
  ON service_registry(resource_type, is_enabled, priority);

CREATE TABLE IF NOT EXISTS cluster_sync_log (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  domain_name TEXT NOT NULL,
  direction TEXT NOT NULL DEFAULT 'push' CHECK (direction IN ('push', 'pull')),
  rows_synced INTEGER NOT NULL DEFAULT 0,
  checksum_sha256 TEXT,
  status TEXT NOT NULL DEFAULT 'SUCCESS' CHECK (status IN ('SUCCESS', 'FAILED')),
  error_message TEXT,
  synced_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

INSERT OR IGNORE INTO system_settings (setting_key, setting_value_json, updated_by) VALUES
  (
    'cluster_config',
    '{"primaryDomain":"","autoFailoverEnabled":true,"autoSwitchThresholdPct":85,"loadBalanceStrategy":"least_used","autoReplicateOnWrite":true}',
    'system'
  );
