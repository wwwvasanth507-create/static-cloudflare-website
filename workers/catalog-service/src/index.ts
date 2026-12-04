import { hasPermission } from '@vkshop/auth';
import { AppError, formatINR, isProductAvailableInAddress, okEnvelope } from '@vkshop/shared';
import { categoryCreateSchema, productCreateSchema, reviewCreateSchema } from '@vkshop/validation';
import { Hono } from 'hono';
import type { GatewayVariables, VkshopEnv } from '../../gateway/src/env.ts';
import { broadcastDeletesToPeers, type DeleteTombstone } from '../../infra-service/src/cluster-mesh.ts';
import { publishRealtimeEvent } from '../../notification-service/src/index.ts';
import { createStorageRouter } from '../../storage-service/src/index.ts';
import {
  invalidateCatalogSnapshotCache,
  loadCatalogSnapshot,
  queryR2SnapshotProducts,
  syncCatalogToR2Snapshot,
} from './r2-catalog.ts';

async function permanentlyDeleteProducts(
  env: VkshopEnv,
  actor: { sub: string; role: string },
  rawIds: string[]
) {
  const productIds = Array.from(new Set(rawIds.map((x) => String(x || '').trim()).filter(Boolean)));
  if (productIds.length === 0) {
    return { deletedCount: 0, deletedIds: [] as string[], freedBytes: 0 };
  }

  const placeholders = productIds.map(() => '?').join(',');
  const [mediaRes, prodRes] = await Promise.all([
    env.DB_CATALOG.prepare(
      `SELECT storage_object_id, object_key FROM product_media WHERE product_id IN (${placeholders})`
    )
      .bind(...productIds)
      .all<{ storage_object_id: string | null; object_key: string | null }>(),
    env.DB_CATALOG.prepare(`SELECT id, sku, title_en FROM products WHERE id IN (${placeholders})`)
      .bind(...productIds)
      .all<{ id: string; sku: string; title_en: string }>(),
  ]);

  const existingIds = (prodRes.results ?? []).map((p) => p.id);
  const r2ObjectIds = new Set<string>();
  const r2ObjectKeys = new Set<string>();
  for (const m of mediaRes.results ?? []) {
    if (m.storage_object_id) r2ObjectIds.add(m.storage_object_id);
    if (m.object_key) r2ObjectKeys.add(m.object_key);
  }

  const storageRouter = createStorageRouter(env);
  const r2Cleanup = await storageRouter.deleteStoredObjects({
    objectIds: Array.from(r2ObjectIds),
    objectKeys: Array.from(r2ObjectKeys),
  });

  const invStmts = productIds.map((pid) => env.DB_INVENTORY.prepare('DELETE FROM inventory WHERE product_id = ?').bind(pid));
  const ordStmts = productIds.map((pid) => env.DB_ORDERS.prepare('DELETE FROM cart_items WHERE product_id = ?').bind(pid));
  const custStmts = productIds.flatMap((pid) => [
    env.DB_CUSTOMERS.prepare('DELETE FROM customer_wishlists WHERE product_id = ?').bind(pid),
    env.DB_CUSTOMERS.prepare('DELETE FROM recently_viewed WHERE product_id = ?').bind(pid),
  ]);
  const catStmts = productIds.flatMap((pid) => [
    env.DB_CATALOG.prepare('DELETE FROM product_media WHERE product_id = ?').bind(pid),
    env.DB_CATALOG.prepare('DELETE FROM product_variants WHERE product_id = ?').bind(pid),
    env.DB_CATALOG.prepare('DELETE FROM product_attributes WHERE product_id = ?').bind(pid),
    env.DB_CATALOG.prepare('DELETE FROM product_questions WHERE product_id = ?').bind(pid),
    env.DB_CATALOG.prepare('DELETE FROM product_reviews WHERE product_id = ?').bind(pid),
    env.DB_CATALOG.prepare('DELETE FROM products WHERE id = ?').bind(pid),
  ]);

  await Promise.all([
    invStmts.length > 0 ? env.DB_INVENTORY.batch(invStmts) : Promise.resolve(),
    ordStmts.length > 0 ? env.DB_ORDERS.batch(ordStmts) : Promise.resolve(),
    custStmts.length > 0 ? env.DB_CUSTOMERS.batch(custStmts) : Promise.resolve(),
    catStmts.length > 0 ? env.DB_CATALOG.batch(catStmts) : Promise.resolve(),
    env.DB_CONTROL.prepare(
      `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json)
       VALUES (?, ?, ?, 'PRODUCTS_PERMANENTLY_DELETED', 'product', ?, ?)`
    )
      .bind(
        `aud_${crypto.randomUUID()}`,
        actor.sub,
        actor.role,
        existingIds[0] || productIds[0],
        JSON.stringify({ deletedIds: existingIds, count: existingIds.length, freedBytes: r2Cleanup.freedBytes })
      )
      .run(),
  ]);

  const tombstones: DeleteTombstone[] = [
    ...productIds.map((pid) => ({ domain: 'catalog' as const, table: 'products', column: 'id', value: pid })),
    ...productIds.map((pid) => ({ domain: 'catalog' as const, table: 'product_media', column: 'product_id', value: pid })),
    ...productIds.map((pid) => ({ domain: 'catalog' as const, table: 'product_variants', column: 'product_id', value: pid })),
    ...productIds.map((pid) => ({ domain: 'inventory' as const, table: 'inventory', column: 'product_id', value: pid })),
    ...productIds.map((pid) => ({ domain: 'orders' as const, table: 'cart_items', column: 'product_id', value: pid })),
  ];

  invalidateCatalogSnapshotCache(env);
  await Promise.all([
    syncCatalogToR2Snapshot(env),
    broadcastDeletesToPeers(env, tombstones, Array.from(r2ObjectKeys)).catch(() => {}),
    publishRealtimeEvent(env, 'public', 'CATALOG_UPDATED', { deletedProductIds: existingIds }),
  ]);

  return {
    deletedCount: existingIds.length,
    deletedIds: existingIds,
    freedBytes: r2Cleanup.freedBytes,
  };
}

export function createCatalogRoutes() {
  const app = new Hono<{ Bindings: VkshopEnv; Variables: GatewayVariables }>();

  // Combined Storefront Bootstrap from Edge Cache / R2 JSON (1 fast HTTP call, 0 D1 reads steady state!)
  app.get('/storefront/bootstrap', async (c) => {
    const { snapshot, servedFrom } = await loadCatalogSnapshot(c.env);
    c.header('Cache-Control', 'public, max-age=45, s-maxage=120, stale-while-revalidate=300');
    return c.json(
      okEnvelope(
        {
          categories: snapshot.categories,
          brands: snapshot.brands ?? [],
          banners: snapshot.banners ?? [],
          stores: snapshot.stores ?? [],
          products: snapshot.products ?? [],
          platformFeatures: snapshot.platformFeatures ?? { enableReturns: true },
          rewardSettings: snapshot.rewardSettings ?? { enableRewards: true, pointsPer100Inr: 1, pointValuePaise: 100, maxRedeemPercent: 100 },
          paymentMethods: snapshot.paymentMethods ?? [],
          servedFrom,
          snapshotGeneratedAt: snapshot.generatedAt,
        },
        c.get('requestId')
      )
    );
  });

  app.get('/site-features', async (c) => {
    const [featRow, rewRow] = await Promise.all([
      c.env.DB_CONTROL.prepare("SELECT setting_value_json FROM system_settings WHERE setting_key = 'platform_features'").first<{ setting_value_json: string }>(),
      c.env.DB_CONTROL.prepare("SELECT setting_value_json FROM system_settings WHERE setting_key = 'reward_settings'").first<{ setting_value_json: string }>(),
    ]);
    const platformFeatures = featRow?.setting_value_json
      ? (JSON.parse(featRow.setting_value_json) as Record<string, unknown>)
      : { enableReturns: true };
    const rewardSettings = rewRow?.setting_value_json
      ? (JSON.parse(rewRow.setting_value_json) as Record<string, unknown>)
      : { enableRewards: true, pointsPer100Inr: 1, pointValuePaise: 100, maxRedeemPercent: 100 };
    c.header('Cache-Control', 'no-store');
    return c.json(okEnvelope({ platformFeatures, rewardSettings }, c.get('requestId')));
  });

  // Categories, Brands & Banners served from Edge Cache / R2 JSON Snapshot (0 D1 reads on steady state)
  app.get('/categories', async (c) => {
    const { snapshot, servedFrom } = await loadCatalogSnapshot(c.env);
    c.header('Cache-Control', 'public, max-age=60, s-maxage=120, stale-while-revalidate=300');
    return c.json(
      okEnvelope(
        {
          categories: snapshot.categories,
          brands: snapshot.brands ?? [],
          banners: snapshot.banners ?? [],
          servedFrom,
        },
        c.get('requestId')
      )
    );
  });

  app.get('/search/suggestions', async (c) => {
    const q = (c.req.query('q') ?? '').trim().toLowerCase();
    const { snapshot, servedFrom } = await loadCatalogSnapshot(c.env);
    if (!q) return c.json(okEnvelope({ suggestions: [], servedFrom }, c.get('requestId')));
    const matches = snapshot.products
      .filter((p) => `${p.title_en} ${p.title_ta} ${p.brand} ${p.category_name_en} ${p.sku} ${p.seller_name ?? ''}`.toLowerCase().includes(q))
      .slice(0, 8)
      .map((p) => ({
        id: p.id,
        slug: p.slug,
        title: p.title_en,
        brand: p.brand,
        pricePaise: p.price_paise,
        category: p.category_name_en,
      }));
    return c.json(okEnvelope({ suggestions: matches, servedFrom }, c.get('requestId')));
  });

  // Products served from Edge Cache / R2 JSON Snapshot (0 D1 reads on steady state)
  app.get('/products', async (c) => {
    const { snapshot, servedFrom } = await loadCatalogSnapshot(c.env);
    const result = queryR2SnapshotProducts(snapshot, {
      q: c.req.query('q') ?? undefined,
      category: c.req.query('category') ?? undefined,
      sellerId: c.req.query('sellerId') ?? undefined,
      featured: c.req.query('featured') === '1' || c.req.query('featured') === 'true',
      trending: c.req.query('trending') === '1' || c.req.query('trending') === 'true',
      minPrice: Number(c.req.query('minPrice') || 0) || undefined,
      maxPrice: Number(c.req.query('maxPrice') || 0) || undefined,
      sort: c.req.query('sort') ?? 'featured',
      page: Number(c.req.query('page') || 1),
      limit: Number(c.req.query('limit') || 48),
    });

    c.header('Cache-Control', 'public, max-age=45, s-maxage=120, stale-while-revalidate=300');
    return c.json(
      okEnvelope(
        { ...result, servedFrom, snapshotGeneratedAt: snapshot.generatedAt },
        c.get('requestId')
      )
    );
  });

  app.get('/products/:idOrSlug', async (c) => {
    const idOrSlug = c.req.param('idOrSlug');
    const track = c.req.query('track');
    const { snapshot, servedFrom } = await loadCatalogSnapshot(c.env);
    const product = snapshot.products.find((p) => p.id === idOrSlug || p.slug === idOrSlug);
    if (!product) throw new AppError('Product not found.', 404, 'PRODUCT_NOT_FOUND');

    const [reviews, questions] = await Promise.all([
      c.env.DB_CATALOG.prepare(
        'SELECT * FROM product_reviews WHERE product_id = ? ORDER BY created_at DESC LIMIT 25'
      )
        .bind(product.id)
        .all(),
      c.env.DB_CATALOG.prepare(
        'SELECT * FROM product_questions WHERE product_id = ? ORDER BY created_at DESC LIMIT 25'
      )
        .bind(product.id)
        .all(),
      ...(track === 'click'
        ? [
            c.env.DB_CATALOG.prepare(
              'UPDATE products SET clicks_count = COALESCE(clicks_count, 0) + 1 WHERE id = ?'
            )
              .bind(product.id)
              .run()
              .catch(() => null),
          ]
        : []),
    ]);

    const related = snapshot.products
      .filter((p) => p.category_id === product.category_id && p.id !== product.id)
      .slice(0, 4);

    return c.json(
      okEnvelope(
        {
          product: {
            ...product,
            reviews: reviews.results ?? [],
            questions: questions.results ?? [],
          },
          related,
          servedFrom,
        },
        c.get('requestId')
      )
    );
  });

  app.post('/products/:id/track', async (c) => {
    const productId = c.req.param('id');
    const { event } = (await c.req.json().catch(() => ({ event: 'view' }))) as { event?: 'view' | 'click' };
    const col = event === 'click' ? 'clicks_count' : 'views_count';
    await c.env.DB_CATALOG.prepare(`UPDATE products SET ${col} = COALESCE(${col}, 0) + 1 WHERE id = ?`)
      .bind(productId)
      .run();
    const session = c.get('session');
    if (session?.role === 'customer') {
      await c.env.DB_CUSTOMERS.prepare(
        `INSERT INTO recently_viewed (customer_id, product_id, viewed_at)
         VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         ON CONFLICT(customer_id, product_id) DO UPDATE SET viewed_at = excluded.viewed_at`
      )
        .bind(session.sub, productId)
        .run();
    }
    return c.json(okEnvelope({ tracked: true }, c.get('requestId')));
  });

  app.post('/products/:id/check-availability', async (c) => {
    const id = c.req.param('id');
    const { snapshot } = await loadCatalogSnapshot(c.env);
    const product = snapshot.products.find((p) => p.id === id);
    if (!product) throw new AppError('Product not found.', 404, 'PRODUCT_NOT_FOUND');
    const body = (await c.req.json()) as {
      postalCode?: string;
      district?: string;
      state?: string;
      country?: string;
    };
    const parseArr = (raw?: string): string[] => {
      try {
        return raw ? (JSON.parse(raw) as string[]) : [];
      } catch {
        return [];
      }
    };
    const available = isProductAvailableInAddress(
      {
        available_countries: parseArr(product.available_countries_json),
        available_states: parseArr(product.available_states_json),
        available_districts: parseArr(product.available_districts_json),
        available_pincodes: parseArr(product.available_pincodes_json),
      },
      {
        country: body.country ?? 'India',
        state: body.state ?? null,
        district: body.district ?? null,
        postalCode: body.postalCode ?? null,
      }
    );
    return c.json(
      okEnvelope(
        {
          available,
          deliveryDays: product.delivery_days ?? 4,
          message: available
            ? `Available for delivery in ${product.delivery_days ?? 4} days`
            : 'Currently not deliverable to this PIN code or region',
        },
        c.get('requestId')
      )
    );
  });

  app.post('/products/:id/questions', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Sign in required to ask a question.', 401, 'UNAUTHORIZED');
    const { question } = (await c.req.json()) as { question: string };
    if (!question?.trim() || question.trim().length < 5) {
      throw new AppError('Question must be at least 5 characters.', 400, 'INVALID_QUESTION');
    }
    const id = `qna_${crypto.randomUUID()}`;
    await c.env.DB_CATALOG.prepare(
      'INSERT INTO product_questions (id, product_id, customer_id, customer_name, question) VALUES (?, ?, ?, ?, ?)'
    )
      .bind(id, c.req.param('id'), session.sub, session.name, question.trim())
      .run();
    return c.json(okEnvelope({ id, question: question.trim() }, c.get('requestId')), 201);
  });

  // VKShop AI Shopping Assistant powered by R2 JSON Snapshot (Zero extra D1 cost!)
  app.post('/ai/chat', async (c) => {
    const { message } = (await c.req.json()) as { message: string };
    const q = (message || '').trim().toLowerCase();
    const { snapshot } = await loadCatalogSnapshot(c.env);
    const budgetMatch = q.match(/(?:under|below|<|less than)\s*(\d{3,6})/);
    const maxBudgetPaise = budgetMatch ? Number(budgetMatch[1]) * 100 : null;
    const words = q.split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !['the', 'for', 'and', 'best', 'with', 'under', 'below'].includes(w));

    let picks = snapshot.products.filter((p) => {
      if (maxBudgetPaise && p.price_paise > maxBudgetPaise) return false;
      if (words.length === 0) return true;
      const hay = `${p.title_en} ${p.brand} ${p.category_name_en} ${p.description_en}`.toLowerCase();
      return words.some((w) => hay.includes(w));
    });
    if (picks.length === 0) {
      picks = snapshot.products.slice(0, 3);
    } else {
      picks = picks.sort((a, b) => b.rating_avg_bps - a.rating_avg_bps).slice(0, 3);
    }

    const lines = picks.map(
      (p) => `- **${p.title_en}** (${p.brand}) — **${formatINR(p.price_paise)}** (Rating ${(p.rating_avg_bps / 100).toFixed(1)}★)`
    );
    const reply = `### VKShop AI Recommendations\nBased on our live catalog${maxBudgetPaise ? ` under ${formatINR(maxBudgetPaise)}` : ''}:\n${lines.join('\n')}\n\nAsk about delivery timelines, UPI/COD checkout, or specific categories anytime!`;

    return c.json(
      okEnvelope(
        {
          reply,
          products: picks.map((p) => ({
            id: p.id,
            slug: p.slug,
            title_en: p.title_en,
            price_paise: p.price_paise,
            brand: p.brand,
          })),
        },
        c.get('requestId')
      )
    );
  });

  app.post('/products/:id/reviews', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Sign in required to review products.', 401, 'UNAUTHORIZED');
    const productId = c.req.param('id');
    const product = await c.env.DB_CATALOG.prepare('SELECT id FROM products WHERE id = ?')
      .bind(productId)
      .first();
    if (!product) throw new AppError('Product not found.', 404, 'PRODUCT_NOT_FOUND');

    const body = reviewCreateSchema.parse(await c.req.json());
    const purchased = await c.env.DB_ORDERS.prepare(
      `SELECT o.id FROM orders o JOIN order_items oi ON oi.order_id = o.id
       WHERE o.customer_id = ? AND oi.product_id = ? AND o.payment_status = 'PAID' LIMIT 1`
    )
      .bind(session.sub, productId)
      .first();

    const revId = `rev_${crypto.randomUUID()}`;
    await c.env.DB_CATALOG.prepare(
      `INSERT INTO product_reviews (id, product_id, customer_id, customer_name, rating, title, comment, is_verified_purchase)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(revId, productId, session.sub, session.name, body.rating, body.title, body.comment, purchased ? 1 : 0)
      .run();

    const stats = await c.env.DB_CATALOG.prepare(
      'SELECT COUNT(*) AS cnt, AVG(rating) AS avg_rating FROM product_reviews WHERE product_id = ?'
    )
      .bind(productId)
      .first<{ cnt: number; avg_rating: number }>();

    await c.env.DB_CATALOG.prepare(
      'UPDATE products SET review_count = ?, rating_avg_bps = ? WHERE id = ?'
    )
      .bind(stats?.cnt ?? 1, Math.round((stats?.avg_rating ?? body.rating) * 100), productId)
      .run();

    await syncCatalogToR2Snapshot(c.env);
    return c.json(okEnvelope({ reviewId: revId }, c.get('requestId')), 201);
  });

  // Admin Category & Product Management (syncs updates into R2 JSON snapshot)
  app.post('/admin/categories', async (c) => {
    const session = c.get('session');
    if (!session || !hasPermission(session.role, 'catalog:*')) {
      throw new AppError('Forbidden.', 403, 'FORBIDDEN');
    }
    const body = categoryCreateSchema.parse(await c.req.json());
    const id = `cat_${crypto.randomUUID()}`;
    await c.env.DB_CATALOG.prepare(
      `INSERT INTO categories (id, parent_id, slug, name_en, name_ta, description, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(id, body.parentId ?? null, body.slug, body.nameEn, body.nameTa, body.description ?? null, body.sortOrder)
      .run();
    await syncCatalogToR2Snapshot(c.env);
    return c.json(okEnvelope({ id, ...body }, c.get('requestId')), 201);
  });

  app.post('/admin/products', async (c) => {
    const session = c.get('session');
    if (!session || !hasPermission(session.role, 'catalog:*')) {
      throw new AppError('Forbidden.', 403, 'FORBIDDEN');
    }
    const body = productCreateSchema.parse(await c.req.json());
    if (body.mrpPaise < body.pricePaise) {
      throw new AppError('MRP must be >= selling price.', 400, 'INVALID_PRICE');
    }
    const id = `prd_${crypto.randomUUID()}`;
    await c.env.DB_CATALOG.prepare(
      `INSERT INTO products
       (id, category_id, sku, slug, title_en, title_ta, brand, description_en, description_ta, price_paise, mrp_paise, gst_bps, is_featured, is_trending)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        id,
        body.categoryId,
        body.sku,
        body.slug,
        body.titleEn,
        body.titleTa,
        body.brand,
        body.descriptionEn,
        body.descriptionTa,
        body.pricePaise,
        body.mrpPaise,
        body.gstBps,
        body.isFeatured ? 1 : 0,
        body.isTrending ? 1 : 0
      )
      .run();

    const invId = `inv_${crypto.randomUUID()}`;
    await c.env.DB_INVENTORY.prepare(
      `INSERT OR IGNORE INTO warehouses (id, code, name, city, state) VALUES ('wh-chennai-01', 'MAA-01', 'VKSHOP Chennai Hub', 'Chennai', 'Tamil Nadu')`
    ).run();
    await c.env.DB_INVENTORY.prepare(
      `INSERT INTO inventory (id, product_id, sku, warehouse_id, available_qty)
       VALUES (?, ?, ?, ?, ?)`
    )
      .bind(invId, id, body.sku, body.warehouseId, body.initialStock)
      .run();

    await c.env.DB_CONTROL.prepare(
      `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json)
       VALUES (?, ?, ?, 'PRODUCT_CREATED', 'product', ?, ?)`
    )
      .bind(`aud_${crypto.randomUUID()}`, session.sub, session.role, id, JSON.stringify({ sku: body.sku }))
      .run();

    await syncCatalogToR2Snapshot(c.env);
    return c.json(okEnvelope({ id, inventoryId: invId, ...body }, c.get('requestId')), 201);
  });

  app.post('/admin/products/:id/media', async (c) => {
    const session = c.get('session');
    if (!session || !hasPermission(session.role, 'catalog:*')) {
      throw new AppError('Forbidden.', 403, 'FORBIDDEN');
    }
    const productId = c.req.param('id');
    const body = (await c.req.json()) as {
      storageObjectId: string;
      bucketId: string;
      objectKey: string;
      mediaType: 'image' | 'video' | 'document';
      mimeType: string;
      hlsManifestKey?: string;
      isPrimary?: boolean;
    };
    const id = `med_${crypto.randomUUID()}`;
    await c.env.DB_CATALOG.prepare(
      `INSERT INTO product_media (id, product_id, storage_object_id, bucket_id, object_key, media_type, mime_type, hls_manifest_key, is_primary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        id,
        productId,
        body.storageObjectId,
        body.bucketId,
        body.objectKey,
        body.mediaType,
        body.mimeType,
        body.hlsManifestKey ?? null,
        body.isPrimary ? 1 : 0
      )
      .run();
    await syncCatalogToR2Snapshot(c.env);
    return c.json(okEnvelope({ id }, c.get('requestId')), 201);
  });

  app.delete('/admin/products/:id', async (c) => {
    const session = c.get('session');
    if (!session || !hasPermission(session.role, 'catalog:*', session.permissions)) {
      throw new AppError('Forbidden.', 403, 'FORBIDDEN');
    }
    const id = c.req.param('id');
    const mode = c.req.query('mode');
    if (mode === 'deactivate') {
      await c.env.DB_CATALOG.prepare('UPDATE products SET is_active = 0 WHERE id = ?').bind(id).run();
      invalidateCatalogSnapshotCache(c.env);
      await Promise.all([
        syncCatalogToR2Snapshot(c.env),
        publishRealtimeEvent(c.env, 'public', 'CATALOG_UPDATED', { deactivatedProductId: id }),
      ]);
      return c.json(okEnvelope({ deactivated: true, id }, c.get('requestId')));
    }
    const res = await permanentlyDeleteProducts(c.env, session, [id]);
    return c.json(okEnvelope({ deleted: true, id, ...res }, c.get('requestId')));
  });

  app.post('/admin/products/bulk-delete', async (c) => {
    const session = c.get('session');
    if (!session || !hasPermission(session.role, 'catalog:*', session.permissions)) {
      throw new AppError('Forbidden.', 403, 'FORBIDDEN');
    }
    const body = (await c.req.json()) as { ids?: string[]; removeSampleProducts?: boolean };
    const SAMPLE_IDS = [
      'prd-anc-headphones',
      'prd-smartwatch-amoled',
      'prd-kanchipuram-kurta',
      'prd-filter-coffee',
      'prd-cheekko-oil',
      'prd-tamil-thirukkural',
    ];
    const targetIds = body.removeSampleProducts ? SAMPLE_IDS : Array.isArray(body.ids) ? body.ids : [];
    if (targetIds.length === 0) {
      throw new AppError('Select at least one product to delete.', 400, 'NO_PRODUCTS_SELECTED');
    }
    const res = await permanentlyDeleteProducts(c.env, session, targetIds);
    return c.json(okEnvelope({ deleted: true, ...res }, c.get('requestId')));
  });

  return app;
}
