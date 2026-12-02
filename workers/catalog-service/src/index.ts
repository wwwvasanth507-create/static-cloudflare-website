import { hasPermission } from '@vkshop/auth';
import { AppError, okEnvelope } from '@vkshop/shared';
import { categoryCreateSchema, productCreateSchema, reviewCreateSchema } from '@vkshop/validation';
import { Hono } from 'hono';
import type { GatewayVariables, VkshopEnv } from '../../gateway/src/env.ts';

async function invalidateCatalogCache(env: VkshopEnv): Promise<void> {
  if (!env.KV_CACHE) return;
  try {
    await env.KV_CACHE.delete('catalog:categories');
    await env.KV_CACHE.delete('catalog:featured');
  } catch {
    // non-fatal
  }
}

export function createCatalogRoutes() {
  const app = new Hono<{ Bindings: VkshopEnv; Variables: GatewayVariables }>();

  app.get('/categories', async (c) => {
    if (c.env.KV_CACHE) {
      const cached = await c.env.KV_CACHE.get('catalog:categories', 'json');
      if (cached) {
        return c.json(okEnvelope({ categories: cached, cached: true }, c.get('requestId')));
      }
    }
    const res = await c.env.DB_CATALOG.prepare(
      'SELECT * FROM categories WHERE is_active = 1 ORDER BY sort_order ASC, name_en ASC'
    ).all();
    const categories = res.results ?? [];
    if (c.env.KV_CACHE) {
      await c.env.KV_CACHE.put('catalog:categories', JSON.stringify(categories), { expirationTtl: 300 });
    }
    return c.json(okEnvelope({ categories, cached: false }, c.get('requestId')));
  });

  app.get('/products', async (c) => {
    const q = (c.req.query('q') ?? '').trim().toLowerCase();
    const category = c.req.query('category') ?? '';
    const featured = c.req.query('featured');
    const trending = c.req.query('trending');
    const minPrice = Number(c.req.query('minPrice') || 0);
    const maxPrice = Number(c.req.query('maxPrice') || 0);
    const sort = c.req.query('sort') ?? 'featured';
    const page = Math.max(1, Number(c.req.query('page') || 1));
    const limit = Math.min(48, Math.max(1, Number(c.req.query('limit') || 24)));
    const offset = (page - 1) * limit;

    const conditions: string[] = ['p.is_active = 1'];
    const binds: unknown[] = [];

    if (category && category !== 'all') {
      conditions.push('(c.slug = ? OR p.category_id = ?)');
      binds.push(category, category);
    }
    if (featured === '1' || featured === 'true') conditions.push('p.is_featured = 1');
    if (trending === '1' || trending === 'true') conditions.push('p.is_trending = 1');
    if (minPrice > 0) {
      conditions.push('p.price_paise >= ?');
      binds.push(Math.round(minPrice));
    }
    if (maxPrice > 0) {
      conditions.push('p.price_paise <= ?');
      binds.push(Math.round(maxPrice));
    }
    if (q) {
      conditions.push(
        '(LOWER(p.title_en) LIKE ? OR LOWER(p.title_ta) LIKE ? OR LOWER(p.brand) LIKE ? OR LOWER(p.sku) LIKE ?)'
      );
      const pat = `%${q}%`;
      binds.push(pat, pat, pat, pat);
    }

    const orderBy =
      sort === 'price_asc'
        ? 'p.price_paise ASC'
        : sort === 'price_desc'
          ? 'p.price_paise DESC'
          : sort === 'rating'
            ? 'p.rating_avg_bps DESC'
            : sort === 'newest'
              ? 'p.created_at DESC'
              : 'p.is_featured DESC, p.is_trending DESC, p.rating_avg_bps DESC';

    const sql = `
      SELECT p.*, c.slug AS category_slug, c.name_en AS category_name_en, c.name_ta AS category_name_ta
      FROM products p
      JOIN categories c ON c.id = p.category_id
      WHERE ${conditions.join(' AND ')}
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `;

    const rows = await c.env.DB_CATALOG.prepare(sql)
      .bind(...binds, limit, offset)
      .all<Record<string, unknown>>();
    const products = rows.results ?? [];

    // Attach primary media & aggregate inventory stock cleanly
    const enriched = await Promise.all(
      products.map(async (prod) => {
        const media = await c.env.DB_CATALOG.prepare(
          'SELECT id, bucket_id, object_key, media_type, mime_type, hls_manifest_key, is_primary FROM product_media WHERE product_id = ? ORDER BY is_primary DESC, sort_order ASC'
        )
          .bind(prod.id)
          .all();
        const stockRow = await c.env.DB_INVENTORY.prepare(
          'SELECT COALESCE(SUM(available_qty), 0) AS total_stock FROM inventory WHERE product_id = ?'
        )
          .bind(prod.id)
          .first<{ total_stock: number }>();
        return {
          ...prod,
          media: media.results ?? [],
          availableStock: Number(stockRow?.total_stock ?? 0),
        };
      })
    );

    return c.json(
      okEnvelope(
        { items: enriched, page, limit },
        c.get('requestId')
      )
    );
  });

  app.get('/products/:idOrSlug', async (c) => {
    const idOrSlug = c.req.param('idOrSlug');
    const product = await c.env.DB_CATALOG.prepare(
      `SELECT p.*, c.slug AS category_slug, c.name_en AS category_name_en, c.name_ta AS category_name_ta
       FROM products p JOIN categories c ON c.id = p.category_id
       WHERE p.id = ? OR p.slug = ?`
    )
      .bind(idOrSlug, idOrSlug)
      .first<Record<string, unknown>>();
    if (!product) throw new AppError('Product not found.', 404, 'PRODUCT_NOT_FOUND');

    const [variants, media, attributes, reviews, stockRow, related] = await Promise.all([
      c.env.DB_CATALOG.prepare('SELECT * FROM product_variants WHERE product_id = ? AND is_active = 1').bind(product.id).all(),
      c.env.DB_CATALOG.prepare('SELECT * FROM product_media WHERE product_id = ? ORDER BY is_primary DESC, sort_order ASC').bind(product.id).all(),
      c.env.DB_CATALOG.prepare('SELECT * FROM product_attributes WHERE product_id = ?').bind(product.id).all(),
      c.env.DB_CATALOG.prepare('SELECT * FROM product_reviews WHERE product_id = ? ORDER BY created_at DESC LIMIT 25').bind(product.id).all(),
      c.env.DB_INVENTORY.prepare('SELECT COALESCE(SUM(available_qty), 0) AS total_stock FROM inventory WHERE product_id = ?').bind(product.id).first<{ total_stock: number }>(),
      c.env.DB_CATALOG.prepare('SELECT id, slug, title_en, title_ta, brand, price_paise, mrp_paise, rating_avg_bps FROM products WHERE category_id = ? AND id != ? AND is_active = 1 LIMIT 4').bind(product.category_id, product.id).all(),
    ]);

    return c.json(
      okEnvelope(
        {
          product: {
            ...product,
            availableStock: Number(stockRow?.total_stock ?? 0),
            variants: variants.results ?? [],
            media: media.results ?? [],
            attributes: attributes.results ?? [],
            reviews: reviews.results ?? [],
          },
          related: related.results ?? [],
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

    return c.json(okEnvelope({ reviewId: revId }, c.get('requestId')), 201);
  });

  // Admin Category & Product Management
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
    await invalidateCatalogCache(c.env);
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

    // Initialize inventory row in DB_INVENTORY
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

    await invalidateCatalogCache(c.env);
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
    return c.json(okEnvelope({ id }, c.get('requestId')), 201);
  });

  app.delete('/admin/products/:id', async (c) => {
    const session = c.get('session');
    if (!session || !hasPermission(session.role, 'catalog:*')) {
      throw new AppError('Forbidden.', 403, 'FORBIDDEN');
    }
    const id = c.req.param('id');
    await c.env.DB_CATALOG.prepare('UPDATE products SET is_active = 0 WHERE id = ?').bind(id).run();
    await invalidateCatalogCache(c.env);
    return c.json(okEnvelope({ deactivated: true, id }, c.get('requestId')));
  });

  return app;
}
