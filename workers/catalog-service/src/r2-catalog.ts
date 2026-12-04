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

export interface R2CatalogStore {
  id: string;
  store_name: string;
  description: string;
  logo_key: string | null;
  banner_key: string | null;
  store_address: string;
  store_contact: string;
  status: string;
  created_at: string;
  productCount: number;
  avgRatingBps: number;
}

export interface R2CatalogSnapshot {
  version: number;
  generatedAt: string;
  source: 'r2_json_snapshot';
  categories: Array<Record<string, unknown>>;
  brands: Array<Record<string, unknown>>;
  banners: Array<Record<string, unknown>>;
  stores: R2CatalogStore[];
  platformFeatures: Record<string, unknown>;
  rewardSettings: Record<string, unknown>;
  paymentMethods: Array<{ provider: string; enabled: boolean; mode: string; config: Record<string, unknown> }>;
  products: R2CatalogProduct[];
}

const ISOLATE_SNAPSHOT_CACHE = new WeakMap<
  D1Database,
  { snapshot: R2CatalogSnapshot; cachedAt: number }
>();

export function invalidateCatalogSnapshotCache(env: VkshopEnv): void {
  ISOLATE_SNAPSHOT_CACHE.delete(unwrapD1(env.DB_CATALOG));
}

export async function invalidateCatalogCaches(env: VkshopEnv): Promise<void> {
  invalidateCatalogSnapshotCache(env);
  try {
    const cacheStorage =
      typeof caches !== 'undefined' && 'default' in caches
        ? (caches as unknown as { default: Cache }).default
        : null;
    if (cacheStorage) {
      await cacheStorage.delete(new Request(EDGE_CACHE_URL));
    }
  } catch {
    // non-fatal
  }
}

export async function scheduleCatalogSync(
  env: VkshopEnv,
  execCtx?: { waitUntil?: (p: Promise<unknown>) => void } | null
): Promise<void> {
  await invalidateCatalogCaches(env);
  if (execCtx && typeof execCtx.waitUntil === 'function') {
    execCtx.waitUntil(syncCatalogToR2Snapshot(env).catch(() => {}));
  } else {
    await syncCatalogToR2Snapshot(env);
  }
}

export async function syncCatalogToR2Snapshot(env: VkshopEnv): Promise<R2CatalogSnapshot> {
  const [catRes, brandRes, bannerRes, storeRes, featRow, rewRow, provRows, prodRes, mediaRes, varRes, attrRes, stockRes] = await Promise.all([
    env.DB_CATALOG.prepare('SELECT * FROM categories WHERE is_active = 1 ORDER BY sort_order ASC, name_en ASC').all(),
    env.DB_CATALOG.prepare('SELECT * FROM brands ORDER BY name ASC').all(),
    env.DB_CONTROL.prepare('SELECT * FROM banners WHERE is_active = 1 ORDER BY sort_order ASC, created_at DESC').all(),
    env.DB_CONTROL.prepare(
      `SELECT id, store_name, description, logo_key, banner_key, store_address, store_contact, status, created_at
       FROM store_profiles WHERE status = 'Approved' AND is_active = 1 ORDER BY created_at DESC`
    ).all<Omit<R2CatalogStore, 'productCount' | 'avgRatingBps'>>(),
    env.DB_CONTROL.prepare(
      "SELECT setting_value_json FROM system_settings WHERE setting_key = 'platform_features'"
    ).first<{ setting_value_json: string }>(),
    env.DB_CONTROL.prepare(
      "SELECT setting_value_json FROM system_settings WHERE setting_key = 'reward_settings'"
    ).first<{ setting_value_json: string }>(),
    env.DB_CONTROL.prepare(
      'SELECT provider, is_enabled, mode, public_config_json FROM payment_provider_configs'
    ).all<{ provider: string; is_enabled: number; mode: string; public_config_json: string }>(),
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

  const storeLogoMap = new Map<string, string | null>();
  for (const s of storeRes.results ?? []) {
    storeLogoMap.set(s.id, (s.logo_key as string | null) ?? null);
  }

  const products: R2CatalogProduct[] = (prodRes.results ?? []).map((p) => ({
    ...p,
    seller_logo_key: storeLogoMap.get(p.seller_id || 'store-vkshop-official') ?? null,
    media: mediaMap.get(p.id) ?? [],
    variants: varMap.get(p.id) ?? [],
    attributes: attrMap.get(p.id) ?? [],
    availableStock: stockMap.get(p.id) ?? 0,
  }));

  const storeStats = new Map<string, { count: number; ratingSum: number; ratedCount: number }>();
  for (const p of products) {
    const sid = p.seller_id || 'store-vkshop-official';
    const cur = storeStats.get(sid) ?? { count: 0, ratingSum: 0, ratedCount: 0 };
    cur.count += 1;
    if ((p.rating_avg_bps ?? 0) > 0) {
      cur.ratingSum += Number(p.rating_avg_bps);
      cur.ratedCount += 1;
    }
    storeStats.set(sid, cur);
  }

  const stores: R2CatalogStore[] = (storeRes.results ?? []).map((s) => {
    const st = storeStats.get(s.id);
    return {
      ...s,
      productCount: st?.count ?? 0,
      avgRatingBps: st && st.ratedCount > 0 ? Math.round(st.ratingSum / st.ratedCount) : 450,
    };
  });

  const platformFeatures = featRow?.setting_value_json
    ? (JSON.parse(featRow.setting_value_json) as Record<string, unknown>)
    : { enableReturns: true, enableUpi: true, enableCod: true, enableOutForDelivery: true, enableDelivered: true };

  const rewardSettings = rewRow?.setting_value_json
    ? (JSON.parse(rewRow.setting_value_json) as Record<string, unknown>)
    : { enableRewards: true, pointsPer100Inr: 1, pointValuePaise: 100, maxRedeemPercent: 100, minOrderForRewardsPaise: 0 };

  const paymentMethods = (provRows.results ?? []).map((r) => ({
    provider: r.provider,
    enabled: Boolean(r.is_enabled),
    mode: r.mode,
    config: (() => {
      try {
        return JSON.parse(r.public_config_json) as Record<string, unknown>;
      } catch {
        return {};
      }
    })(),
  }));

  const snapshot: R2CatalogSnapshot = {
    version: 6,
    generatedAt: new Date().toISOString(),
    source: 'r2_json_snapshot',
    categories: catRes.results ?? [],
    brands: brandRes.results ?? [],
    banners: bannerRes.results ?? [],
    stores,
    platformFeatures,
    rewardSettings,
    paymentMethods,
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
  if (mem && Date.now() - mem.cachedAt < 60_000) {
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
      if ((snapshot.version ?? 1) >= 6) {
        ISOLATE_SNAPSHOT_CACHE.set(rawCatalogDb, { snapshot, cachedAt: Date.now() });
        recordMetric(env, 'r2CatalogHit', 1);
        return { snapshot, servedFrom: 'edge_cache' };
      }
    }
  }

  if (env.R2_PRIMARY) {
    const r2Obj = await env.R2_PRIMARY.get(R2_CATALOG_SNAPSHOT_KEY);
    recordMetric(env, 'r2ClassB', 1);
    if (r2Obj) {
      const snapshot = JSON.parse(await r2Obj.text()) as R2CatalogSnapshot;
      if ((snapshot.version ?? 1) >= 6) {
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
    sellerId?: string;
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
  const sid = (params.sellerId ?? '').trim();
  const list = snapshot.products.filter((p) => {
    if (sid && (p.seller_id || 'store-vkshop-official') !== sid) return false;
    if (cat && cat !== 'all' && p.category_slug !== cat && p.category_id !== cat) return false;
    if (params.featured && !p.is_featured) return false;
    if (params.trending && !p.is_trending) return false;
    if (params.minPrice && p.price_paise < params.minPrice) return false;
    if (params.maxPrice && p.price_paise > params.maxPrice) return false;
    if (q) {
      const hay = `${p.title_en} ${p.title_ta} ${p.brand} ${p.sku} ${p.seller_name ?? ''}`.toLowerCase();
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
  const limit = Math.min(96, Math.max(1, params.limit ?? 24));
  const offset = (page - 1) * limit;
  return {
    items: list.slice(offset, offset + limit),
    total: list.length,
    page,
    limit,
  };
}
