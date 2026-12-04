-- VKSHOP CATALOG DATABASE: Migration 0004 (World-Wide Categories With Pictures)
PRAGMA foreign_keys = ON;

ALTER TABLE categories ADD COLUMN image_url TEXT;

INSERT INTO categories (id, slug, name_en, name_ta, description, sort_order, icon, image_url, is_active) VALUES
  ('cat-electronics', 'electronics', 'Electronics & Gadgets', 'மின்னணு சாதனங்கள்', 'Audio, cameras, wearables & smart accessories', 1, 'fa-microchip', '/categories/electronics.svg', 1),
  ('cat-smartphones', 'smartphones-tablets', 'Mobiles & Tablets', 'மொபைல் & டேப்லெட்', 'Smartphones, iPads, chargers & protective cases', 2, 'fa-mobile-screen', '/categories/smartphones-tablets.svg', 1),
  ('cat-computers', 'computers-laptops', 'Laptops & Computers', 'கணினி & லேப்டாப்', 'Laptops, monitors, keyboards, SSDs & networking', 3, 'fa-laptop', '/categories/computers-laptops.svg', 1),
  ('cat-fashion', 'fashion', 'Fashion & Apparel', 'ஆடை & அலங்காரம்', 'Trending clothing, festive collections & styles', 4, 'fa-shirt', '/categories/fashion.svg', 1),
  ('cat-mens-wear', 'mens-fashion', 'Men''s Fashion', 'ஆண்கள் ஆடைகள்', 'Shirts, kurtas, denim, formals & ethnic wear', 5, 'fa-user-tie', '/categories/mens-fashion.svg', 1),
  ('cat-womens-wear', 'womens-fashion', 'Women''s Fashion', 'பெண்கள் ஆடைகள்', 'Sarees, kurtis, western wear & designer outfits', 6, 'fa-person-dress', '/categories/womens-fashion.svg', 1),
  ('cat-footwear', 'footwear-bags', 'Footwear & Bags', 'காலணிகள் & பைகள்', 'Sneakers, sandals, formal shoes & handbags', 7, 'fa-shoe-prints', '/categories/footwear-bags.svg', 1),
  ('cat-jewelry', 'watches-jewelry', 'Watches & Jewelry', 'கடிகாரம் & நகைகள்', 'Analog, smart watches, gold-plated & fashion jewelry', 8, 'fa-gem', '/categories/watches-jewelry.svg', 1),
  ('cat-beauty', 'beauty-personal-care', 'Beauty & Personal Care', 'அழகு & பராமரிப்பு', 'Skincare, haircare, fragrances & grooming kits', 9, 'fa-sparkles', '/categories/beauty-personal-care.svg', 1),
  ('cat-health', 'health-wellness', 'Health & Wellness', 'ஆரோக்கியம் & நலன்', 'Vitamins, Ayurveda, BP monitors & healthcare', 10, 'fa-heart-pulse', '/categories/health-wellness.svg', 1),
  ('cat-home', 'home-kitchen', 'Home & Kitchen', 'வீடு & சமையலறை', 'Cookware, dining, brass vessels & storage', 11, 'fa-kitchen-set', '/categories/home-kitchen.svg', 1),
  ('cat-furniture', 'furniture-decor', 'Furniture & Decor', 'தளவாடங்கள் & அலங்காரம்', 'Sofas, desks, lighting, rugs & wall art', 12, 'fa-couch', '/categories/furniture-decor.svg', 1),
  ('cat-appliances', 'home-appliances', 'TV & Appliances', 'வீட்டு உபயோக சாதனங்கள்', 'Smart TVs, refrigerators, AC, mixer & washers', 13, 'fa-tv', '/categories/home-appliances.svg', 1),
  ('cat-grocery', 'grocery-essentials', 'Groceries & Staples', 'மளிகை & அத்தியாவசியம்', 'Cold-pressed oils, grains, spices & pantry staples', 14, 'fa-basket-shopping', '/categories/grocery-essentials.svg', 1),
  ('cat-gourmet', 'organic-gourmet', 'Organic & Gourmet', 'இயற்கை உணவு & பானங்கள்', 'Filter coffee, honey, dry fruits, tea & snacks', 15, 'fa-mug-hot', '/categories/organic-gourmet.svg', 1),
  ('cat-baby', 'baby-maternity', 'Baby & Kids Care', 'குழந்தை பராமரிப்பு', 'Diapers, strollers, baby apparel & nutrition', 16, 'fa-baby', '/categories/baby-maternity.svg', 1),
  ('cat-toys', 'toys-hobbies', 'Toys, Games & Kids', 'பொம்மைகள் & விளையாட்டு', 'STEM kits, puzzles, action figures & board games', 17, 'fa-puzzle-piece', '/categories/toys-hobbies.svg', 1),
  ('cat-sports', 'sports-fitness', 'Sports & Fitness', 'விளையாட்டு & உடற்பயிற்சி', 'Cricket, badminton, yoga mats & gym equipment', 18, 'fa-dumbbell', '/categories/sports-fitness.svg', 1),
  ('cat-books', 'books-media', 'Books & Stationery', 'புத்தகங்கள் & கல்வி', 'Literature, Tamil classics, study guides & pens', 19, 'fa-book-open', '/categories/books-media.svg', 1),
  ('cat-handloom', 'handlooms-heritage', 'Handlooms & Heritage', 'கைத்தறி & பாரம்பரியம்', 'Kanchipuram weaves, Tanjore craft & eco textiles', 20, 'fa-palette', '/categories/handlooms-heritage.svg', 1),
  ('cat-arts', 'arts-crafts', 'Arts & Crafts', 'கலை & கைவினை', 'Canvas, paints, DIY beads & sewing supplies', 21, 'fa-paintbrush', '/categories/arts-crafts.svg', 1),
  ('cat-music', 'musical-instruments', 'Musical Instruments', 'இசைக்கருவிகள்', 'Guitars, keyboards, studio mics & classicals', 22, 'fa-guitar', '/categories/musical-instruments.svg', 1),
  ('cat-gaming', 'gaming-consoles', 'Gaming & Consoles', 'கேமிங் & கன்சோல்', 'Controllers, headsets, consoles & gaming chairs', 23, 'fa-gamepad', '/categories/gaming-consoles.svg', 1),
  ('cat-automotive', 'automotive-bikes', 'Automotive & Bikes', 'வாகன உதிரிபாகங்கள்', 'Helmets, car care, dashcams & bike accessories', 24, 'fa-car', '/categories/automotive-bikes.svg', 1),
  ('cat-tools', 'tools-hardware', 'Tools & Hardware', 'கருவிகள் & ஹார்டுவேர்', 'Power drills, toolkits, locks & electricals', 25, 'fa-screwdriver-wrench', '/categories/tools-hardware.svg', 1),
  ('cat-industrial', 'industrial-office', 'Office & Industrial', 'தொழில் & அலுவலகம்', 'Printers, ergonomic chairs, safety & packaging', 26, 'fa-briefcase', '/categories/industrial-office.svg', 1),
  ('cat-pets', 'pet-supplies', 'Pet Supplies', 'செல்லப்பிராணி பொருட்கள்', 'Dog & cat food, collars, beds & grooming toys', 27, 'fa-paw', '/categories/pet-supplies.svg', 1),
  ('cat-garden', 'garden-outdoor', 'Garden & Outdoor', 'தோட்டம் & வெளிப்புறம்', 'Seeds, planters, solar lights & camping gear', 28, 'fa-seedling', '/categories/garden-outdoor.svg', 1),
  ('cat-travel', 'travel-luggage', 'Travel & Luggage', 'பயணம் & லக்கேஜ்', 'Trolleys, backpacks, travel pillows & organizers', 29, 'fa-suitcase-rolling', '/categories/travel-luggage.svg', 1),
  ('cat-digital', 'gifts-digital', 'Gifts & Digital Cards', 'பரிசுகள் & டிஜிட்டல்', 'Festival hampers, gift boxes & digital vouchers', 30, 'fa-gift', '/categories/gifts-digital.svg', 1)
ON CONFLICT(id) DO UPDATE SET
  slug = excluded.slug,
  name_en = excluded.name_en,
  name_ta = excluded.name_ta,
  description = excluded.description,
  sort_order = excluded.sort_order,
  icon = excluded.icon,
  image_url = excluded.image_url,
  is_active = 1;
