-- VKSHOP CONTROL DATABASE: Migration 0004 (Dedicated Seller & Verifier Sessions Table without admin_users FK constraint)
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS portal_sessions (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('seller', 'verifier')),
  token_hash TEXT NOT NULL UNIQUE,
  device_label TEXT NOT NULL,
  ip_address TEXT,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_portal_sessions_actor ON portal_sessions(actor_id, expires_at);
