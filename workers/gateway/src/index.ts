import { hashPassword, sha256Hex, verifySessionToken } from '@vkshop/auth';
import { applyMigrations, exportShardSnapshot, verifyAndRestoreSnapshot } from '@vkshop/database';
import { AppError, OFFICIAL_CLOUDFLARE_FREE_LIMITS, errEnvelope, okEnvelope } from '@vkshop/shared';
import { adminCreateSchema } from '@vkshop/validation';
import { Hono } from 'hono';
import { ZodError } from 'zod';
import { createAdminRoutes, dispatchWeeklySellerSalesWhatsApp } from '../../admin-service/src/index.ts';
import { createCatalogRoutes } from '../../catalog-service/src/index.ts';
import { loadCatalogSnapshot, syncCatalogToR2Snapshot } from '../../catalog-service/src/r2-catalog.ts';
import { createAuthAndCustomerRoutes } from '../../customer-service/src/index.ts';
import { createInventoryRoutes } from '../../inventory-service/src/index.ts';
import { RealtimeHub } from '../../notification-service/src/index.ts';
import { createOrderRoutes } from '../../order-service/src/index.ts';
import { createPaymentRoutes } from '../../payment-service/src/index.ts';
import { createSellerRoutes } from '../../seller-service/src/index.ts';
import { createStorageRoutes } from '../../storage-service/src/index.ts';
import { createInfraRoutes } from '../../infra-service/src/index.ts';
import {
  getActiveClusterRouteInfo,
  getClusterConfig,
  maybeSelfAnnounceAndHeartbeat,
  replicateDomainMutationsInBackground,
  runBidirectionalClusterSync,
} from '../../infra-service/src/cluster-mesh.ts';
import { evaluateEdgeFirewall } from '../../infra-service/src/firewall-shield.ts';
import type { GatewayVariables, VkshopEnv } from './env.ts';
import {
  assertAndRecordWorkerRequest,
  flushCountersToR2,
  getFreeTierCountersSnapshot,
  getFreeTierRules,
  recordMetric,
  unwrapD1,
  updateFreeTierRules,
  wrapD1WithGuard,
} from './free-tier-guard.ts';
import { BUNDLED_MIGRATIONS } from './generated-migrations.ts';
import { resolveSessionSecret } from './session-secret.ts';

export { RealtimeHub };

const INITIALIZED_CONTROLS = new WeakSet<D1Database>();
const INIT_IN_FLIGHT = new WeakMap<D1Database, Promise<void>>();

async function isShardUpToDate(db: D1Database, latestVersion: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT version FROM migration_versions WHERE version = ?')
    .bind(latestVersion)
    .first()
    .catch(() => null);
  return Boolean(row);
}

async function ensureShardsInitialized(env: VkshopEnv): Promise<void> {
  if (INITIALIZED_CONTROLS.has(env.DB_CONTROL)) return;
  const inflight = INIT_IN_FLIGHT.get(env.DB_CONTROL);
  if (inflight) return inflight;

  const task = (async () => {
    try {
      const [ctrlOk, custOk, catOk, ordOk] = await Promise.all([
        isShardUpToDate(env.DB_CONTROL, '0009_temp_password_resets'),
        isShardUpToDate(env.DB_CUSTOMERS, '0003_must_change_password'),
        isShardUpToDate(env.DB_CATALOG, '0004_world_categories'),
        isShardUpToDate(env.DB_ORDERS, '0004_order_workflow'),
      ]);

      if (!ctrlOk || !custOk || !catOk || !ordOk) {
        await Promise.all([
          applyMigrations(env.DB_CONTROL, BUNDLED_MIGRATIONS.control),
          applyMigrations(env.DB_CUSTOMERS, BUNDLED_MIGRATIONS.customers),
          applyMigrations(env.DB_CATALOG, BUNDLED_MIGRATIONS.catalog),
          applyMigrations(env.DB_ORDERS, BUNDLED_MIGRATIONS.orders),
          applyMigrations(env.DB_INVENTORY, BUNDLED_MIGRATIONS.inventory),
          applyMigrations(env.DB_ANALYTICS, BUNDLED_MIGRATIONS.analytics),
        ]);
      }

      // Register primary account, 9.5 GB R2 bucket, and 6 bound primary D1 shards (skip on peer workers that replicate from Hub)
      const hubUrlClean = typeof env.CLUSTER_HUB_URL === 'string' ? env.CLUSTER_HUB_URL.trim().replace(/\/+$/, '') : '';
      const pubUrlClean = typeof env.NODE_PUBLIC_URL === 'string' ? env.NODE_PUBLIC_URL.trim().replace(/\/+$/, '') : '';
      const isSecondaryPeer = Boolean(
        hubUrlClean &&
          (pubUrlClean
            ? hubUrlClean !== pubUrlClean
            : typeof env.NODE_SERVICE_NAME === 'string' &&
              !['home', 'static-cloudflare-website'].includes(env.NODE_SERVICE_NAME) &&
              !String(env.NODE_SERVICE_NAME).includes('hub'))
      );
      if (env.R2_PRIMARY && !isSecondaryPeer) {
        const initCfAccId = (typeof env.CF_ACCOUNT_ID === 'string' && env.CF_ACCOUNT_ID.trim()) || 'primary-worker-account';
        await env.DB_CONTROL.batch([
          env.DB_CONTROL.prepare(
            `INSERT OR IGNORE INTO cloudflare_accounts (id, account_name, cloudflare_account_id, credential_ref, priority)
             VALUES ('acc-primary', 'Primary Cloudflare Account', ?, 'primary_binding', 1)`
          ).bind(initCfAccId),
          env.DB_CONTROL.prepare(
            `INSERT OR IGNORE INTO storage_buckets
             (id, account_uuid, bucket_name, endpoint_url, credential_ref, max_capacity_bytes, priority)
             VALUES ('bkt-primary', 'acc-primary', 'vkshop-media-primary', 'https://r2.internal', 'primary_binding', 10200547328, 1)`
          ),
          env.DB_CONTROL.prepare(
            `INSERT OR IGNORE INTO database_shards (id, account_uuid, domain_name, d1_database_id, binding_name, is_primary, verified_primary, priority, is_external_api, is_enabled)
             VALUES ('shard-control-primary', 'acc-primary', 'control', 'vkshop-control-binding', 'DB_CONTROL', 1, 1, 1, 0, 1),
                    ('shard-customers-primary', 'acc-primary', 'customers', 'vkshop-customers-binding', 'DB_CUSTOMERS', 1, 1, 1, 0, 1),
                    ('shard-catalog-primary', 'acc-primary', 'catalog', 'vkshop-catalog-binding', 'DB_CATALOG', 1, 1, 1, 0, 1),
                    ('shard-orders-primary', 'acc-primary', 'orders', 'vkshop-orders-binding', 'DB_ORDERS', 1, 1, 1, 0, 1),
                    ('shard-inventory-primary', 'acc-primary', 'inventory', 'vkshop-inventory-binding', 'DB_INVENTORY', 1, 1, 1, 0, 1),
                    ('shard-analytics-primary', 'acc-primary', 'analytics', 'vkshop-analytics-binding', 'DB_ANALYTICS', 1, 1, 1, 0, 1)`
          ),
        ]);
      }
      INITIALIZED_CONTROLS.add(env.DB_CONTROL);
    } finally {
      INIT_IN_FLIGHT.delete(env.DB_CONTROL);
    }
  })();

  INIT_IN_FLIGHT.set(env.DB_CONTROL, task);
  return task;
}

const IN_MEMORY_RATE_LIMIT = new Map<string, { count: number; resetAt: number }>();

// Ultra-fast per-isolate public GET micro-cache (0 D1/R2 reads, auto-purged on every mutation/sync)
const PUBLIC_GET_CACHE = new WeakMap<
  D1Database,
  Map<string, { body: string; contentType: string; cacheControl: string; cachedAt: number }>
>();

const PUBLIC_CACHEABLE_PREFIXES = [
  '/api/v1/storefront/bootstrap',
  '/api/v1/products',
  '/api/v1/categories',
  '/api/v1/stores',
  '/api/v1/site-features',
  '/api/v1/cluster/route',
];

function isPublicCacheableGet(method: string, path: string, hasAuth: boolean): boolean {
  if (method !== 'GET' || hasAuth) return false;
  return PUBLIC_CACHEABLE_PREFIXES.some((p) => path === p || path.startsWith(`${p}?`) || path.startsWith(`${p}/`));
}

export function invalidatePublicResponseCache(rawControl: D1Database): void {
  PUBLIC_GET_CACHE.delete(rawControl);
}

function extractBearerOrCookie(request: Request): string | null {
  const auth = request.headers.get('Authorization');
  if (auth?.startsWith('Bearer ')) return auth.slice(7).trim();
  const cookie = request.headers.get('Cookie') ?? '';
  for (const part of cookie.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === 'vkshop_session') return decodeURIComponent(rest.join('='));
  }
  return null;
}

async function checkRateLimit(key: string, maxRequests = 60, windowSec = 60): Promise<boolean> {
  // Uses isolate memory (never burns Cloudflare KV's 1,000/day free write quota!)
  const now = Date.now();
  const rec = IN_MEMORY_RATE_LIMIT.get(key);
  if (!rec || rec.resetAt < now) {
    IN_MEMORY_RATE_LIMIT.set(key, { count: 1, resetAt: now + windowSec * 1000 });
    return true;
  }
  if (rec.count >= maxRequests) return false;
  rec.count += 1;
  return true;
}

export function createGatewayApp() {
  const app = new Hono<{ Bindings: VkshopEnv; Variables: GatewayVariables }>();
  let isolateBundleNonce: string | null = null;
  const getIsolateBundleNonce = () => (isolateBundleNonce ??= crypto.randomUUID());
  const isInternalBundleRequest = (hdr: string | undefined) =>
    Boolean(hdr && isolateBundleNonce && hdr === isolateBundleNonce);
  const getEdgeCache = (): Cache | null =>
    typeof caches !== 'undefined' && 'default' in caches
      ? (caches as unknown as { default: Cache }).default
      : null;

  // Global Request ID, Security Headers & Multi-Worker Single-Domain CORS
  app.use('*', async (c, next) => {
    const requestId = crypto.randomUUID();
    c.set('requestId', requestId);
    c.set('session', null);

    const origin = c.req.header('Origin');
    const reqOrigin = new URL(c.req.url).origin;
    const allowedOrigin = c.env.APP_BASE_URL || reqOrigin;
    const isTrustedClusterOrigin = Boolean(
      origin &&
        (origin === allowedOrigin ||
          origin === reqOrigin ||
          origin === 'capacitor://localhost' ||
          /^https:\/\/[a-z0-9.-]+\.(workers\.dev|pages\.dev)$/i.test(origin) ||
          /^https?:\/\/localhost(:\d+)?$/i.test(origin))
    );
    const corsOrigin = isTrustedClusterOrigin && origin ? origin : allowedOrigin;

    if (c.req.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': corsOrigin,
          'Access-Control-Allow-Credentials': 'true',
          'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-CSRF-Token, Idempotency-Key, X-VKShop-Timestamp, X-VKShop-Signature, X-VKSHOP-Cluster-Key',
          'Access-Control-Expose-Headers': 'X-VKSHOP-Active-Worker, X-VKSHOP-Node-Requests',
          Vary: 'Origin',
        },
      });
    }

    // Internal in-process bundle subcalls skip firewall, rate limits, and duplicate Worker counters
    const isInternalBundleSubcall = isInternalBundleRequest(c.req.header('X-VKSHOP-Internal-Bundle'));
    if (isInternalBundleSubcall) {
      await next();
      return;
    }

    // Multi-Account Edge Firewall: blocks scanners, abusers & disallowed methods with 0 D1/KV/R2 reads
    const blockedRes = await evaluateEdgeFirewall(c.req.raw, c.env);
    if (blockedRes) {
      blockedRes.headers.set('X-Request-Id', requestId);
      if (origin && isTrustedClusterOrigin) {
        blockedRes.headers.set('Access-Control-Allow-Origin', origin);
        blockedRes.headers.set('Vary', 'Origin');
      }
      return blockedRes;
    }

    // Ultra-fast Public GET Micro-Cache + Edge Cache API (serves warm catalog/bootstrap/stores/features in <1ms)
    const rawCtrlForCache = unwrapD1(c.env.DB_CONTROL);
    const hasAuthHeader = Boolean(c.req.header('Authorization') || extractBearerOrCookie(c.req.raw));
    if (isPublicCacheableGet(c.req.method, c.req.path, hasAuthHeader)) {
      const bucket = PUBLIC_GET_CACHE.get(rawCtrlForCache);
      const cacheKey = `${c.req.path}${new URL(c.req.url).search}`;
      const hit = bucket?.get(cacheKey);
      if (hit && Date.now() - hit.cachedAt < 60_000) {
        if (
          c.req.path.startsWith('/api/v1/products') ||
          c.req.path.startsWith('/api/v1/storefront/bootstrap') ||
          c.req.path.startsWith('/api/v1/categories')
        ) {
          recordMetric(c.env, 'r2CatalogHit', 1);
        }
        const resHeaders = new Headers({
          'Content-Type': hit.contentType,
          'Cache-Control': hit.cacheControl,
          'X-Request-Id': requestId,
          'X-VKSHOP-Edge-Cache': 'HIT',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'strict-origin-when-cross-origin',
        });
        if (origin && isTrustedClusterOrigin) {
          resHeaders.set('Access-Control-Allow-Origin', origin);
          resHeaders.set('Access-Control-Allow-Credentials', 'true');
          resHeaders.set('Vary', 'Origin');
        }
        return new Response(hit.body, { status: 200, headers: resHeaders });
      }
      const edgeCache = getEdgeCache();
      if (edgeCache && !c.req.path.startsWith('/api/v1/cluster/route')) {
        const edgeUrl = `https://vkshop-edge.internal${cacheKey}`;
        const edgeHit = await edgeCache.match(new Request(edgeUrl)).catch(() => null);
        if (edgeHit) {
          const body = await edgeHit.text();
          const ct = edgeHit.headers.get('Content-Type') || 'application/json; charset=utf-8';
          const cc = edgeHit.headers.get('Cache-Control') || 'public, max-age=45, s-maxage=120, stale-while-revalidate=300';
          const resHeaders = new Headers({
            'Content-Type': ct,
            'Cache-Control': cc,
            'X-Request-Id': requestId,
            'X-VKSHOP-Edge-Cache': 'POP-HIT',
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
            'Referrer-Policy': 'strict-origin-when-cross-origin',
          });
          if (origin && isTrustedClusterOrigin) {
            resHeaders.set('Access-Control-Allow-Origin', origin);
            resHeaders.set('Access-Control-Allow-Credentials', 'true');
            resHeaders.set('Vary', 'Origin');
          }
          return new Response(body, { status: 200, headers: resHeaders });
        }
      }
    }

    await next();

    c.header('X-Request-Id', requestId);
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    c.header(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: blob: https:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdnjs.cloudflare.com; font-src 'self' data: https://fonts.gstatic.com https://cdnjs.cloudflare.com; script-src 'self' https://checkout.razorpay.com https://sdk.cashfree.com; connect-src 'self' ws: wss: https:;"
    );
    if (origin && isTrustedClusterOrigin) {
      c.header('Access-Control-Allow-Origin', origin);
      c.header('Access-Control-Allow-Credentials', 'true');
      c.header('Access-Control-Expose-Headers', 'X-VKSHOP-Active-Worker, X-VKSHOP-Node-Requests');
      c.header('Vary', 'Origin');
    }
  });

  // Auto-initialize freshly provisioned D1 shards (in parallel!), enforce $0 free-tier guardrails & transparent Peer Worker failover
  app.use('/api/v1/*', async (c, next) => {
    const reqOrigin = new URL(c.req.url).origin;
    const isHop = c.req.header('X-VKSHOP-Cluster-Hop') === '1';
    const isClusterOrAdminCtl =
      c.req.path.startsWith('/api/v1/cluster/') ||
      c.req.path.startsWith('/api/v1/admin/free-tier') ||
      c.req.path.startsWith('/api/v1/admin/infra/');

    const rawControl = unwrapD1(c.env.DB_CONTROL);
    if (isInternalBundleRequest(c.req.header('X-VKSHOP-Internal-Bundle'))) {
      c.env = {
        ...c.env,
        DB_CONTROL: wrapD1WithGuard(rawControl, { ...c.env, DB_CONTROL: rawControl }, { bypassWriteCap: false }),
        DB_CUSTOMERS: wrapD1WithGuard(c.env.DB_CUSTOMERS, { ...c.env, DB_CONTROL: rawControl }, { bypassWriteCap: false }),
        DB_CATALOG: wrapD1WithGuard(c.env.DB_CATALOG, { ...c.env, DB_CONTROL: rawControl }, { bypassWriteCap: false }),
        DB_ORDERS: wrapD1WithGuard(c.env.DB_ORDERS, { ...c.env, DB_CONTROL: rawControl }, { bypassWriteCap: false }),
        DB_INVENTORY: wrapD1WithGuard(c.env.DB_INVENTORY, { ...c.env, DB_CONTROL: rawControl }, { bypassWriteCap: false }),
        DB_ANALYTICS: wrapD1WithGuard(c.env.DB_ANALYTICS, { ...c.env, DB_CONTROL: rawControl }, { bypassWriteCap: false }),
      };
      await next();
      return;
    }

    try {
      await Promise.all([
        ensureShardsInitialized(c.env),
        assertAndRecordWorkerRequest(c.env, c.req.path),
      ]);
    } catch (err) {
      if (err instanceof AppError && err.code === 'FREE_TIER_WORKERS_LIMIT' && !isHop && !isClusterOrAdminCtl) {
        const routeInfo = await getActiveClusterRouteInfo(c.env, [reqOrigin, 'http://local-primary.internal']).catch(() => null);
        if (routeInfo?.activeWorkerUrl && routeInfo.activeWorkerUrl.startsWith('https://')) {
          const targetUrl = `${routeInfo.activeWorkerUrl.replace(/\/+$/, '')}${c.req.path}${new URL(c.req.url).search}`;
          const fwdHeaders = new Headers(c.req.raw.headers);
          fwdHeaders.set('X-VKSHOP-Cluster-Hop', '1');
          const proxied = await fetch(targetUrl, {
            method: c.req.method,
            headers: fwdHeaders,
            body: !['GET', 'HEAD'].includes(c.req.method) ? await c.req.raw.arrayBuffer() : undefined,
          });
          const resHeaders = new Headers(proxied.headers);
          resHeaders.set('X-VKSHOP-Active-Worker', routeInfo.activeWorkerUrl);
          return new Response(proxied.body, { status: proxied.status, headers: resHeaders });
        }
      }
      throw err;
    }

    const countersNow = getFreeTierCountersSnapshot(c.env);
    const [rulesNow, clusterCfg] = await Promise.all([
      getFreeTierRules(c.env),
      !isHop && !isClusterOrAdminCtl ? getClusterConfig(c.env).catch(() => null) : Promise.resolve(null),
    ]);
    const switchThresholdReqs = Math.floor(
      (rulesNow.workersDailyRequestsCap * Math.min(99, Math.max(50, clusterCfg?.autoSwitchThresholdPct ?? 85))) / 100
    );

    let suggestedWorkerHeader: string | null = null;
    if (
      clusterCfg?.autoFailoverEnabled &&
      !isHop &&
      !isClusterOrAdminCtl &&
      countersNow.workersRequestsToday >= switchThresholdReqs
    ) {
      const routeInfo = await getActiveClusterRouteInfo(c.env, [reqOrigin, 'http://local-primary.internal']).catch(() => null);
      if (routeInfo?.activeWorkerUrl && routeInfo.activeWorkerUrl.startsWith('https://')) {
        suggestedWorkerHeader = routeInfo.activeWorkerUrl;
      }
    }

    // Wrap D1 shards for real-time free-tier read/write metering & hard cap enforcement
    const bypassWriteCap = c.req.path.startsWith('/api/v1/admin/free-tier');
    c.env = {
      ...c.env,
      DB_CONTROL: wrapD1WithGuard(rawControl, { ...c.env, DB_CONTROL: rawControl }, { bypassWriteCap }),
      DB_CUSTOMERS: wrapD1WithGuard(c.env.DB_CUSTOMERS, { ...c.env, DB_CONTROL: rawControl }, { bypassWriteCap }),
      DB_CATALOG: wrapD1WithGuard(c.env.DB_CATALOG, { ...c.env, DB_CONTROL: rawControl }, { bypassWriteCap }),
      DB_ORDERS: wrapD1WithGuard(c.env.DB_ORDERS, { ...c.env, DB_CONTROL: rawControl }, { bypassWriteCap }),
      DB_INVENTORY: wrapD1WithGuard(c.env.DB_INVENTORY, { ...c.env, DB_CONTROL: rawControl }, { bypassWriteCap }),
      DB_ANALYTICS: wrapD1WithGuard(c.env.DB_ANALYTICS, { ...c.env, DB_CONTROL: rawControl }, { bypassWriteCap }),
    };

    await next();
    if (suggestedWorkerHeader) {
      c.header('X-VKSHOP-Active-Worker', suggestedWorkerHeader);
    }
    c.header('X-VKSHOP-Node-Requests', String(countersNow.workersRequestsToday));

    const isMutation = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(c.req.method);
    const hasAuthHdr = Boolean(c.req.header('Authorization') || extractBearerOrCookie(c.req.raw));

    // Populate or invalidate ultra-fast Public GET Micro-Cache + Edge Cache cleanly
    const edgeCache = getEdgeCache();
    if (isMutation && c.res.status < 400) {
      invalidatePublicResponseCache(rawControl);
      if (edgeCache) {
        const purgePaths = [
          '/api/v1/storefront/bootstrap',
          '/api/v1/categories',
          '/api/v1/products',
          '/api/v1/stores',
          '/api/v1/site-features',
          '/api/v1/payments/methods',
        ];
        void Promise.all(purgePaths.map((p) => edgeCache.delete(new Request(`https://vkshop-edge.internal${p}`)).catch(() => {})));
      }
    } else if (
      c.res.status === 200 &&
      isPublicCacheableGet(c.req.method, c.req.path, hasAuthHdr) &&
      (c.res.headers.get('content-type') || '').includes('application/json')
    ) {
      try {
        const cloned = c.res.clone();
        const bodyText = await cloned.text();
        const cacheKey = `${c.req.path}${new URL(c.req.url).search}`;
        const contentType = c.res.headers.get('content-type') || 'application/json; charset=utf-8';
        const cacheControl = c.res.headers.get('cache-control') || 'public, max-age=45, s-maxage=120, stale-while-revalidate=300';
        let bucket = PUBLIC_GET_CACHE.get(rawControl);
        if (!bucket) {
          bucket = new Map();
          PUBLIC_GET_CACHE.set(rawControl, bucket);
        }
        if (bucket.size > 80) bucket.clear();
        bucket.set(cacheKey, {
          body: bodyText,
          contentType,
          cacheControl,
          cachedAt: Date.now(),
        });
        if (edgeCache && !c.req.path.startsWith('/api/v1/cluster/route')) {
          void edgeCache
            .put(
              new Request(`https://vkshop-edge.internal${cacheKey}`),
              new Response(bodyText, {
                headers: {
                  'Content-Type': contentType,
                  'Cache-Control': 'public, max-age=60',
                },
              })
            )
            .catch(() => {});
        }
      } catch {
        // non-fatal cache store skip
      }
    }

    const bgList: Promise<unknown>[] = [
      flushCountersToR2({ ...c.env, DB_CONTROL: rawControl }),
      maybeSelfAnnounceAndHeartbeat({ ...c.env, DB_CONTROL: rawControl }, reqOrigin),
    ];
    if (isMutation && !c.req.path.startsWith('/api/v1/cluster/') && c.res.status < 400) {
      bgList.push(
        replicateDomainMutationsInBackground({ ...c.env, DB_CONTROL: rawControl }, c.req.method, c.req.path).catch(() => {})
      );
    }
    const bgTasks = Promise.all(bgList);
    try {
      c.executionCtx.waitUntil(bgTasks);
    } catch {
      await bgTasks;
    }
  });

  // Rate limiting on sensitive mutating auth endpoints (passive /auth/me & /bootstrap-status checks excluded)
  app.use('/api/v1/auth/*', async (c, next) => {
    if (
      c.req.method === 'GET' &&
      (c.req.path === '/api/v1/auth/me' || c.req.path === '/api/v1/auth/staff/bootstrap-status')
    ) {
      await next();
      return;
    }
    const ip = c.req.header('CF-Connecting-IP') ?? 'local';
    const allowed = await checkRateLimit(`auth:${ip}`, 60, 60);
    if (!allowed) {
      throw new AppError('Too many authentication requests. Please slow down.', 429, 'RATE_LIMITED');
    }
    await next();
  });

  // Session Hydration Middleware (skips DB & crypto completely when no token is attached!)
  app.use('/api/v1/*', async (c, next) => {
    const token = extractBearerOrCookie(c.req.raw);
    if (token) {
      const secret = await resolveSessionSecret(c.env);
      const claims = secret ? await verifySessionToken(token, secret) : null;
      if (claims) {
        const tokenHash = await sha256Hex(token);
        if (claims.kind === 'staff') {
          const row = await c.env.DB_CONTROL.prepare(
            'SELECT id FROM admin_sessions WHERE id = ? AND token_hash = ? AND revoked_at IS NULL AND expires_at > ?'
          )
            .bind(claims.sid, tokenHash, new Date().toISOString())
            .first();
          if (row) c.set('session', claims);
        } else if (claims.kind === 'seller' || claims.kind === 'verifier') {
          const row = await c.env.DB_CONTROL.prepare(
            'SELECT id FROM portal_sessions WHERE id = ? AND token_hash = ? AND revoked_at IS NULL AND expires_at > ?'
          )
            .bind(claims.sid, tokenHash, new Date().toISOString())
            .first();
          if (row) c.set('session', claims);
        } else {
          const row = await c.env.DB_CUSTOMERS.prepare(
            'SELECT id FROM customer_sessions WHERE id = ? AND token_hash = ? AND revoked_at IS NULL AND expires_at > ?'
          )
            .bind(claims.sid, tokenHash, new Date().toISOString())
            .first();
          if (row) c.set('session', claims);
        }
      }
    }
    const session = c.get('session');
    if (session?.mustChangePassword) {
      const p = c.req.path;
      const allowedWhileTemp =
        p === '/api/v1/auth/me' ||
        p === '/api/v1/auth/logout' ||
        p === '/api/v1/auth/unified-login' ||
        p === '/api/v1/auth/login' ||
        p === '/api/v1/auth/password-reset/request' ||
        p === '/api/v1/auth/force-change-password' ||
        p === '/api/v1/auth/staff/bootstrap-status' ||
        p === '/api/v1/health' ||
        p.startsWith('/api/v1/cluster/');
      if (!allowedWhileTemp) {
        throw new AppError(
          'Password change required before continuing. Please set your new password.',
          403,
          'PASSWORD_CHANGE_REQUIRED'
        );
      }
    }
    await next();
  });

  // Health & Shard Check
  app.get('/api/v1/health', async (c) => {
    const checks = await Promise.all([
      c.env.DB_CONTROL.prepare('SELECT 1 AS ok').first(),
      c.env.DB_CUSTOMERS.prepare('SELECT 1 AS ok').first(),
      c.env.DB_CATALOG.prepare('SELECT 1 AS ok').first(),
      c.env.DB_ORDERS.prepare('SELECT 1 AS ok').first(),
      c.env.DB_INVENTORY.prepare('SELECT 1 AS ok').first(),
      c.env.DB_ANALYTICS.prepare('SELECT 1 AS ok').first(),
    ]);
    return c.json(
      okEnvelope(
        {
          service: 'vkshop-gateway',
          currency: 'INR',
          timezone: 'Asia/Kolkata',
          shardsHealthy: checks.every(Boolean),
        },
        c.get('requestId')
      )
    );
  });

  // Super Admin: Analytics, Staff RBAC, Audit Logs, Coupons, Backups
  app.get('/api/v1/analytics/overview', async (c) => {
    const session = c.get('session');
    if (!session || (session.role !== 'super_admin' && session.role !== 'admin')) {
      throw new AppError('Admin privileges required.', 403, 'FORBIDDEN');
    }
    const [orderStats, customerCount, productCount, storageStats, pendingVerifs] = await Promise.all([
      c.env.DB_ORDERS.prepare(
        `SELECT COUNT(*) AS total_orders,
                COALESCE(SUM(CASE WHEN payment_status = 'PAID' THEN total_paise ELSE 0 END), 0) AS paid_revenue_paise,
                SUM(CASE WHEN payment_status = 'PENDING_VERIFICATION' THEN 1 ELSE 0 END) AS awaiting_verification
         FROM orders`
      ).first(),
      c.env.DB_CUSTOMERS.prepare('SELECT COUNT(*) AS count FROM customers').first<{ count: number }>(),
      c.env.DB_CATALOG.prepare('SELECT COUNT(*) AS count FROM products WHERE is_active = 1').first<{ count: number }>(),
      c.env.DB_CONTROL.prepare(
        'SELECT COALESCE(SUM(used_bytes), 0) AS used_bytes, COALESCE(SUM(max_capacity_bytes), 0) AS capacity_bytes FROM storage_buckets'
      ).first(),
      c.env.DB_ORDERS.prepare(
        "SELECT COUNT(*) AS count FROM payment_verifications WHERE verification_status = 'PENDING'"
      ).first<{ count: number }>(),
    ]);
    return c.json(
      okEnvelope(
        {
          orders: orderStats,
          customers: customerCount?.count ?? 0,
          activeProducts: productCount?.count ?? 0,
          storage: storageStats,
          pendingVerifications: pendingVerifs?.count ?? 0,
        },
        c.get('requestId')
      )
    );
  });

  app.get('/api/v1/admin/staff', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'super_admin') throw new AppError('Super Admin required.', 403, 'FORBIDDEN');
    const res = await c.env.DB_CONTROL.prepare(
      'SELECT id, name, email, role_code, mfa_enabled, is_active, last_login_at, created_at FROM admin_users ORDER BY created_at DESC'
    ).all();
    return c.json(okEnvelope({ staff: res.results ?? [] }, c.get('requestId')));
  });

  app.post('/api/v1/admin/staff', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'super_admin') throw new AppError('Super Admin required.', 403, 'FORBIDDEN');
    const body = adminCreateSchema.parse(await c.req.json());
    const id = `adm_${crypto.randomUUID()}`;
    const { hash, salt } = await hashPassword(body.password);
    await c.env.DB_CONTROL.prepare(
      `INSERT INTO admin_users (id, name, email, role_code, password_hash, password_salt)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(id, body.name, body.email, body.roleCode, hash, salt)
      .run();
    await c.env.DB_CONTROL.prepare(
      `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json)
       VALUES (?, ?, ?, 'STAFF_CREATED', 'admin_user', ?, ?)`
    )
      .bind(`aud_${crypto.randomUUID()}`, session.sub, session.role, id, JSON.stringify({ role: body.roleCode }))
      .run();
    return c.json(okEnvelope({ id, name: body.name, email: body.email, roleCode: body.roleCode }, c.get('requestId')), 201);
  });

  app.get('/api/v1/admin/audit-logs', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'super_admin') throw new AppError('Super Admin required.', 403, 'FORBIDDEN');
    const res = await c.env.DB_CONTROL.prepare('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 100').all();
    return c.json(okEnvelope({ logs: res.results ?? [] }, c.get('requestId')));
  });

  app.get('/api/v1/admin/customers', async (c) => {
    const session = c.get('session');
    if (!session || (session.role !== 'super_admin' && session.role !== 'admin')) {
      throw new AppError('Forbidden.', 403, 'FORBIDDEN');
    }
    const res = await c.env.DB_CUSTOMERS.prepare(
      'SELECT id, full_name, email, phone, is_active, created_at FROM customers ORDER BY created_at DESC LIMIT 100'
    ).all();
    return c.json(okEnvelope({ customers: res.results ?? [] }, c.get('requestId')));
  });

  app.post('/api/v1/admin/coupons', async (c) => {
    const session = c.get('session');
    if (!session || (session.role !== 'super_admin' && session.role !== 'admin')) {
      throw new AppError('Forbidden.', 403, 'FORBIDDEN');
    }
    const body = (await c.req.json()) as {
      code: string;
      discountType: 'percent' | 'flat';
      discountValue: number;
      minOrderPaise?: number;
      maxDiscountPaise?: number;
    };
    const id = `cpn_${crypto.randomUUID()}`;
    await c.env.DB_ORDERS.prepare(
      `INSERT INTO coupons (id, code, discount_type, discount_value, min_order_paise, max_discount_paise)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(
        id,
        body.code.trim().toUpperCase(),
        body.discountType,
        body.discountValue,
        body.minOrderPaise ?? 0,
        body.maxDiscountPaise ?? 0
      )
      .run();
    return c.json(okEnvelope({ id, code: body.code.toUpperCase() }, c.get('requestId')), 201);
  });

  app.get('/api/v1/admin/backups', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'super_admin') throw new AppError('Forbidden.', 403, 'FORBIDDEN');
    const res = await c.env.DB_CONTROL.prepare('SELECT * FROM backup_records ORDER BY created_at DESC LIMIT 50').all();
    return c.json(okEnvelope({ backups: res.results ?? [] }, c.get('requestId')));
  });

  app.post('/api/v1/admin/backups/export', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'super_admin') throw new AppError('Forbidden.', 403, 'FORBIDDEN');
    const snap = await exportShardSnapshot(c.env.DB_CATALOG, 'catalog', ['categories', 'products']);
    const id = `bkp_${crypto.randomUUID()}`;
    const key = `backups/catalog/${id}.json`;
    const bytes = new TextEncoder().encode(JSON.stringify(snap));
    if (c.env.R2_PRIMARY) {
      await c.env.R2_PRIMARY.put(key, bytes, { httpMetadata: { contentType: 'application/json' } });
    }
    await c.env.DB_CONTROL.prepare(
      `INSERT INTO backup_records (id, shard_domain, bucket_id, object_key, checksum_sha256, size_bytes, restore_verified, status)
       VALUES (?, 'catalog', 'primary', ?, ?, ?, 0, 'CREATED')`
    )
      .bind(id, key, snap.checksumSha256, bytes.byteLength)
      .run();
    return c.json(okEnvelope({ backupId: id, checksumSha256: snap.checksumSha256, sizeBytes: bytes.byteLength }, c.get('requestId')), 201);
  });

  // Super Admin $0 Free-Tier Rules, Live Metering & R2 Catalog Snapshot Controls
  app.get('/api/v1/admin/free-tier-status', async (c) => {
    const session = c.get('session');
    if (!session || (session.role !== 'super_admin' && session.role !== 'admin')) {
      throw new AppError('Admin privileges required.', 403, 'FORBIDDEN');
    }
    const [rules, r2Totals, catalogInfo] = await Promise.all([
      getFreeTierRules(c.env),
      c.env.DB_CONTROL.prepare(
        'SELECT COALESCE(SUM(used_bytes), 0) AS used_bytes, COALESCE(SUM(reserved_bytes), 0) AS reserved_bytes, COUNT(*) AS bucket_count FROM storage_buckets'
      ).first<{ used_bytes: number; reserved_bytes: number; bucket_count: number }>(),
      loadCatalogSnapshot(c.env),
    ]);
    await flushCountersToR2(c.env, true);

    return c.json(
      okEnvelope(
        {
          totalProjectCostUsd: 0,
          officialFreeLimits: OFFICIAL_CLOUDFLARE_FREE_LIMITS,
          rules,
          counters: getFreeTierCountersSnapshot(c.env),
          r2Storage: r2Totals,
          r2CatalogSnapshot: {
            servedFrom: catalogInfo.servedFrom,
            generatedAt: catalogInfo.snapshot.generatedAt,
            productCount: catalogInfo.snapshot.products.length,
            categoryCount: catalogInfo.snapshot.categories.length,
          },
        },
        c.get('requestId')
      )
    );
  });

  app.put('/api/v1/admin/free-tier-rules', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'super_admin') {
      throw new AppError('Only Super Admin can update $0 free-tier caps.', 403, 'FORBIDDEN');
    }
    const patch = (await c.req.json()) as Record<string, unknown>;
    const updated = await updateFreeTierRules(c.env, patch, session.sub);
    return c.json(okEnvelope({ rules: updated }, c.get('requestId')));
  });

  app.post('/api/v1/admin/catalog/sync-r2', async (c) => {
    const session = c.get('session');
    if (!session || (session.role !== 'super_admin' && session.role !== 'admin')) {
      throw new AppError('Admin privileges required.', 403, 'FORBIDDEN');
    }
    const snapshot = await syncCatalogToR2Snapshot(c.env);
    return c.json(
      okEnvelope(
        {
          synced: true,
          generatedAt: snapshot.generatedAt,
          productCount: snapshot.products.length,
        },
        c.get('requestId')
      )
    );
  });

  // Single Bundled Admin Dashboard Endpoint (collapses 16 HTTP Worker requests into 1!)
  app.get('/api/v1/admin/dashboard-bundle', async (c) => {
    const session = c.get('session');
    if (!session || !['super_admin', 'admin', 'sub_admin'].includes(session.role)) {
      throw new AppError('Admin privileges required.', 403, 'FORBIDDEN');
    }
    const isSuper = session.role === 'super_admin';
    const whatsappStatus = encodeURIComponent(c.req.query('whatsappStatus') || 'ALL');
    const origin = new URL(c.req.url).origin;
    const subHeaders = new Headers();
    const authHdr = c.req.header('Authorization');
    const cookieHdr = c.req.header('Cookie');
    if (authHdr) subHeaders.set('Authorization', authHdr);
    if (cookieHdr) subHeaders.set('Cookie', cookieHdr);
    subHeaders.set('X-VKSHOP-Internal-Bundle', getIsolateBundleNonce());

    let execCtx: typeof c.executionCtx | undefined;
    try {
      execCtx = c.executionCtx;
    } catch {
      execCtx = undefined;
    }

    const callSub = async <T>(path: string, fallback: T): Promise<T> => {
      try {
        const res = await app.fetch(new Request(`${origin}${path}`, { headers: subHeaders }), c.env, execCtx);
        if (!res.ok) return fallback;
        const json = (await res.json()) as { ok?: boolean; data?: T };
        return json?.ok && json.data !== undefined ? json.data : fallback;
      } catch {
        return fallback;
      }
    };

    const [
      overview,
      categoriesRes,
      productsRes,
      inventoryRes,
      ordersRes,
      vkSummary,
      whatsappRes,
      notificationsRes,
      paymentConfigs,
      registry,
      infra,
      staffRes,
      auditRes,
      backupsRes,
      freeTier,
      firewall,
    ] = await Promise.all([
      callSub<Record<string, unknown> | null>('/api/v1/analytics/overview', null),
      callSub<{ categories: Array<Record<string, unknown>> }>('/api/v1/categories', { categories: [] }),
      callSub<{ items: Array<Record<string, unknown>> }>('/api/v1/products', { items: [] }),
      callSub<{ items: Array<Record<string, unknown>> }>('/api/v1/inventory', { items: [] }),
      callSub<{ orders: Array<Record<string, unknown>> }>('/api/v1/admin/orders', { orders: [] }),
      callSub<Record<string, unknown> | null>('/api/v1/admin/vkshop-summary', null),
      callSub<{ messages: Array<Record<string, unknown>> }>(`/api/v1/admin/whatsapp/messages?status=${whatsappStatus}`, { messages: [] }),
      callSub<{ notifications: Array<Record<string, unknown>> }>('/api/v1/admin/notifications', { notifications: [] }),
      callSub<Record<string, unknown> | null>('/api/v1/admin/payment-configs', null),
      isSuper ? callSub<Record<string, unknown> | null>('/api/v1/admin/storage/registry', null) : Promise.resolve(null),
      isSuper ? callSub<Record<string, unknown> | null>('/api/v1/admin/infra/overview', null) : Promise.resolve(null),
      isSuper ? callSub<{ staff: Array<Record<string, unknown>> }>('/api/v1/admin/staff', { staff: [] }) : Promise.resolve({ staff: [] }),
      isSuper ? callSub<{ logs: Array<Record<string, unknown>> }>('/api/v1/admin/audit-logs', { logs: [] }) : Promise.resolve({ logs: [] }),
      isSuper ? callSub<{ backups: Array<Record<string, unknown>> }>('/api/v1/admin/backups', { backups: [] }) : Promise.resolve({ backups: [] }),
      isSuper ? callSub<Record<string, unknown> | null>('/api/v1/admin/free-tier-status', null) : Promise.resolve(null),
      isSuper ? callSub<Record<string, unknown> | null>('/api/v1/admin/infra/firewall', null) : Promise.resolve(null),
    ]);

    return c.json(
      okEnvelope(
        {
          overview,
          categories: categoriesRes.categories ?? [],
          products: productsRes.items ?? [],
          inventory: inventoryRes.items ?? [],
          orders: ordersRes.orders ?? [],
          vkSummary,
          whatsappMessages: whatsappRes.messages ?? [],
          notifications: notificationsRes.notifications ?? [],
          paymentConfigs,
          registry,
          infra,
          staff: staffRes.staff ?? [],
          auditLogs: auditRes.logs ?? [],
          backups: backupsRes.backups ?? [],
          freeTier,
          firewall,
        },
        c.get('requestId')
      )
    );
  });

  // Mount domain service routers under /api/v1
  const v1 = new Hono<{ Bindings: VkshopEnv; Variables: GatewayVariables }>();
  v1.route('/', createAuthAndCustomerRoutes());
  v1.route('/', createCatalogRoutes());
  v1.route('/', createInventoryRoutes());
  v1.route('/', createStorageRoutes());
  v1.route('/', createOrderRoutes());
  v1.route('/', createPaymentRoutes());
  v1.route('/', createSellerRoutes());
  v1.route('/', createAdminRoutes());
  v1.route('/', createInfraRoutes());
  app.route('/api/v1', v1);

  // Authenticated WebSocket Real-Time Hub
  app.all('/ws/realtime', async (c) => {
    if (!c.env.REALTIME_HUB) {
      throw new AppError('RealtimeHub Durable Object not configured.', 503, 'REALTIME_UNAVAILABLE');
    }
    const id = c.env.REALTIME_HUB.idFromName('global-hub');
    return c.env.REALTIME_HUB.get(id).fetch(c.req.raw);
  });

  // Global Safe Error Handler (never leaks stack traces or internal DB details)
  app.onError((err, c) => {
    if (err instanceof AppError) {
      return c.json(errEnvelope(err.code, err.message, err.details, c.get('requestId')), err.status as 400);
    }
    if (err instanceof ZodError) {
      return c.json(
        errEnvelope('VALIDATION_ERROR', 'Input validation failed.', err.flatten(), c.get('requestId')),
        400
      );
    }
    const msg = err instanceof Error ? err.message : 'Unexpected server error.';
    if (/exceeded D1.*(?:row write|row read).*limit/i.test(msg)) {
      return c.json(
        errEnvelope(
          'FREE_TIER_D1_QUOTA_REACHED',
          'This node reached Cloudflare D1 free daily quota and will resume automatically after UTC midnight.',
          undefined,
          c.get('requestId')
        ),
        429
      );
    }
    recordMetric(c.env, 'observabilityEvent', 1);
    console.error('[VKSHOP_GATEWAY_ERROR]', msg, err);
    if (/UNIQUE constraint failed/i.test(msg)) {
      return c.json(errEnvelope('CONFLICT', 'Duplicate resource conflict.', undefined, c.get('requestId')), 409);
    }
    return c.json(errEnvelope('INTERNAL_ERROR', 'Internal server error.', undefined, c.get('requestId')), 500);
  });

  // Ensure unmatched /api/* routes always return JSON (never fall through to SPA/static ASSETS)
  app.all('/api/*', (c) =>
    c.json(errEnvelope('NOT_FOUND', `API route not found: ${c.req.path}`, undefined, c.get('requestId')), 404)
  );

  // Static Asset Delivery for Storefront (/), Admin (/admin), and Verifier (/verifier)
  app.all('*', async (c) => {
    if (c.env.ASSETS) {
      return c.env.ASSETS.fetch(c.req.raw);
    }
    return c.json(errEnvelope('NOT_FOUND', 'Route not found.'), 404);
  });

  return app;
}

const gatewayApp = createGatewayApp();
export { exportShardSnapshot, verifyAndRestoreSnapshot };

export default {
  fetch: gatewayApp.fetch,
  async scheduled(controller: ScheduledController, env: VkshopEnv, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        await ensureShardsInitialized(env);
        const pubUrl = typeof env.NODE_PUBLIC_URL === 'string' ? env.NODE_PUBLIC_URL.trim().replace(/\/+$/, '') : '';
        const hubUrl = typeof env.CLUSTER_HUB_URL === 'string' ? env.CLUSTER_HUB_URL.trim().replace(/\/+$/, '') : '';
        const isPeer = Boolean(hubUrl && pubUrl && hubUrl !== pubUrl);
        await maybeSelfAnnounceAndHeartbeat(env, pubUrl);
        if (!isPeer) {
          const sixHoursAgoIso = new Date(Date.now() - 6 * 3600_000).toISOString();
          await runBidirectionalClusterSync(env, { sinceIso: sixHoursAgoIso }).catch(() => {});
          if (!controller?.cron || controller.cron === '0 3 * * 1') {
            await dispatchWeeklySellerSalesWhatsApp(env);
          }
        }
      })()
    );
  },
};
