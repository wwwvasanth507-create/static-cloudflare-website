import {
  authenticateUser,
  buildSessionCookie,
  createSessionToken,
  getSessionUser,
  hasSuperAdmin,
  registerUser,
} from './auth.ts';
import {
  ALLOWED_CATEGORIES,
  addProductReview,
  createProductInR2,
  deleteProductFromR2,
  filterAndSortProducts,
  loadCatalog,
  saveCatalog,
  seedInitialCatalogIfEmpty,
} from './catalog.ts';
import { errorResponse, jsonResponse, securityHeaders } from './http.ts';
import { listOrders, placeOrder, updateOrderStatus } from './orders.ts';
import { BucketPoolManager, StorageQuotaError } from './storage/r2-manager.ts';
import type { ConfiguredBucket, Env, OrderRecord, ProductCategory } from './types.ts';

export interface WorkerRuntimeOptions {
  customBuckets?: ConfiguredBucket[];
  fetchFn?: typeof fetch;
}

function parseBytesInput(body: { maxBytes?: number; sizeValue?: number; unit?: 'MB' | 'GB' }): number {
  if (typeof body.maxBytes === 'number' && Number.isFinite(body.maxBytes)) {
    return body.maxBytes;
  }
  const val = Number(body.sizeValue);
  if (!Number.isFinite(val) || val <= 0) {
    throw new Error('Provide a positive bucket size.');
  }
  const multiplier = body.unit === 'GB' ? 1024 * 1024 * 1024 : 1024 * 1024;
  return Math.floor(val * multiplier);
}

export async function handleApiRequest(
  request: Request,
  env: Env,
  options: WorkerRuntimeOptions = {}
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const pool = new BucketPoolManager(env, options.customBuckets, options.fetchFn);

  try {
    // Health & R2 Pool Summary
    if (path === '/api/health' && request.method === 'GET') {
      const buckets = await pool.getBucketStatuses();
      return jsonResponse({
        ok: true,
        service: env.APP_NAME || 'EdgeKart Marketplace',
        runtime: 'cloudflare-workers-r2',
        strictOneBucketPerAccount: true,
        totalConfiguredBuckets: buckets.length,
        activeBuckets: buckets.filter((b) => b.configured && b.enabled).length,
        buckets,
      });
    }

    // Auth status / Bootstrap Super Admin check
    if (path === '/api/auth/bootstrap-status' && request.method === 'GET') {
      return jsonResponse({
        superAdminExists: await hasSuperAdmin(pool, env),
      });
    }

    if (path === '/api/auth/bootstrap-admin' && request.method === 'POST') {
      if (await hasSuperAdmin(pool, env)) {
        return errorResponse('Super Admin is already configured.', 409);
      }
      const body = (await request.json()) as { name?: string; email?: string; password?: string };
      const admin = await registerUser({
        pool,
        name: body.name || 'Super Admin',
        email: body.email || '',
        password: body.password || '',
        role: 'super_admin',
      });
      const token = await createSessionToken(admin, env);
      return jsonResponse(
        { user: admin, token },
        201,
        { 'Set-Cookie': buildSessionCookie(token) }
      );
    }

    if (path === '/api/auth/register' && request.method === 'POST') {
      const body = (await request.json()) as { name?: string; email?: string; password?: string };
      const user = await registerUser({
        pool,
        name: body.name || '',
        email: body.email || '',
        password: body.password || '',
        role: 'seller',
      });
      const token = await createSessionToken(user, env);
      return jsonResponse(
        { user, token },
        201,
        { 'Set-Cookie': buildSessionCookie(token) }
      );
    }

    if (path === '/api/auth/login' && request.method === 'POST') {
      const body = (await request.json()) as { email?: string; password?: string };
      const user = await authenticateUser({
        pool,
        env,
        email: body.email || '',
        password: body.password || '',
      });
      const token = await createSessionToken(user, env);
      return jsonResponse(
        { user, token },
        200,
        { 'Set-Cookie': buildSessionCookie(token) }
      );
    }

    if (path === '/api/auth/logout' && request.method === 'POST') {
      return jsonResponse(
        { ok: true },
        200,
        { 'Set-Cookie': buildSessionCookie('', 0) }
      );
    }

    if (path === '/api/auth/me' && request.method === 'GET') {
      const session = await getSessionUser(request, env);
      return jsonResponse({ user: session });
    }

    // Media serving from ANY configured R2 bucket (/api/media/:bucketId/<key>)
    if (path.startsWith('/api/media/') && request.method === 'GET') {
      const rest = path.slice('/api/media/'.length);
      const slashIdx = rest.indexOf('/');
      if (slashIdx <= 0) return errorResponse('Invalid media path.', 400);
      const bucketId = decodeURIComponent(rest.slice(0, slashIdx));
      const key = decodeURIComponent(rest.slice(slashIdx + 1));

      const adapter = pool.getAdapter(bucketId);
      if (!adapter || !adapter.isAvailable()) {
        return errorResponse('Media bucket not found.', 404);
      }
      const obj = await adapter.get(key);
      if (!obj) {
        return errorResponse('Media object not found in R2.', 404);
      }

      const headers = securityHeaders({
        'Content-Type': obj.contentType,
        'Content-Length': String(obj.sizeBytes),
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-EdgeKart-Bucket': bucketId,
      });
      return new Response(obj.body, { status: 200, headers });
    }

    // Products Catalog & Search
    if (path === '/api/products' && request.method === 'GET') {
      const catalog = await seedInitialCatalogIfEmpty(pool);
      const minPriceRaw = url.searchParams.get('minPrice');
      const maxPriceRaw = url.searchParams.get('maxPrice');
      const minRatingRaw = url.searchParams.get('minRating');

      const items = filterAndSortProducts(catalog, {
        q: url.searchParams.get('q') ?? undefined,
        category: url.searchParams.get('category') ?? undefined,
        minPrice: minPriceRaw ? Number(minPriceRaw) : undefined,
        maxPrice: maxPriceRaw ? Number(maxPriceRaw) : undefined,
        minRating: minRatingRaw ? Number(minRatingRaw) : undefined,
        inStockOnly: url.searchParams.get('inStock') === 'true',
        sort: url.searchParams.get('sort') ?? undefined,
        sellerId: url.searchParams.get('sellerId') ?? undefined,
      });

      const buckets = await pool.getBucketStatuses();
      return jsonResponse({
        categories: ALLOWED_CATEGORIES,
        total: items.length,
        items,
        buckets,
      });
    }

    // Upload a new Product (stored directly in R2 bucket respecting Super Admin quota)
    if (path === '/api/products' && request.method === 'POST') {
      const session = await getSessionUser(request, env);
      if (!session) {
        return errorResponse('Please sign in to upload products to Cloudflare R2.', 401);
      }

      const contentType = request.headers.get('content-type') || '';
      if (!contentType.includes('multipart/form-data')) {
        return errorResponse('Product upload must use multipart/form-data with image files.', 400);
      }

      const form = await request.formData();
      const fileEntries = form.getAll('images');
      const files: Array<{ name: string; type: string; bytes: Uint8Array }> = [];
      for (const entry of fileEntries) {
        if (entry instanceof File && entry.size > 0) {
          const buf = await entry.arrayBuffer();
          files.push({
            name: entry.name || 'product-image.png',
            type: entry.type || 'application/octet-stream',
            bytes: new Uint8Array(buf),
          });
        }
      }

      const rawHighlights = String(form.get('highlights') || '');
      const highlights = rawHighlights
        .split(/\r?\n|,/)
        .map((s) => s.trim())
        .filter(Boolean);

      const product = await createProductInR2({
        pool,
        seller: {
          id: session.sub,
          name: session.name,
          email: session.email,
          role: session.role,
          createdAt: new Date().toISOString(),
        },
        input: {
          title: String(form.get('title') || ''),
          brand: String(form.get('brand') || ''),
          category: String(form.get('category') || 'Electronics') as ProductCategory,
          description: String(form.get('description') || ''),
          highlights,
          price: Number(form.get('price')),
          mrp: Number(form.get('mrp')),
          stock: Number(form.get('stock') ?? 10),
          preferredBucketId: String(form.get('bucketId') || '').trim() || undefined,
          files,
        },
      });

      return jsonResponse({ product }, 201);
    }

    // Single product operations
    const productMatch = path.match(/^\/api\/products\/([^/]+)(?:\/(reviews))?$/);
    if (productMatch) {
      const productId = decodeURIComponent(productMatch[1]);
      const subResource = productMatch[2];

      if (!subResource && request.method === 'GET') {
        const catalog = await seedInitialCatalogIfEmpty(pool);
        const product = catalog.find((p) => p.id === productId);
        if (!product) return errorResponse('Product not found.', 404);
        return jsonResponse({ product });
      }

      if (!subResource && request.method === 'PATCH') {
        const session = await getSessionUser(request, env);
        if (!session) return errorResponse('Authentication required.', 401);
        const catalog = await loadCatalog(pool);
        const product = catalog.find((p) => p.id === productId);
        if (!product) return errorResponse('Product not found.', 404);
        if (session.role !== 'super_admin' && product.sellerId !== session.sub) {
          return errorResponse('Forbidden.', 403);
        }
        const body = (await request.json()) as { price?: number; stock?: number; featured?: boolean };
        if (typeof body.price === 'number' && body.price > 0) product.price = Number(body.price.toFixed(2));
        if (typeof body.stock === 'number' && body.stock >= 0) product.stock = Math.floor(body.stock);
        if (typeof body.featured === 'boolean' && session.role === 'super_admin') {
          product.featured = body.featured;
        }
        product.updatedAt = new Date().toISOString();
        await saveCatalog(pool, catalog);
        return jsonResponse({ product });
      }

      if (!subResource && request.method === 'DELETE') {
        const session = await getSessionUser(request, env);
        if (!session) return errorResponse('Authentication required.', 401);
        const deleted = await deleteProductFromR2({
          pool,
          productId,
          actor: session,
        });
        if (!deleted) return errorResponse('Product not found.', 404);
        return jsonResponse({ deleted: true, productId });
      }

      if (subResource === 'reviews' && request.method === 'POST') {
        const session = await getSessionUser(request, env);
        if (!session) return errorResponse('Please sign in to submit a review.', 401);
        const body = (await request.json()) as { rating?: number; title?: string; comment?: string };
        const product = await addProductReview({
          pool,
          productId,
          user: session,
          rating: Number(body.rating ?? 5),
          title: body.title || '',
          comment: body.comment || '',
        });
        return jsonResponse({ product }, 201);
      }
    }

    // Orders
    if (path === '/api/orders' && request.method === 'GET') {
      const session = await getSessionUser(request, env);
      if (!session) return errorResponse('Please sign in to view your orders.', 401);
      const orders = await listOrders(pool);
      const mine = orders.filter((o) => o.userId === session.sub);
      return jsonResponse({ orders: mine });
    }

    if (path === '/api/orders' && request.method === 'POST') {
      const session = await getSessionUser(request, env);
      if (!session) return errorResponse('Please sign in to place an order.', 401);
      const body = (await request.json()) as {
        items: Array<{ productId: string; quantity: number }>;
        promoCode?: string;
        paymentMethod?: 'card' | 'upi' | 'cod';
        shippingAddress: OrderRecord['shippingAddress'];
      };
      const order = await placeOrder({
        pool,
        user: session,
        items: body.items,
        promoCode: body.promoCode,
        paymentMethod: body.paymentMethod || 'card',
        shippingAddress: body.shippingAddress,
      });
      return jsonResponse({ order }, 201);
    }

    // Super Admin Routes (strictly role === 'super_admin')
    if (path.startsWith('/api/admin/')) {
      const session = await getSessionUser(request, env);
      if (!session) return errorResponse('Super Admin sign-in required.', 401);
      if (session.role !== 'super_admin') {
        return errorResponse('Forbidden: Super Admin privileges required.', 403);
      }

      if (path === '/api/admin/buckets' && request.method === 'GET') {
        const buckets = await pool.getBucketStatuses();
        return jsonResponse({
          strictOneBucketPerAccount: true,
          buckets,
        });
      }

      if (path === '/api/admin/buckets/recalculate' && request.method === 'POST') {
        const buckets = await pool.recalculateUsageFromR2();
        return jsonResponse({ buckets });
      }

      const bucketMatch = path.match(/^\/api\/admin\/buckets\/([^/]+)$/);
      if (bucketMatch && request.method === 'PATCH') {
        const bucketId = decodeURIComponent(bucketMatch[1]);
        const body = (await request.json()) as {
          maxBytes?: number;
          sizeValue?: number;
          unit?: 'MB' | 'GB';
          enabled?: boolean;
        };
        const maxBytes = parseBytesInput(body);
        const bucket = await pool.setBucketQuota({
          bucketId,
          maxBytes,
          enabled: body.enabled,
          adminEmail: session.email,
        });
        return jsonResponse({ bucket });
      }

      if (path === '/api/admin/orders' && request.method === 'GET') {
        const orders = await listOrders(pool);
        return jsonResponse({ orders });
      }

      const adminOrderMatch = path.match(/^\/api\/admin\/orders\/([^/]+)$/);
      if (adminOrderMatch && request.method === 'PATCH') {
        const orderId = decodeURIComponent(adminOrderMatch[1]);
        const body = (await request.json()) as { status: OrderRecord['status'] };
        const order = await updateOrderStatus({
          pool,
          orderId,
          status: body.status,
        });
        return jsonResponse({ order });
      }
    }

    return errorResponse('API endpoint not found.', 404);
  } catch (err) {
    if (err instanceof StorageQuotaError) {
      return errorResponse(err.message, err.status);
    }
    const msg = err instanceof Error ? err.message : 'Internal server error.';
    const status = msg.startsWith('Forbidden') ? 403 : 400;
    return errorResponse(msg, status);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      return handleApiRequest(request, env);
    }
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return errorResponse('Static assets binding not configured.', 404);
  },
} satisfies ExportedHandler<Env>;
