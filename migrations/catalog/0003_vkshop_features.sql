-- VKSHOP CATALOG DATABASE: Migration 0003 (Brands, Seller ownership, Region/Pincode availability, Q&A, Review Replies)
PRAGMA foreign_keys = ON;

ALTER TABLE categories ADD COLUMN icon TEXT NOT NULL DEFAULT 'fa-tag';

CREATE TABLE IF NOT EXISTS brands (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  slug TEXT NOT NULL UNIQUE,
  logo_key TEXT,
  category_id TEXT REFERENCES categories(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

ALTER TABLE products ADD COLUMN seller_id TEXT NOT NULL DEFAULT 'store-vkshop-official';
ALTER TABLE products ADD COLUMN seller_name TEXT NOT NULL DEFAULT 'VKSHOP Official Store';
ALTER TABLE products ADD COLUMN barcode TEXT;
ALTER TABLE products ADD COLUMN features_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE products ADD COLUMN specifications_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE products ADD COLUMN warranty TEXT DEFAULT '1 Year Manufacturer Warranty';
ALTER TABLE products ADD COLUMN delivery_days INTEGER NOT NULL DEFAULT 4;
ALTER TABLE products ADD COLUMN is_digital INTEGER NOT NULL DEFAULT 0 CHECK (is_digital IN (0, 1));
ALTER TABLE products ADD COLUMN available_countries_json TEXT NOT NULL DEFAULT '["India"]';
ALTER TABLE products ADD COLUMN available_states_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE products ADD COLUMN available_districts_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE products ADD COLUMN available_pincodes_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE products ADD COLUMN views_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN clicks_count INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS product_questions (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  question TEXT NOT NULL,
  answer TEXT,
  answered_by TEXT,
  answered_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS review_replies (
  id TEXT PRIMARY KEY,
  review_id TEXT NOT NULL REFERENCES product_reviews(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  user_name TEXT NOT NULL,
  user_role TEXT NOT NULL,
  reply_text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

UPDATE categories SET icon = 'fa-microchip' WHERE slug = 'electronics';
UPDATE categories SET icon = 'fa-shirt' WHERE slug = 'fashion';
UPDATE categories SET icon = 'fa-kitchen-set' WHERE slug = 'home-kitchen';
UPDATE categories SET icon = 'fa-book-open' WHERE slug = 'books-media';
UPDATE categories SET icon = 'fa-basket-shopping' WHERE slug = 'grocery-essentials';

INSERT OR IGNORE INTO brands (id, name, slug, category_id) VALUES
  ('brd-soundcore', 'SoundCore India', 'soundcore-india', 'cat-electronics'),
  ('brd-chronopulse', 'ChronoPulse', 'chronopulse', 'cat-electronics'),
  ('brd-kaveri', 'Kaveri Looms', 'kaveri-looms', 'cat-fashion'),
  ('brd-kumbakonam', 'Kumbakonam Craft', 'kumbakonam-craft', 'cat-home'),
  ('brd-agraharam', 'Agraharam Naturals', 'agraharam-naturals', 'cat-grocery'),
  ('brd-sangam', 'Sangam Press', 'sangam-press', 'cat-books');

CREATE INDEX IF NOT EXISTS idx_products_seller ON products(seller_id, is_active);
CREATE INDEX IF NOT EXISTS idx_product_questions_prod ON product_questions(product_id, created_at DESC);
