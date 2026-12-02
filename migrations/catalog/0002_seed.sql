-- VKSHOP CATALOG DATABASE: Seed 0002
INSERT OR IGNORE INTO categories (id, slug, name_en, name_ta, description, sort_order) VALUES
  ('cat-electronics', 'electronics', 'Electronics', 'மின்னணு சாதனங்கள்', 'Smart audio, laptops, accessories & wearables', 1),
  ('cat-fashion', 'fashion', 'Fashion & Apparel', 'ஆடை & அலங்காரம்', 'Ethnic wear, casuals, footwear & watches', 2),
  ('cat-home', 'home-kitchen', 'Home & Kitchen', 'வீடு & சமையலறை', 'Appliances, cookware & smart home', 3),
  ('cat-books', 'books-media', 'Books & Learning', 'புத்தகங்கள் & கல்வி', 'Technical, literature & Tamil classics', 4),
  ('cat-grocery', 'grocery-essentials', 'Groceries & Staples', 'மளிகை & அத்தியாவசியம்', 'Cold-pressed oils, spices & daily essentials', 5);

INSERT OR IGNORE INTO products (
  id, category_id, sku, slug, title_en, title_ta, brand,
  description_en, description_ta, price_paise, mrp_paise, gst_bps, is_featured, is_trending, rating_avg_bps, review_count
) VALUES
  (
    'prd-anc-headphones', 'cat-electronics', 'VK-EL-1001', 'vk-soundcore-anc-pro',
    'VK SoundPro ANC Wireless Headphones', 'விகே சவுண்ட்ப்ரோ வயர்லெஸ் ஹெட்போன்', 'SoundCore India',
    '45dB Hybrid Active Noise Cancellation, 50-hour battery backup, dual-device Bluetooth 5.4, Type-C fast charging.',
    '45dB ஹைப்ரிட் இரைச்சல் நீக்கம், 50 மணி நேர பேட்டரி, Type-C அதிவேக சார்ஜிங்.',
    499900, 799900, 1800, 1, 1, 470, 24
  ),
  (
    'prd-smartwatch-amoled', 'cat-electronics', 'VK-EL-1002', 'vk-chrono-amoled-watch',
    'ChronoPulse 1.43" AMOLED Smart Watch', 'க்ரோனோபல்ஸ் AMOLED ஸ்மார்ட் வாட்ச்', 'ChronoPulse',
    'Always-on AMOLED display, Bluetooth calling, SpO2 & heart-rate tracking, IP68 water resistance.',
    'AMOLED திரை, புளூடூத் அழைப்பு, இதயத்துடிப்பு மற்றும் IP68 நீர் பாதுகாப்பு.',
    349900, 599900, 1800, 1, 1, 450, 18
  ),
  (
    'prd-kanchipuram-kurta', 'cat-fashion', 'VK-FA-2001', 'vk-handloom-cotton-kurta',
    'Handloom Pure Cotton Festive Kurta Set', 'கைத்தறி தூய பருத்தி குர்தா செட்', 'Kaveri Looms',
    'Breathable 100% combed handloom cotton crafted by Tamil Nadu weavers with tailored comfort fit.',
    'தமிழ்நாடு நெசவாளர்களால் உருவாக்கப்பட்ட 100% தூய கைத்தறி பருத்தி குர்தா.',
    189900, 299900, 1200, 1, 0, 480, 31
  ),
  (
    'prd-filter-coffee', 'cat-home', 'VK-HK-3001', 'vk-madras-brass-coffee-maker',
    'Traditional Madras Brass Filter Coffee Brewer', 'பாரம்பரிய மெட்ராஸ் பித்தளை பில்டர் காபி மேக்கர்', 'Kumbakonam Craft',
    'Heavy-gauge food-grade brass decoction brewer for authentic South Indian filter coffee.',
    'தென்னிந்திய பாரம்பரிய பில்டர் காபிக்கான உயர்தர பித்தளை காபி டிகாஷன் மேக்கர்.',
    129900, 199900, 1200, 1, 1, 490, 42
  ),
  (
    'prd-cheekko-oil', 'cat-grocery', 'VK-GR-4001', 'vk-cold-pressed-gingelly-oil-1l',
    'Wood-Pressed Gingelly (Sesame) Oil — 1 Litre', 'மரச்செக்கு நல்லெண்ணெய் — 1 லிட்டர்', 'Agraharam Naturals',
    '100% unrefined chekku sesame oil extracted using traditional vaagai wood press with palm jaggery.',
    'பாரம்பரிய வாகை மரச்செக்கில் கருப்பட்டியுடன் ஆட்டப்பட்ட சுத்தமான நல்லெண்ணெய்.',
    44900, 58000, 500, 0, 1, 485, 56
  ),
  (
    'prd-tamil-thirukkural', 'cat-books', 'VK-BK-5001', 'vk-thirukkural-bilingual-hardcover',
    'Thirukkural Illustrated Bilingual Edition (Tamil & English)', 'திருக்குறள் இருமொழி விளக்கவுரை பதிப்பு', 'Sangam Press',
    'Hardcover collector edition featuring all 1330 couplets in Tamil with English commentary.',
    '1330 குறள்களும் தமிழ் மற்றும் ஆங்கில விளக்கவுரையுடன் கூடிய கடின அட்டைப் பதிப்பு.',
    69900, 95000, 0, 0, 0, 495, 64
  );

INSERT OR IGNORE INTO product_variants (id, product_id, sku, variant_name, attributes_json, price_paise, mrp_paise) VALUES
  ('var-anc-black', 'prd-anc-headphones', 'VK-EL-1001-BLK', 'Obsidian Black', '{"color":"Obsidian Black"}', 499900, 799900),
  ('var-anc-blue', 'prd-anc-headphones', 'VK-EL-1001-BLU', 'Midnight Indigo', '{"color":"Midnight Indigo"}', 519900, 799900),
  ('var-kurta-m', 'prd-kanchipuram-kurta', 'VK-FA-2001-M', 'Size M — Ivory Gold', '{"size":"M","color":"Ivory Gold"}', 189900, 299900),
  ('var-kurta-l', 'prd-kanchipuram-kurta', 'VK-FA-2001-L', 'Size L — Ivory Gold', '{"size":"L","color":"Ivory Gold"}', 189900, 299900);

INSERT OR IGNORE INTO product_attributes (id, product_id, attr_key, attr_value) VALUES
  ('attr-1', 'prd-anc-headphones', 'Battery Life', '50 Hours'),
  ('attr-2', 'prd-anc-headphones', 'Bluetooth', 'v5.4 Multipoint'),
  ('attr-3', 'prd-smartwatch-amoled', 'Display', '1.43" 60Hz AMOLED'),
  ('attr-4', 'prd-filter-coffee', 'Material', 'Food-Grade Solid Brass'),
  ('attr-5', 'prd-cheekko-oil', 'Extraction', 'Vaagai Wood Cold-Pressed');
