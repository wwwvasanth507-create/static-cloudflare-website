import type { VkshopEnv } from '../../gateway/src/env.ts';
import { recordMetric, unwrapD1 } from '../../gateway/src/free-tier-guard.ts';

export const R2_CATALOG_SNAPSHOT_KEY = 'catalog/snapshots/products.json';
const EDGE_CACHE_URL = 'https://cache.vkshop.internal/v1/catalog-snapshot.json';

export interface R2CatalogProduct {
  id: string;
  category_id: string;
  category_slug: string;
  category_name_en: string;
  category_name_ta: string;
  sku: string;
  slug: string;
  title_en: string;
  title_ta: string;
  brand: string;
  seller_id?: string;
  seller_name?: string;
  warranty?: string;
  delivery_days?: number;
  is_digital?: number;
  available_countries_json?: string;
  available_states_json?: string;
  available_districts_json?: string;
  available_pincodes_json?: string;
  views_count?: number;
  clicks_count?: number;
  description_en: string;
  description_ta: string;
  price_paise: number;
  mrp_paise: number;
  gst_bps: number;
  is_featured: number;
  is_trending: number;
  is_active: number;
  rating_avg_bps: number;
  review_count: number;
  created_at: string;
  availableStock: number;
  media: Array<{
    id: string;
    storage_object_id: string;
    bucket_id: string;
    object_key: string;
    media_type: string;
    mime_type: string;
    hls_manifest_key: string | null;
    is_primary: number;
  }>;
  variants: Array<Record<string, unknown>>;
  attributes: Array<{ attr_key: string; attr_value: string }>;
}

export interface R2CatalogSnapshot {
  version: number;
  generatedAt: string;
  source: 'r2_json_snapshot';
  categories: Array<Record<string, unknown>>;
  brands: Array<Record<string, unknown>>;
  banners: Array<Record<string, unknown>>;
  products: R2CatalogProduct[];
}

const ISOLATE_SNAPSHOT_CACHE = new WeakMap<
  D1Database,
  { snapshot: R2CatalogSnapshot; cachedAt: number }
>();

export function invalidateCatalogSnapshotCache(env: VkshopEnv): void {
  ISOLATE_SNAPSHOT_CACHE.delete(unwrapD1(env.DB_CATALOG));
}

export async function syncCatalogToR2Snapshot(env: VkshopEnv): Promise<R2CatalogSnapshot> {
  const [catRes, brandRes, bannerRes, prodRes, mediaRes, varRes, attrRes, stockRes] = await Promise.all([
    env.DB_CATALOG.prepare('SELECT * FROM categories WHERE is_active = 1 ORDER BY sort_order ASC, name_en ASC').all(),
    env.DB_CATALOG.prepare('SELECT * FROM brands ORDER BY name ASC').all(),
    env.DB_CONTROL.prepare('SELECT * FROM banners WHERE is_active = 1 ORDER BY sort_order ASC, created_at DESC').all(),
    env.DB_CATALOG.prepare(
      `SELECT p.*, c.slug AS category_slug, c.name_en AS category_name_en, c.name_ta AS category_name_ta
       FROM products p JOIN categories c ON c.id = p.category_id
       WHERE p.is_active = 1`
    ).all<R2CatalogProduct>(),
    env.DB_CATALOG.prepare(
      'SELECT id, product_id, storage_object_id, bucket_id, object_key, media_type, mime_type, hls_manifest_key, is_primary FROM product_media ORDER BY is_primary DESC, sort_order ASC'
    ).all<R2CatalogProduct['media'][number] & { product_id: string }>(),
    env.DB_CATALOG.prepare('SELECT * FROM product_variants WHERE is_active = 1').all<Record<string, unknown> & { product_id: string }>(),
    env.DB_CATALOG.prepare('SELECT product_id, attr_key, attr_value FROM product_attributes').all<{
      product_id: string;
      attr_key: string;
      attr_value: string;
    }>(),
    env.DB_INVENTORY.prepare(
      'SELECT product_id, COALESCE(SUM(available_qty), 0) AS total_stock FROM inventory GROUP BY product_id'
    ).all<{ product_id: string; total_stock: number }>(),
  ]);

  const mediaMap = new Map<string, R2CatalogProduct['media']>();
  for (const m of mediaRes.results ?? []) {
    const arr = mediaMap.get(m.product_id) ?? [];
    arr.push({
      id: m.id,
      storage_object_id: m.storage_object_id,
      bucket_id: m.bucket_id,
      object_key: m.object_key,
      media_type: m.media_type,
      mime_type: m.mime_type,
      hls_manifest_key: m.hls_manifest_key,
      is_primary: m.is_primary,
    });
    mediaMap.set(m.product_id, arr);
  }

  const varMap = new Map<string, Array<Record<string, unknown>>>();
  for (const v of varRes.results ?? []) {
    const arr = varMap.get(String(v.product_id)) ?? [];
    arr.push(v);
    varMap.set(String(v.product_id), arr);
  }

  const attrMap = new Map<string, Array<{ attr_key: string; attr_value: string }>>();
  for (const a of attrRes.results ?? []) {
    const arr = attrMap.get(a.product_id) ?? [];
    arr.push({ attr_key: a.attr_key, attr_value: a.attr_value });
    attrMap.set(a.product_id, arr);
  }

  const stockMap = new Map<string, number>();
  for (const s of stockRes.results ?? []) {
    stockMap.set(s.product_id, Number(s.total_stock ?? 0));
  }

  const products: R2CatalogProduct[] = (prodRes.results ?? []).map((p) => ({
    ...p,
    media: mediaMap.get(p.id) ?? [],
    variants: varMap.get(p.id) ?? [],
    attributes: attrMap.get(p.id) ?? [],
    availableStock: stockMap.get(p.id) ?? 0,
  }));

  const snapshot: R2CatalogSnapshot = {
    version: 3,
    generatedAt: new Date().toISOString(),
    source: 'r2_json_snapshot',
    categories: catRes.results ?? [],
    brands: brandRes.results ?? [],
    banners: bannerRes.results ?? [],
    products,
  };

  if (env.R2_PRIMARY) {
    await env.R2_PRIMARY.put(R2_CATALOG_SNAPSHOT_KEY, JSON.stringify(snapshot), {
      httpMetadata: { contentType: 'application/json; charset=utf-8' },
    });
    recordMetric(env, 'r2ClassA', 1);
  }

  ISOLATE_SNAPSHOT_CACHE.set(unwrapD1(env.DB_CATALOG), { snapshot, cachedAt: Date.now() });

  const cacheStorage =
    typeof caches !== 'undefined' && 'default' in caches
      ? (caches as unknown as { default: Cache }).default
      : null;
  if (cacheStorage) {
    await cacheStorage.put(
      new Request(EDGE_CACHE_URL),
      new Response(JSON.stringify(snapshot), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120' },
      })
    );
  }

  return snapshot;
}

/**
 * Loads storefront catalog primarily from Edge Cache + R2 JSON Snapshot
 * so product browsing costs ZERO D1 rows read and loads without lagging.
 */
export async function loadCatalogSnapshot(env: VkshopEnv): Promise<{
  snapshot: R2CatalogSnapshot;
  servedFrom: 'memory' | 'edge_cache' | 'r2_json' | 'd1_sync';
}> {
  const rawCatalogDb = unwrapD1(env.DB_CATALOG);
  const mem = ISOLATE_SNAPSHOT_CACHE.get(rawCatalogDb);
  if (mem && Date.now() - mem.cachedAt < 30_000) {
    recordMetric(env, 'r2CatalogHit', 1);
    return { snapshot: mem.snapshot, servedFrom: 'memory' };
  }

  const cacheStorage =
    typeof caches !== 'undefined' && 'default' in caches
      ? (caches as unknown as { default: Cache }).default
      : null;
  if (cacheStorage) {
    const hit = await cacheStorage.match(new Request(EDGE_CACHE_URL));
    if (hit) {
      const snapshot = (await hit.json()) as R2CatalogSnapshot;
      ISOLATE_SNAPSHOT_CACHE.set(rawCatalogDb, { snapshot, cachedAt: Date.now() });
      recordMetric(env, 'r2CatalogHit', 1);
      return { snapshot, servedFrom: 'edge_cache' };
    }
  }

  if (env.R2_PRIMARY) {
    const r2Obj = await env.R2_PRIMARY.get(R2_CATALOG_SNAPSHOT_KEY);
    recordMetric(env, 'r2ClassB', 1);
    if (r2Obj) {
      const snapshot = JSON.parse(await r2Obj.text()) as R2CatalogSnapshot;
      if ((snapshot.version ?? 1) >= 3) {
        ISOLATE_SNAPSHOT_CACHE.set(rawCatalogDb, { snapshot, cachedAt: Date.now() });
        recordMetric(env, 'r2CatalogHit', 1);
        return { snapshot, servedFrom: 'r2_json' };
      }
    }
  }

  const snapshot = await syncCatalogToR2Snapshot(env);
  return { snapshot, servedFrom: 'd1_sync' };
}

export function queryR2SnapshotProducts(
  snapshot: R2CatalogSnapshot,
  params: {
    q?: string;
    category?: string;
    featured?: boolean;
    trending?: boolean;
    minPrice?: number;
    maxPrice?: number;
    sort?: string;
    page?: number;
    limit?: number;
  }
) {
  const q = (params.q ?? '').trim().toLowerCase();
  const cat = params.category ?? '';
  const list = snapshot.products.filter((p) => {
    if (cat && cat !== 'all' && p.category_slug !== cat && p.category_id !== cat) return false;
    if (params.featured && !p.is_featured) return false;
    if (params.trending && !p.is_trending) return false;
    if (params.minPrice && p.price_paise < params.minPrice) return false;
    if (params.maxPrice && p.price_paise > params.maxPrice) return false;
    if (q) {
      const hay = `${p.title_en} ${p.title_ta} ${p.brand} ${p.sku}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  switch (params.sort) {
    case 'price_asc':
      list.sort((a, b) => a.price_paise - b.price_paise);
      break;
    case 'price_desc':
      list.sort((a, b) => b.price_paise - a.price_paise);
      break;
    case 'rating':
      list.sort((a, b) => b.rating_avg_bps - a.rating_avg_bps);
      break;
    case 'newest':
      list.sort((a, b) => b.created_at.localeCompare(a.created_at));
      break;
    default:
      list.sort((a, b) => b.is_featured - a.is_featured || b.is_trending - a.is_trending || b.rating_avg_bps - a.rating_avg_bps);
      break;
  }

  const page = Math.max(1, params.page ?? 1);
  const limit = Math.min(48, Math.max(1, params.limit ?? 24));
  const offset = (page - 1) * limit;
  return {
    items: list.slice(offset, offset + limit),
    total: list.length,
    page,
    limit,
  };
}
