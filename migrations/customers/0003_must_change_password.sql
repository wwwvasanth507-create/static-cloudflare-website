-- VKSHOP CUSTOMERS DATABASE: Migration 0003 (Force Password Change Gate on Temporary Password Reset)
PRAGMA foreign_keys = ON;

ALTER TABLE customers ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0, 1));
ALTER TABLE customers ADD COLUMN temp_password_claimed INTEGER NOT NULL DEFAULT 0 CHECK (temp_password_claimed IN (0, 1));
ALTER TABLE customers ADD COLUMN temp_password_issued_at TEXT;
