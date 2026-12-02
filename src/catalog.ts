import { buildProductArtworkSvg } from './seed-art.ts';
import type { BucketPoolManager } from './storage/r2-manager.ts';
import type {
  Product,
  ProductCategory,
  ProductMediaAsset,
  ProductReview,
  PublicUser,
} from './types.ts';

const CATALOG_INDEX_KEY = '_system/catalog.json';

export const ALLOWED_CATEGORIES: ProductCategory[] = [
  'Electronics',
  'Fashion',
  'Home & Kitchen',
  'Books & Media',
  'Beauty & Care',
  'Sports & Fitness',
  'Gaming',
  'Grocery & Essentials',
];

const ALLOWED_IMAGE_MIME = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/svg+xml',
]);

function slugify(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'product'
  );
}

function sanitizeExt(filename: string, mimeType: string): string {
  const map: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/svg+xml': 'svg',
  };
  if (map[mimeType]) return map[mimeType];
  const ext = filename.split('.').pop()?.toLowerCase().replace(/[^a-z0-9]/g, '');
  return ext || 'bin';
}

export async function loadCatalog(pool: BucketPoolManager): Promise<Product[]> {
  return pool.readJson<Product[]>(CATALOG_INDEX_KEY, []);
}

export async function saveCatalog(pool: BucketPoolManager, products: Product[]): Promise<void> {
  await pool.writeJson(CATALOG_INDEX_KEY, products);
}

export async function seedInitialCatalogIfEmpty(pool: BucketPoolManager): Promise<Product[]> {
  const existing = await loadCatalog(pool);
  if (existing.length > 0) return existing;
  if (!pool.primaryAdapter.isAvailable()) return [];

  const seeds: Array<{
    title: string;
    brand: string;
    category: ProductCategory;
    price: number;
    mrp: number;
    stock: number;
    description: string;
    highlights: string[];
    accentA: string;
    accentB: string;
    glyph: string;
    featured: boolean;
    ratingAvg: number;
  }> = [
    {
      title: 'AeroPulse Pro ANC Wireless Headphones',
      brand: 'SonicEdge',
      category: 'Electronics',
      price: 129.99,
      mrp: 199.99,
      stock: 42,
      description: 'Hybrid active noise cancellation, 45-hour battery life, multipoint Bluetooth 5.4, and USB-C fast charging.',
      highlights: ['45h Battery Life', 'Hybrid ANC (-42dB)', 'Spatial Audio Ready', 'USB-C Fast Charge'],
      accentA: '#0f172a',
      accentB: '#2563eb',
      glyph: '🎧',
      featured: true,
      ratingAvg: 4.7,
    },
    {
      title: 'UltraView 27" 4K IPS Creator Monitor',
      brand: 'LumenTech',
      category: 'Electronics',
      price: 349.0,
      mrp: 449.0,
      stock: 18,
      description: '99% sRGB factory-calibrated 4K display with single-cable 90W USB-C power delivery and ergonomic pivot stand.',
      highlights: ['3840x2160 4K IPS', '90W USB-C PD', 'HDR400 Certified', '3-Year Warranty'],
      accentA: '#1e1b4b',
      accentB: '#7c3aed',
      glyph: '🖥️',
      featured: true,
      ratingAvg: 4.8,
    },
    {
      title: 'CloudStride Knit Running Sneakers',
      brand: 'VeloFit',
      category: 'Fashion',
      price: 68.5,
      mrp: 110.0,
      stock: 64,
      description: 'Breathable engineered mesh upper with dual-density nitrogen foam midsole for daily road miles.',
      highlights: ['Breathable Knit', 'High-Rebound Foam', 'Anti-Slip Outsole', 'Machine Washable'],
      accentA: '#064e3b',
      accentB: '#10b981',
      glyph: '👟',
      featured: true,
      ratingAvg: 4.5,
    },
    {
      title: 'BaristaCraft Espresso & Milk Frother Station',
      brand: 'KitchenAura',
      category: 'Home & Kitchen',
      price: 189.0,
      mrp: 269.0,
      stock: 25,
      description: '15-bar Italian pump extraction with PID temperature stability and micro-foam steam wand.',
      highlights: ['15-Bar Extraction', 'PID Temp Control', 'Stainless Steel Boiler', '1.8L Removable Tank'],
      accentA: '#451a03',
      accentB: '#d97706',
      glyph: '☕',
      featured: true,
      ratingAvg: 4.6,
    },
    {
      title: 'Mechanical Tactile 75% RGB Gaming Keyboard',
      brand: 'KeyForge',
      category: 'Gaming',
      price: 89.99,
      mrp: 129.99,
      stock: 37,
      description: 'Hot-swappable gasket-mounted mechanical keyboard with PBT double-shot keycaps and tri-mode wireless.',
      highlights: ['Hot-Swappable Switches', 'Gasket Mount', 'PBT Keycaps', '2.4GHz + BT + Wired'],
      accentA: '#3b0764',
      accentB: '#db2777',
      glyph: '⌨️',
      featured: false,
      ratingAvg: 4.8,
    },
    {
      title: 'Distributed Systems Architecture (2nd Ed.)',
      brand: 'EdgePress',
      category: 'Books & Media',
      price: 38.0,
      mrp: 54.0,
      stock: 90,
      description: 'Comprehensive illustrated guide to consensus protocols, edge compute, object storage, and resilient APIs.',
      highlights: ['620 Pages Hardcover', 'Real Cloud Case Studies', 'Updated for Edge Workers', 'Code Companion Included'],
      accentA: '#134e4a',
      accentB: '#0284c7',
      glyph: '📘',
      featured: false,
      ratingAvg: 4.9,
    },
  ];

  const created: Product[] = [];
  for (const seed of seeds) {
    const id = `prd_${crypto.randomUUID().slice(0, 10)}`;
    const svg = buildProductArtworkSvg({
      title: seed.brand,
      subtitle: seed.category,
      accentA: seed.accentA,
      accentB: seed.accentB,
      glyph: seed.glyph,
    });
    const svgBytes = new TextEncoder().encode(svg);
    const metaStub = { id, title: seed.title };
    const estimatedBytes = svgBytes.byteLength + JSON.stringify(metaStub).length + 512;

    const bucket = await pool.selectBucketForUpload(estimatedBytes);
    const imgKey = `products/${id}/0-cover.svg`;
    const metaKey = `products/${id}/product.json`;
    const imgSize = await bucket.put(imgKey, svgBytes, 'image/svg+xml');

    const now = new Date().toISOString();
    const product: Product = {
      id,
      slug: slugify(seed.title),
      title: seed.title,
      brand: seed.brand,
      category: seed.category,
      description: seed.description,
      highlights: seed.highlights,
      price: seed.price,
      mrp: seed.mrp,
      stock: seed.stock,
      bucketId: bucket.id,
      metadataKey: metaKey,
      metadataBytes: 0,
      images: [
        {
          key: imgKey,
          bucketId: bucket.id,
          url: `/api/media/${bucket.id}/${imgKey}`,
          mimeType: 'image/svg+xml',
          sizeBytes: imgSize,
          originalName: 'cover.svg',
        },
      ],
      sellerId: 'usr_seed_store',
      sellerName: 'EdgeKart Official',
      ratingAvg: seed.ratingAvg,
      reviewCount: 1,
      reviews: [
        {
          id: `rev_${crypto.randomUUID().slice(0, 8)}`,
          userId: 'usr_verified_buyer',
          userName: 'Verified Buyer',
          rating: Math.round(seed.ratingAvg),
          title: 'Great build quality and fast edge delivery',
          comment: 'Product arrived well packaged and matches the specifications accurately.',
          createdAt: now,
        },
      ],
      featured: seed.featured,
      createdAt: now,
      updatedAt: now,
    };

    const metaSize = await bucket.put(metaKey, JSON.stringify(product, null, 2), 'application/json');
    product.metadataBytes = metaSize;
    await pool.adjustUsage(bucket.id, imgSize + metaSize, 2, 1);
    created.push(product);
  }

  await saveCatalog(pool, created);
  return created;
}

export interface ProductQueryFilters {
  q?: string;
  category?: string;
  minPrice?: number;
  maxPrice?: number;
  minRating?: number;
  inStockOnly?: boolean;
  sort?: string;
  sellerId?: string;
}

export function filterAndSortProducts(products: Product[], filters: ProductQueryFilters): Product[] {
  const q = (filters.q ?? '').trim().toLowerCase();
  const filtered = products.filter((p) => {
    if (filters.category && filters.category !== 'All' && p.category !== filters.category) return false;
    if (filters.sellerId && p.sellerId !== filters.sellerId) return false;
    if (filters.inStockOnly && p.stock <= 0) return false;
    if (typeof filters.minPrice === 'number' && p.price < filters.minPrice) return false;
    if (typeof filters.maxPrice === 'number' && p.price > filters.maxPrice) return false;
    if (typeof filters.minRating === 'number' && p.ratingAvg < filters.minRating) return false;
    if (q) {
      const hay = `${p.title} ${p.brand} ${p.category} ${p.description} ${p.highlights.join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  switch (filters.sort) {
    case 'price-asc':
      filtered.sort((a, b) => a.price - b.price);
      break;
    case 'price-desc':
      filtered.sort((a, b) => b.price - a.price);
      break;
    case 'rating':
      filtered.sort((a, b) => b.ratingAvg - a.ratingAvg || b.reviewCount - a.reviewCount);
      break;
    case 'newest':
      filtered.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      break;
    default:
      filtered.sort((a, b) => Number(b.featured) - Number(a.featured) || b.ratingAvg - a.ratingAvg);
      break;
  }

  return filtered;
}

export interface UploadProductInput {
  title: string;
  brand: string;
  category: ProductCategory;
  description: string;
  highlights: string[];
  price: number;
  mrp: number;
  stock: number;
  preferredBucketId?: string;
  files: Array<{
    name: string;
    type: string;
    bytes: Uint8Array;
  }>;
}

export async function createProductInR2(params: {
  pool: BucketPoolManager;
  seller: PublicUser;
  input: UploadProductInput;
}): Promise<Product> {
  const { input, seller, pool } = params;

  if (!input.title.trim() || input.title.trim().length < 3) {
    throw new Error('Product title must be at least 3 characters.');
  }
  if (!input.brand.trim()) {
    throw new Error('Brand name is required.');
  }
  if (!ALLOWED_CATEGORIES.includes(input.category)) {
    throw new Error(`Invalid category. Allowed: ${ALLOWED_CATEGORIES.join(', ')}`);
  }
  if (!Number.isFinite(input.price) || input.price <= 0) {
    throw new Error('Selling price must be greater than 0.');
  }
  const mrp = Number.isFinite(input.mrp) && input.mrp >= input.price ? input.mrp : input.price;
  const stock = Number.isFinite(input.stock) && input.stock >= 0 ? Math.floor(input.stock) : 1;

  if (!input.files || input.files.length === 0) {
    throw new Error('Please upload at least 1 product image (JPEG, PNG, WebP, GIF, or SVG).');
  }
  if (input.files.length > 6) {
    throw new Error('Maximum 6 images per product upload.');
  }

  let imagesTotalBytes = 0;
  for (const file of input.files) {
    if (!ALLOWED_IMAGE_MIME.has(file.type)) {
      throw new Error(`Unsupported file type "${file.type}". Allowed: JPEG, PNG, WebP, GIF, SVG.`);
    }
    if (file.bytes.byteLength === 0 || file.bytes.byteLength > 10 * 1024 * 1024) {
      throw new Error(`Image "${file.name}" must be between 1 byte and 10 MB.`);
    }
    imagesTotalBytes += file.bytes.byteLength;
  }

  const productId = `prd_${crypto.randomUUID().slice(0, 10)}`;
  const metaEstimate = 2048;
  const targetBucket = await pool.selectBucketForUpload(
    imagesTotalBytes + metaEstimate,
    input.preferredBucketId
  );

  const uploadedAssets: ProductMediaAsset[] = [];
  for (let i = 0; i < input.files.length; i += 1) {
    const file = input.files[i];
    const ext = sanitizeExt(file.name, file.type);
    const key = `products/${productId}/${i}-${slugify(file.name.replace(/\.[^.]+$/, ''))}.${ext}`;
    const storedBytes = await targetBucket.put(key, file.bytes, file.type);
    uploadedAssets.push({
      key,
      bucketId: targetBucket.id,
      url: `/api/media/${targetBucket.id}/${key}`,
      mimeType: file.type,
      sizeBytes: storedBytes,
      originalName: file.name,
    });
  }

  const now = new Date().toISOString();
  const metadataKey = `products/${productId}/product.json`;
  const product: Product = {
    id: productId,
    slug: slugify(input.title),
    title: input.title.trim(),
    brand: input.brand.trim(),
    category: input.category,
    description: input.description.trim() || `${input.title.trim()} by ${input.brand.trim()}`,
    highlights: input.highlights.filter(Boolean).slice(0, 8),
    price: Number(input.price.toFixed(2)),
    mrp: Number(mrp.toFixed(2)),
    stock,
    bucketId: targetBucket.id,
    metadataKey,
    metadataBytes: 0,
    images: uploadedAssets,
    sellerId: seller.id,
    sellerName: seller.name,
    ratingAvg: 0,
    reviewCount: 0,
    reviews: [],
    featured: false,
    createdAt: now,
    updatedAt: now,
  };

  const metadataBytes = await targetBucket.put(
    metadataKey,
    JSON.stringify(product, null, 2),
    'application/json'
  );
  product.metadataBytes = metadataBytes;

  const actualImageBytes = uploadedAssets.reduce((sum, a) => sum + a.sizeBytes, 0);
  await pool.adjustUsage(
    targetBucket.id,
    actualImageBytes + metadataBytes,
    uploadedAssets.length + 1,
    1
  );

  const catalog = await loadCatalog(pool);
  catalog.unshift(product);
  await saveCatalog(pool, catalog);

  return product;
}

export async function deleteProductFromR2(params: {
  pool: BucketPoolManager;
  productId: string;
  actor: { sub: string; role: string };
}): Promise<boolean> {
  const catalog = await loadCatalog(params.pool);
  const idx = catalog.findIndex((p) => p.id === params.productId);
  if (idx === -1) return false;

  const product = catalog[idx];
  if (params.actor.role !== 'super_admin' && product.sellerId !== params.actor.sub) {
    throw new Error('Forbidden: only the seller or Super Admin can delete this product.');
  }

  const adapter = params.pool.getAdapter(product.bucketId);
  if (adapter && adapter.isAvailable()) {
    for (const img of product.images) {
      await adapter.delete(img.key);
    }
    await adapter.delete(product.metadataKey);
  }

  const reclaimedBytes =
    product.images.reduce((sum, i) => sum + i.sizeBytes, 0) + (product.metadataBytes || 0);
  await params.pool.adjustUsage(
    product.bucketId,
    -reclaimedBytes,
    -(product.images.length + 1),
    -1
  );

  catalog.splice(idx, 1);
  await saveCatalog(params.pool, catalog);
  return true;
}

export async function addProductReview(params: {
  pool: BucketPoolManager;
  productId: string;
  user: { sub: string; name: string };
  rating: number;
  title: string;
  comment: string;
}): Promise<Product> {
  const catalog = await loadCatalog(params.pool);
  const product = catalog.find((p) => p.id === params.productId);
  if (!product) throw new Error('Product not found.');

  const rating = Math.min(5, Math.max(1, Math.round(params.rating)));
  const review: ProductReview = {
    id: `rev_${crypto.randomUUID().slice(0, 8)}`,
    userId: params.user.sub,
    userName: params.user.name,
    rating,
    title: params.title.trim() || `${rating} Star Review`,
    comment: params.comment.trim(),
    createdAt: new Date().toISOString(),
  };

  product.reviews.unshift(review);
  product.reviewCount = product.reviews.length;
  product.ratingAvg = Number(
    (product.reviews.reduce((sum, r) => sum + r.rating, 0) / product.reviewCount).toFixed(2)
  );
  product.updatedAt = new Date().toISOString();

  const adapter = params.pool.getAdapter(product.bucketId);
  if (adapter && adapter.isAvailable()) {
    await adapter.put(product.metadataKey, JSON.stringify(product, null, 2), 'application/json');
  }
  await saveCatalog(params.pool, catalog);
  return product;
}
