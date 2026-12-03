-- VKSHOP ORDER DATABASE: Migration 0004 (Two-Stage Admin Verification -> Seller/Verifier Acceptance + Idempotent Seller Credit)
PRAGMA foreign_keys = ON;

ALTER TABLE orders ADD COLUMN admin_verified_status TEXT NOT NULL DEFAULT 'PENDING';
ALTER TABLE orders ADD COLUMN admin_verified_by TEXT;
ALTER TABLE orders ADD COLUMN admin_verified_at TEXT;
ALTER TABLE orders ADD COLUMN seller_acceptance_status TEXT NOT NULL DEFAULT 'AWAITING_ADMIN';
ALTER TABLE orders ADD COLUMN seller_decision_by TEXT;
ALTER TABLE orders ADD COLUMN seller_decision_at TEXT;
ALTER TABLE orders ADD COLUMN seller_decision_reason TEXT;
ALTER TABLE orders ADD COLUMN seller_credited INTEGER NOT NULL DEFAULT 0;

UPDATE orders
SET admin_verified_status = 'APPROVED',
    seller_acceptance_status = 'ACCEPTED'
WHERE order_status IN ('CONFIRMED', 'PACKED', 'SHIPPED', 'DELIVERED');

CREATE INDEX IF NOT EXISTS idx_orders_seller_stage ON orders(seller_id, admin_verified_status, seller_acceptance_status);
