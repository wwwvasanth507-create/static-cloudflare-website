-- VKSHOP INVENTORY DATABASE: Seed 0002
INSERT OR IGNORE INTO warehouses (id, code, name, city, state) VALUES
  ('wh-chennai-01', 'MAA-01', 'VKSHOP Chennai Fulfillment Hub', 'Chennai', 'Tamil Nadu'),
  ('wh-bengaluru-01', 'BLR-01', 'VKSHOP Bengaluru South Hub', 'Bengaluru', 'Karnataka');

INSERT OR IGNORE INTO inventory (id, product_id, variant_id, sku, warehouse_id, available_qty, reserved_qty, reorder_level) VALUES
  ('inv-1', 'prd-anc-headphones', 'var-anc-black', 'VK-EL-1001-BLK', 'wh-chennai-01', 45, 0, 5),
  ('inv-2', 'prd-anc-headphones', 'var-anc-blue', 'VK-EL-1001-BLU', 'wh-chennai-01', 25, 0, 5),
  ('inv-3', 'prd-smartwatch-amoled', NULL, 'VK-EL-1002', 'wh-chennai-01', 60, 0, 8),
  ('inv-4', 'prd-kanchipuram-kurta', 'var-kurta-m', 'VK-FA-2001-M', 'wh-chennai-01', 35, 0, 5),
  ('inv-5', 'prd-kanchipuram-kurta', 'var-kurta-l', 'VK-FA-2001-L', 'wh-chennai-01', 40, 0, 5),
  ('inv-6', 'prd-filter-coffee', NULL, 'VK-HK-3001', 'wh-chennai-01', 80, 0, 10),
  ('inv-7', 'prd-cheekko-oil', NULL, 'VK-GR-4001', 'wh-chennai-01', 120, 0, 15),
  ('inv-8', 'prd-tamil-thirukkural', NULL, 'VK-BK-5001', 'wh-chennai-01', 95, 0, 10);
