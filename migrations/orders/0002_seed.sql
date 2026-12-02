-- VKSHOP ORDER DATABASE: Seed 0002
INSERT OR IGNORE INTO coupons (id, code, discount_type, discount_value, min_order_paise, max_discount_paise, is_active) VALUES
  ('cpn-vk10', 'VKSHOP10', 'percent', 10, 50000, 100000, 1),
  ('cpn-tamil100', 'VANAKKAM100', 'flat', 10000, 99900, 10000, 1);
