-- VKSHOP CONTROL DATABASE: Migration 0009 (WhatsApp Temp Password Resets & One-Time Login Enforcement Across All Roles)
PRAGMA foreign_keys = ON;

ALTER TABLE admin_users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0, 1));
ALTER TABLE admin_users ADD COLUMN temp_password_claimed INTEGER NOT NULL DEFAULT 0 CHECK (temp_password_claimed IN (0, 1));
ALTER TABLE admin_users ADD COLUMN temp_password_issued_at TEXT;

ALTER TABLE store_profiles ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0, 1));
ALTER TABLE store_profiles ADD COLUMN temp_password_claimed INTEGER NOT NULL DEFAULT 0 CHECK (temp_password_claimed IN (0, 1));
ALTER TABLE store_profiles ADD COLUMN temp_password_issued_at TEXT;

ALTER TABLE seller_verifiers ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0, 1));
ALTER TABLE seller_verifiers ADD COLUMN temp_password_claimed INTEGER NOT NULL DEFAULT 0 CHECK (temp_password_claimed IN (0, 1));
ALTER TABLE seller_verifiers ADD COLUMN temp_password_issued_at TEXT;

CREATE TABLE IF NOT EXISTS password_reset_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  user_role TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('customer', 'seller', 'verifier', 'staff')),
  user_name TEXT NOT NULL,
  email TEXT NOT NULL,
  username TEXT,
  phone TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'TEMP_SENT', 'COMPLETED', 'CANCELLED')),
  issued_by_admin_id TEXT,
  issued_by_admin_name TEXT,
  issued_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_pwd_reset_status ON password_reset_requests(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pwd_reset_email ON password_reset_requests(email, created_at DESC);
