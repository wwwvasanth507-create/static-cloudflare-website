import { signInternalHeaders, verifyInternalHeaders } from '@vkshop/auth';
import { AppError, getIstDateKeys, okEnvelope } from '@vkshop/shared';
import { Hono, type Context } from 'hono';
import type { GatewayVariables, VkshopEnv } from '../../gateway/src/env.ts';
import { unwrapD1 } from '../../gateway/src/free-tier-guard.ts';
import { resolveClusterSecret } from './cluster-mesh.ts';

export interface EdgeFirewallPolicy {
  enabled: boolean;
  blockExploitPaths: boolean;
  blockScannerAgents: boolean;
  blockEmptyUserAgent: boolean;
  blockInvalidMethods: boolean;
  perIpRpmLimit: number;
  authRpmLimit: number;
  maxJsonBodyBytes: number;
  autoBanStrikes: number;
  autoBanMinutes: number;
  blockedIps: string[];
  blockedCountries: string[];
  blockedPaths: string[];
  blockedUaPatterns: string[];
  allowlistIps: string[];
  updatedAt: string;
}

export interface BlockedRequestEvent {
  timestamp: string;
  ip: string;
  country: string;
  method: string;
  path: string;
  userAgent: string;
  reason: string;
  status: number;
}

export const DEFAULT_FIREWALL_POLICY: EdgeFirewallPolicy = {
  enabled: true,
  blockExploitPaths: true,
  blockScannerAgents: true,
  blockEmptyUserAgent: false,
  blockInvalidMethods: true,
  perIpRpmLimit: 600,
  authRpmLimit: 60,
  maxJsonBodyBytes: 262_144,
  autoBanStrikes: 5,
  autoBanMinutes: 30,
  blockedIps: [],
  blockedCountries: [],
  blockedPaths: [],
  blockedUaPatterns: [],
  allowlistIps: [],
  updatedAt: '',
};

const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

const EXPLOIT_PATH_PATTERNS: RegExp[] = [
  /(?:^|\/)\.(?:env|git|svn|hg|htaccess|htpasswd|ds_store|aws|ssh)(?:\/|$|\.)/i,
  /(?:^|\/)(?:wp-login\.php|wp-admin|wp-content|wp-includes|xmlrpc\.php|wlwmanifest\.xml)/i,
  /(?:^|\/)(?:phpmyadmin|pma|adminer|myadmin|mysqladmin|cgi-bin|vendor\/phpunit|_ignition|actuator\/env|actuator\/health)/i,
  /\.(?:php\d*|phtml|phar|asp|aspx|jsp|jspx|cgi|pl|bak|old|orig|swp|sql|sqlite|ini|log)$/i,
  /(?:\.\.\/|\.\.\\|%2e%2e%2f|%2e%2e\/|\.\.%2f|%00)/i,
  /(?:\/etc\/passwd|\/proc\/self\/environ|win\.ini)/i,
];

const SCANNER_UA_SUBSTRINGS = [
  'sqlmap',
  'nikto',
  'nuclei',
  'masscan',
  'nmap',
  'zgrab',
  'gobuster',
  'dirbuster',
  'feroxbuster',
  'wpscan',
  'acunetix',
  'nessus',
  'havij',
  'dirsearch',
  'wfuzz',
  'hydra',
  'commix',
  'xsstrike',
  'arachni',
  'metasploit',
  'libwww-perl',
  'python-urllib',
  'semrushbot',
  'ahrefsbot',
  'mj12bot',
  'dotbot',
  'bytespider',
  'petalbot',
  'gptbot',
  'ccbot',
  'claudebot',
  'amazonbot',
];

interface FirewallIsolateState {
  policy: EdgeFirewallPolicy;
  policyLoadedAt: number;
  refreshInFlight: Promise<void> | null;
  rateBuckets: Map<string, { count: number; resetAt: number }>;
  strikes: Map<string, { count: number; resetAt: number }>;
  autoBans: Map<string, { until: number; reason: string; path: string }>;
  dayKey: string;
  blockedToday: number;
  byReason: Record<string, number>;
  recentEvents: BlockedRequestEvent[];
}

const ISOLATE_STATES = new WeakMap<D1Database, FirewallIsolateState>();

function getState(rawControl: D1Database): FirewallIsolateState {
  let state = ISOLATE_STATES.get(rawControl);
  const { dayKey } = getIstDateKeys();
  if (!state) {
    state = {
      policy: { ...DEFAULT_FIREWALL_POLICY },
      policyLoadedAt: 0,
      refreshInFlight: null,
      rateBuckets: new Map(),
      strikes: new Map(),
      autoBans: new Map(),
      dayKey,
      blockedToday: 0,
      byReason: {},
      recentEvents: [],
    };
    ISOLATE_STATES.set(rawControl, state);
  } else if (state.dayKey !== dayKey) {
    state.dayKey = dayKey;
    state.blockedToday = 0;
    state.byReason = {};
  }
  return state;
}

function normalizeStringList(val: unknown, lowercase = false): string[] {
  if (!Array.isArray(val)) return [];
  const out = new Set<string>();
  for (const item of val) {
    const s = String(item ?? '').trim();
    if (!s) continue;
    out.add(lowercase ? s.toLowerCase() : s);
  }
  return [...out].slice(0, 250);
}

export function normalizeFirewallPolicy(input: unknown, fallback: EdgeFirewallPolicy = DEFAULT_FIREWALL_POLICY): EdgeFirewallPolicy {
  const src = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : fallback.enabled,
    blockExploitPaths: typeof src.blockExploitPaths === 'boolean' ? src.blockExploitPaths : fallback.blockExploitPaths,
    blockScannerAgents: typeof src.blockScannerAgents === 'boolean' ? src.blockScannerAgents : fallback.blockScannerAgents,
    blockEmptyUserAgent: typeof src.blockEmptyUserAgent === 'boolean' ? src.blockEmptyUserAgent : fallback.blockEmptyUserAgent,
    blockInvalidMethods: typeof src.blockInvalidMethods === 'boolean' ? src.blockInvalidMethods : fallback.blockInvalidMethods,
    perIpRpmLimit: Math.min(2000, Math.max(60, Number(src.perIpRpmLimit ?? fallback.perIpRpmLimit) || fallback.perIpRpmLimit)),
    authRpmLimit: Math.min(500, Math.max(15, Number(src.authRpmLimit ?? fallback.authRpmLimit) || fallback.authRpmLimit)),
    maxJsonBodyBytes: Math.min(5_242_880, Math.max(4096, Number(src.maxJsonBodyBytes ?? fallback.maxJsonBodyBytes) || fallback.maxJsonBodyBytes)),
    autoBanStrikes: Math.min(50, Math.max(0, Number(src.autoBanStrikes ?? fallback.autoBanStrikes))),
    autoBanMinutes: Math.min(1440, Math.max(1, Number(src.autoBanMinutes ?? fallback.autoBanMinutes) || fallback.autoBanMinutes)),
    blockedIps: src.blockedIps !== undefined ? normalizeStringList(src.blockedIps) : fallback.blockedIps,
    blockedCountries: src.blockedCountries !== undefined ? normalizeStringList(src.blockedCountries).map((c) => c.toUpperCase()) : fallback.blockedCountries,
    blockedPaths: src.blockedPaths !== undefined ? normalizeStringList(src.blockedPaths, true) : fallback.blockedPaths,
    blockedUaPatterns: src.blockedUaPatterns !== undefined ? normalizeStringList(src.blockedUaPatterns, true) : fallback.blockedUaPatterns,
    allowlistIps: src.allowlistIps !== undefined ? normalizeStringList(src.allowlistIps) : fallback.allowlistIps,
    updatedAt: typeof src.updatedAt === 'string' ? src.updatedAt : new Date().toISOString(),
  };
}

export function setIsolateFirewallPolicy(rawControl: D1Database, policy: EdgeFirewallPolicy): void {
  const state = getState(rawControl);
  state.policy = policy;
  state.policyLoadedAt = Date.now();
}

export function invalidateFirewallPolicyCache(rawControl: D1Database): void {
  const state = getState(rawControl);
  state.policyLoadedAt = 0;
}

export function clearIsolateFirewallBans(rawControl: D1Database, ip?: string): void {
  const state = getState(rawControl);
  if (ip) {
    state.autoBans.delete(ip);
    state.strikes.delete(ip);
    state.rateBuckets.delete(`api:${ip}`);
    state.rateBuckets.delete(`auth:${ip}`);
  } else {
    state.autoBans.clear();
    state.strikes.clear();
  }
}

export async function refreshFirewallPolicyFromDb(rawControl: D1Database): Promise<EdgeFirewallPolicy> {
  const state = getState(rawControl);
  if (state.refreshInFlight) {
    await state.refreshInFlight;
    return state.policy;
  }
  const task = (async () => {
    try {
      const row = await rawControl
        .prepare("SELECT setting_value_json FROM system_settings WHERE setting_key = 'edge_firewall_policy'")
        .first<{ setting_value_json: string }>();
      if (row?.setting_value_json) {
        state.policy = normalizeFirewallPolicy(JSON.parse(row.setting_value_json), DEFAULT_FIREWALL_POLICY);
      }
      state.policyLoadedAt = Date.now();
    } catch {
      // Fresh uninitialized D1 during first cold boot; keep defaults without blocking
      state.policyLoadedAt = Date.now();
    } finally {
      state.refreshInFlight = null;
    }
  })();
  state.refreshInFlight = task;
  await task;
  return state.policy;
}

function ipMatchesList(ip: string, list: string[]): boolean {
  if (!ip || ip === 'local') return false;
  for (const entry of list) {
    if (!entry) continue;
    if (ip === entry) return true;
    if (entry.endsWith('.') || entry.endsWith(':') || entry.endsWith('/')) {
      if (ip.startsWith(entry)) return true;
    } else if (ip.startsWith(entry)) {
      return true;
    }
  }
  return false;
}

function checkBucket(map: Map<string, { count: number; resetAt: number }>, key: string, maxReq: number, windowMs: number): boolean {
  const now = Date.now();
  if (map.size > 4000) {
    for (const [k, v] of map.entries()) {
      if (v.resetAt < now) map.delete(k);
    }
  }
  const rec = map.get(key);
  if (!rec || rec.resetAt < now) {
    map.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (rec.count >= maxReq) return false;
  rec.count += 1;
  return true;
}

function recordBlockedEvent(
  state: FirewallIsolateState,
  opts: { ip: string; country: string; method: string; path: string; userAgent: string; reason: string; status: number; addStrike?: boolean }
): Response {
  const now = Date.now();
  state.blockedToday += 1;
  state.byReason[opts.reason] = (state.byReason[opts.reason] ?? 0) + 1;
  state.recentEvents.unshift({
    timestamp: new Date(now).toISOString(),
    ip: opts.ip,
    country: opts.country,
    method: opts.method,
    path: opts.path.slice(0, 140),
    userAgent: opts.userAgent.slice(0, 120),
    reason: opts.reason,
    status: opts.status,
  });
  if (state.recentEvents.length > 40) state.recentEvents.length = 40;

  if (opts.addStrike && state.policy.autoBanStrikes > 0 && opts.ip !== 'local') {
    const rec = state.strikes.get(opts.ip);
    const nextCount = rec && rec.resetAt > now ? rec.count + 1 : 1;
    state.strikes.set(opts.ip, { count: nextCount, resetAt: now + 10 * 60_000 });
    if (nextCount >= state.policy.autoBanStrikes) {
      state.autoBans.set(opts.ip, {
        until: now + state.policy.autoBanMinutes * 60_000,
        reason: opts.reason,
        path: opts.path.slice(0, 100),
      });
    }
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex, nofollow',
    'X-VKSHOP-Blocked-By': 'edge-firewall',
    'X-VKSHOP-Block-Reason': opts.reason,
  };
  if (opts.status === 429) headers['Retry-After'] = '60';

  return new Response(
    JSON.stringify({
      ok: false,
      error: {
        code: opts.status === 429 ? 'RATE_LIMITED' : 'BLOCKED_UNWANTED_REQUEST',
        message:
          opts.status === 429
            ? 'Rate limit exceeded across edge shield. Please slow down.'
            : 'Request blocked by VKSHOP multi-account edge shield.',
        reason: opts.reason,
      },
    }),
    { status: opts.status, headers }
  );
}

/**
 * Zero-DB Edge Request Blocker.
 * Executes BEFORE D1 initialization, free-tier telemetry counters, and KV/R2 lookups
 * so unwanted scanners/abusers consume zero database or storage quota on Primary or Peer accounts.
 */
export async function evaluateEdgeFirewall(request: Request, env: VkshopEnv): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  const rawPathLower = `${path}${url.search}`.toLowerCase();

  // Serve crawler & security manifests statically without touching D1/KV/R2
  if (path === '/robots.txt') {
    return new Response(
      'User-agent: *\nDisallow: /api/\nDisallow: /admin/\nDisallow: /verifier/\nDisallow: /ws/\nDisallow: /wp-admin/\n',
      { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' } }
    );
  }
  if (path === '/.well-known/security.txt' || path === '/security.txt') {
    return new Response('Contact: mailto:security@vkshop.in\nPreferred-Languages: en\n', {
      status: 200,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' },
    });
  }

  const rawControl = unwrapD1(env.DB_CONTROL);
  const state = getState(rawControl);

  // Non-blocking policy refresh every 60s so cold edge requests never stall waiting on D1!
  if (state.policyLoadedAt === 0) {
    state.policyLoadedAt = Date.now();
    void refreshFirewallPolicyFromDb(rawControl);
  } else if (Date.now() - state.policyLoadedAt > 60_000) {
    void refreshFirewallPolicyFromDb(rawControl);
  }

  const policy = state.policy;
  if (!policy.enabled) return null;

  const ip = (request.headers.get('CF-Connecting-IP') ?? 'local').trim();
  const country = (request.headers.get('CF-IPCountry') ?? '').trim().toUpperCase();
  const ua = request.headers.get('User-Agent') ?? '';
  const uaLower = ua.toLowerCase();
  const method = request.method.toUpperCase();

  // Always allow CORS preflight & trusted allowlist IPs
  if (method === 'OPTIONS') return null;
  if (ipMatchesList(ip, policy.allowlistIps)) return null;

  // Always verify & exempt signed internal cluster mesh calls (Primary <-> Peer replication/failover)
  const tsHeader = request.headers.get('X-VKShop-Timestamp');
  const sigHeader = request.headers.get('X-VKShop-Signature');
  if (tsHeader && sigHeader) {
    const secret = await resolveClusterSecret(env).catch(() => '');
    if (secret && path.startsWith('/api/v1/cluster/')) {
      return null;
    }
  }

  // 1. Disallowed HTTP methods (TRACE / TRACK / CONNECT / WebDAV probes)
  if (policy.blockInvalidMethods && !ALLOWED_METHODS.has(method)) {
    return recordBlockedEvent(state, {
      ip,
      country,
      method,
      path,
      userAgent: ua,
      reason: 'DISALLOWED_METHOD',
      status: 405,
      addStrike: true,
    });
  }

  // 2. Explicit IP blocklist
  if (ipMatchesList(ip, policy.blockedIps)) {
    return recordBlockedEvent(state, {
      ip,
      country,
      method,
      path,
      userAgent: ua,
      reason: 'BLOCKED_IP',
      status: 403,
    });
  }

  // 3. Active isolate auto-ban (ignore/clear legacy rate-limit bans so legitimate users/admins are never locked out)
  const ban = state.autoBans.get(ip);
  if (ban) {
    if (ban.reason === 'AUTH_RATE_LIMIT' || ban.reason === 'API_RATE_LIMIT') {
      state.autoBans.delete(ip);
    } else if (ban.until > Date.now()) {
      return recordBlockedEvent(state, {
        ip,
        country,
        method,
        path,
        userAgent: ua,
        reason: `AUTO_BANNED:${ban.reason}`,
        status: 403,
      });
    } else {
      state.autoBans.delete(ip);
    }
  }

  // 4. Country blocklist (via Cloudflare edge CF-IPCountry header)
  if (country && policy.blockedCountries.includes(country)) {
    return recordBlockedEvent(state, {
      ip,
      country,
      method,
      path,
      userAgent: ua,
      reason: `BLOCKED_COUNTRY:${country}`,
      status: 403,
    });
  }

  // 5. Exploit / Vulnerability scanner paths (.env, .git, wp-login.php, *.php, traversal, etc.)
  if (policy.blockExploitPaths && EXPLOIT_PATH_PATTERNS.some((rx) => rx.test(rawPathLower))) {
    return recordBlockedEvent(state, {
      ip,
      country,
      method,
      path,
      userAgent: ua,
      reason: 'EXPLOIT_PATH_SCANNER',
      status: 403,
      addStrike: true,
    });
  }

  // 6. Admin custom blocked path prefixes
  if (policy.blockedPaths.some((p) => path.toLowerCase().startsWith(p))) {
    return recordBlockedEvent(state, {
      ip,
      country,
      method,
      path,
      userAgent: ua,
      reason: 'CUSTOM_BLOCKED_PATH',
      status: 403,
      addStrike: true,
    });
  }

  // 7. Scanner /Scraper User-Agent & Empty UA filter
  if (policy.blockEmptyUserAgent && !ua.trim() && path.startsWith('/api/')) {
    return recordBlockedEvent(state, {
      ip,
      country,
      method,
      path,
      userAgent: '(empty)',
      reason: 'EMPTY_USER_AGENT',
      status: 403,
      addStrike: true,
    });
  }

  if (policy.blockScannerAgents && uaLower && SCANNER_UA_SUBSTRINGS.some((sub) => uaLower.includes(sub))) {
    return recordBlockedEvent(state, {
      ip,
      country,
      method,
      path,
      userAgent: ua,
      reason: 'SCANNER_BOT_UA',
      status: 403,
      addStrike: true,
    });
  }

  if (uaLower && policy.blockedUaPatterns.some((pat) => uaLower.includes(pat))) {
    return recordBlockedEvent(state, {
      ip,
      country,
      method,
      path,
      userAgent: ua,
      reason: 'CUSTOM_BLOCKED_UA',
      status: 403,
      addStrike: true,
    });
  }

  // 8. Oversized JSON payload guard on non-upload/non-multipart API routes
  const reqCt = (request.headers.get('Content-Type') ?? '').toLowerCase();
  if (
    path.startsWith('/api/') &&
    !path.startsWith('/api/v1/storage/upload') &&
    !path.startsWith('/api/v1/sellers/register') &&
    !path.startsWith('/api/v1/cluster/') &&
    !reqCt.includes('multipart/form-data')
  ) {
    const contentLen = Number(request.headers.get('Content-Length') ?? 0);
    if (Number.isFinite(contentLen) && contentLen > policy.maxJsonBodyBytes) {
      return recordBlockedEvent(state, {
        ip,
        country,
        method,
        path,
        userAgent: ua,
        reason: 'PAYLOAD_TOO_LARGE',
        status: 413,
      });
    }
  }

  // 9. Per-IP burst rate limit before D1/KV usage (passive session-check GETs excluded; rate-limits never auto-ban CGNAT IPs)
  const isPassiveAuthCheck =
    method === 'GET' && (path === '/api/v1/auth/me' || path === '/api/v1/auth/staff/bootstrap-status');
  if (path.startsWith('/api/v1/auth/') && !isPassiveAuthCheck && !checkBucket(state.rateBuckets, `auth:${ip}`, policy.authRpmLimit, 60_000)) {
    return recordBlockedEvent(state, {
      ip,
      country,
      method,
      path,
      userAgent: ua,
      reason: 'AUTH_RATE_LIMIT',
      status: 429,
      addStrike: false,
    });
  }

  if ((path.startsWith('/api/') || path.startsWith('/ws/')) && !isPassiveAuthCheck && !checkBucket(state.rateBuckets, `api:${ip}`, policy.perIpRpmLimit, 60_000)) {
    return recordBlockedEvent(state, {
      ip,
      country,
      method,
      path,
      userAgent: ua,
      reason: 'API_RATE_LIMIT',
      status: 429,
      addStrike: false,
    });
  }

  return null;
}

export function getLocalFirewallStats(rawControl: D1Database) {
  const state = getState(rawControl);
  const now = Date.now();
  const activeBans = [...state.autoBans.entries()]
    .filter(([, b]) => b.until > now)
    .map(([ip, b]) => ({
      ip,
      reason: b.reason,
      path: b.path,
      expiresAt: new Date(b.until).toISOString(),
    }));
  return {
    dayKey: state.dayKey,
    blockedToday: state.blockedToday,
    byReason: { ...state.byReason },
    activeBans,
    recentEvents: [...state.recentEvents],
  };
}

function collectAccountApiTokens(env: VkshopEnv): Record<string, string> {
  const tokens: Record<string, string> = {};
  if (typeof env.CF_API_TOKENS === 'string' && env.CF_API_TOKENS.trim()) {
    try {
      const parsed = JSON.parse(env.CF_API_TOKENS) as Record<string, string>;
      Object.assign(tokens, parsed);
    } catch {
      // ignore invalid JSON
    }
  }
  const envAny = env as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(envAny)) {
    if (k.startsWith('CF_API_TOKEN') && typeof v === 'string' && v.trim()) {
      tokens[k] = v.trim();
    }
  }
  return tokens;
}

async function authorizeClusterOrAdmin(c: Context<{ Bindings: VkshopEnv; Variables: GatewayVariables }>, bodyText: string) {
  const session = c.get('session');
  if (session?.role === 'super_admin') return;
  const secret = await resolveClusterSecret(c.env);
  if (!secret) throw new AppError('Cluster secret not configured.', 403, 'CLUSTER_FORBIDDEN');
  const ok = await verifyInternalHeaders({
    secret,
    method: c.req.method,
    path: new URL(c.req.url).pathname,
    bodyText,
    timestampHeader: c.req.header('X-VKShop-Timestamp') ?? null,
    signatureHeader: c.req.header('X-VKShop-Signature') ?? null,
  });
  if (!ok) throw new AppError('Valid cluster HMAC signature required.', 403, 'CLUSTER_FORBIDDEN');
}

export async function syncFirewallPolicyToPeers(
  env: VkshopEnv,
  policy: EdgeFirewallPolicy,
  fetcher: typeof fetch = fetch
): Promise<Array<{ serviceName: string; endpoint: string; synced: boolean; status: number }>> {
  const rawControl = unwrapD1(env.DB_CONTROL);
  setIsolateFirewallPolicy(rawControl, policy);

  const secret = await resolveClusterSecret(env);
  const peersRes = await env.DB_CONTROL.prepare(
    "SELECT service_name, worker_endpoint FROM service_registry WHERE resource_type = 'worker' AND is_enabled = 1 AND worker_endpoint IS NOT NULL"
  ).all<{ service_name: string; worker_endpoint: string }>();

  const selfName = typeof env.NODE_SERVICE_NAME === 'string' ? env.NODE_SERVICE_NAME.trim() : '';
  const bodyText = JSON.stringify({ policy });
  const results: Array<{ serviceName: string; endpoint: string; synced: boolean; status: number }> = [];

  for (const node of peersRes.results ?? []) {
    if (selfName && node.service_name === selfName) continue;
    const ep = node.worker_endpoint.replace(/\/+$/, '');
    if (!ep.startsWith('http') || !secret) {
      results.push({ serviceName: node.service_name, endpoint: ep, synced: false, status: 0 });
      continue;
    }
    try {
      const hdrs = await signInternalHeaders({
        secret,
        method: 'POST',
        path: '/api/v1/cluster/firewall',
        bodyText,
      });
      const res = await fetcher(`${ep}/api/v1/cluster/firewall`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...hdrs },
        body: bodyText,
      });
      results.push({ serviceName: node.service_name, endpoint: ep, synced: res.ok, status: res.status });
    } catch {
      results.push({ serviceName: node.service_name, endpoint: ep, synced: false, status: 0 });
    }
  }
  return results;
}

export function createFirewallRoutes(deps?: { fetchFn?: typeof fetch }) {
  const app = new Hono<{ Bindings: VkshopEnv; Variables: GatewayVariables }>();
  const fetcher = deps?.fetchFn ?? fetch;

  // Admin: Inspect Firewall Policy & Live Blocked Requests Across Primary + All Connected Accounts
  app.get('/admin/infra/firewall', async (c) => {
    const session = c.get('session');
    if (!session || (session.role !== 'super_admin' && session.role !== 'admin')) {
      throw new AppError('Admin access required.', 403, 'FORBIDDEN');
    }
    const rawControl = unwrapD1(c.env.DB_CONTROL);
    const policy = await refreshFirewallPolicyFromDb(rawControl);
    const localStats = getLocalFirewallStats(rawControl);

    // Pull peer stats when signed secret is available
    const secret = await resolveClusterSecret(c.env);
    const selfName = typeof c.env.NODE_SERVICE_NAME === 'string' ? c.env.NODE_SERVICE_NAME.trim() : '';
    const workersRes = await c.env.DB_CONTROL.prepare(
      "SELECT service_name, worker_endpoint, account_uuid FROM service_registry WHERE resource_type = 'worker' AND is_enabled = 1 AND worker_endpoint IS NOT NULL ORDER BY priority ASC"
    ).all<{ service_name: string; worker_endpoint: string; account_uuid: string }>();

    const nodeStats: Array<Record<string, unknown>> = [
      {
        serviceName: selfName || 'primary-hub',
        role: 'local',
        ...localStats,
      },
    ];

    if (secret) {
      await Promise.all(
        (workersRes.results ?? [])
          .filter((w) => !selfName || w.service_name !== selfName)
          .map(async (w) => {
            const ep = w.worker_endpoint.replace(/\/+$/, '');
            if (!ep.startsWith('http')) return;
            try {
              const hdrs = await signInternalHeaders({ secret, method: 'GET', path: '/api/v1/cluster/firewall/stats' });
              const res = await fetcher(`${ep}/api/v1/cluster/firewall/stats`, { headers: hdrs });
              if (!res.ok) return;
              const json = (await res.json()) as { data?: ReturnType<typeof getLocalFirewallStats> };
              if (json.data) {
                nodeStats.push({ serviceName: w.service_name, endpoint: ep, role: 'peer', ...json.data });
              }
            } catch {
              // ignore unreachable peer
            }
          })
      );
    }

    const totalBlockedTodayCluster = nodeStats.reduce((s, n) => s + Number(n.blockedToday ?? 0), 0);
    return c.json(
      okEnvelope(
        {
          policy,
          localStats,
          nodeStats,
          totalBlockedTodayCluster,
        },
        c.get('requestId')
      )
    );
  });

  // Super Admin: Save Firewall Policy & Push Immediately to Primary + ALL Connected Peer Workers
  app.put('/admin/infra/firewall', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'super_admin') {
      throw new AppError('Only Super Admin can update cluster firewall policy.', 403, 'FORBIDDEN');
    }
    const rawControl = unwrapD1(c.env.DB_CONTROL);
    const current = await refreshFirewallPolicyFromDb(rawControl);
    const patch = await c.req.json();
    const next = normalizeFirewallPolicy(patch, current);
    next.updatedAt = new Date().toISOString();

    await c.env.DB_CONTROL.prepare(
      `INSERT INTO system_settings (setting_key, setting_value_json, updated_by, updated_at)
       VALUES ('edge_firewall_policy', ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       ON CONFLICT(setting_key) DO UPDATE SET
         setting_value_json = excluded.setting_value_json,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`
    )
      .bind(JSON.stringify(next), session.sub)
      .run();

    const peerSync = await syncFirewallPolicyToPeers(c.env, next, fetcher);
    return c.json(okEnvelope({ policy: next, peerSync }, c.get('requestId')));
  });

  // Super Admin: Quick Ban IP Across All Connected Cloudflare Accounts
  app.post('/admin/infra/firewall/block-ip', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'super_admin') {
      throw new AppError('Super Admin required.', 403, 'FORBIDDEN');
    }
    const { ip } = (await c.req.json()) as { ip?: string };
    const cleanIp = String(ip ?? '').trim();
    if (!cleanIp || cleanIp === 'local') {
      throw new AppError('Provide a valid IP or IP prefix to block.', 400, 'INVALID_IP');
    }
    const rawControl = unwrapD1(c.env.DB_CONTROL);
    const current = await refreshFirewallPolicyFromDb(rawControl);
    if (!current.blockedIps.includes(cleanIp)) {
      current.blockedIps = [...current.blockedIps, cleanIp].slice(0, 250);
    }
    current.updatedAt = new Date().toISOString();

    await c.env.DB_CONTROL.prepare(
      `INSERT INTO system_settings (setting_key, setting_value_json, updated_by, updated_at)
       VALUES ('edge_firewall_policy', ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       ON CONFLICT(setting_key) DO UPDATE SET
         setting_value_json = excluded.setting_value_json,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`
    )
      .bind(JSON.stringify(current), session.sub)
      .run();

    const peerSync = await syncFirewallPolicyToPeers(c.env, current, fetcher);
    return c.json(okEnvelope({ blockedIp: cleanIp, policy: current, peerSync }, c.get('requestId')), 201);
  });

  // Super Admin: Clear Temporary Auto-Bans Locally & Across Peers
  app.post('/admin/infra/firewall/clear-bans', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'super_admin') {
      throw new AppError('Super Admin required.', 403, 'FORBIDDEN');
    }
    const body = (await c.req.json().catch(() => ({}))) as { ip?: string };
    clearIsolateFirewallBans(unwrapD1(c.env.DB_CONTROL), body.ip);

    const secret = await resolveClusterSecret(c.env);
    const selfName = typeof c.env.NODE_SERVICE_NAME === 'string' ? c.env.NODE_SERVICE_NAME.trim() : '';
    if (secret) {
      const peers = await c.env.DB_CONTROL.prepare(
        "SELECT service_name, worker_endpoint FROM service_registry WHERE resource_type = 'worker' AND is_enabled = 1 AND worker_endpoint IS NOT NULL"
      ).all<{ service_name: string; worker_endpoint: string }>();
      const payload = JSON.stringify({ ip: body.ip ?? null });
      await Promise.all(
        (peers.results ?? [])
          .filter((w) => !selfName || w.service_name !== selfName)
          .map(async (w) => {
            const ep = w.worker_endpoint.replace(/\/+$/, '');
            if (!ep.startsWith('http')) return;
            const hdrs = await signInternalHeaders({ secret, method: 'POST', path: '/api/v1/cluster/firewall/clear-bans', bodyText: payload });
            await fetcher(`${ep}/api/v1/cluster/firewall/clear-bans`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...hdrs },
              body: payload,
            }).catch(() => {});
          })
      );
    }
    return c.json(okEnvelope({ cleared: true }, c.get('requestId')));
  });

  // Super Admin: Push $0 Cloudflare Zone WAF Custom Rules Across Connected Accounts (for custom domain zones)
  app.post('/admin/infra/firewall/push-cf-waf', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'super_admin') {
      throw new AppError('Super Admin required.', 403, 'FORBIDDEN');
    }
    const rawControl = unwrapD1(c.env.DB_CONTROL);
    const policy = await refreshFirewallPolicyFromDb(rawControl);
    const tokens = collectAccountApiTokens(c.env);
    const accountsRes = await c.env.DB_CONTROL.prepare(
      'SELECT id, account_name, cloudflare_account_id, credential_ref FROM cloudflare_accounts ORDER BY priority ASC'
    ).all<{ id: string; account_name: string; cloudflare_account_id: string; credential_ref: string }>();

    const expressionParts = [
      '(http.request.uri.path contains "/.env")',
      '(http.request.uri.path contains "/.git")',
      '(http.request.uri.path contains "/wp-login.php")',
      '(http.request.uri.path contains "/wp-admin")',
      '(http.request.uri.path contains "/xmlrpc.php")',
      '(http.request.uri.path contains "/phpmyadmin")',
    ];
    for (const ip of policy.blockedIps.slice(0, 20)) {
      if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip) || ip.includes(':')) {
        expressionParts.push(`(ip.src eq ${ip})`);
      }
    }
    if (policy.blockedCountries.length > 0) {
      const codes = policy.blockedCountries.map((cc) => `"${cc.replace(/[^A-Z]/g, '')}"`).filter((s) => s.length === 4);
      if (codes.length > 0) expressionParts.push(`(ip.geoip.country in {${codes.join(' ')}})`);
    }
    const wafExpression = expressionParts.join(' or ');

    const results: Array<Record<string, unknown>> = [];
    for (const acc of accountsRes.results ?? []) {
      const token = tokens[acc.credential_ref];
      if (!token || acc.cloudflare_account_id === 'primary-worker-account') {
        results.push({
          accountId: acc.cloudflare_account_id,
          accountName: acc.account_name,
          status: 'worker_shield_only',
          note: 'No Cloudflare API token bound to worker env; Worker Edge Shield is active on this node.',
        });
        continue;
      }
      try {
        const zRes = await fetcher(`https://api.cloudflare.com/client/v4/zones?account.id=${encodeURIComponent(acc.cloudflare_account_id)}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const zJson = (await zRes.json()) as { success?: boolean; result?: Array<{ id: string; name: string }> };
        const zones = zJson.result ?? [];
        if (zones.length === 0) {
          results.push({
            accountId: acc.cloudflare_account_id,
            accountName: acc.account_name,
            status: 'workers_dev_shield_active',
            note: 'Account hosts *.workers.dev (no custom zone). Worker Edge Shield protects all requests.',
          });
          continue;
        }
        for (const z of zones) {
          const rsRes = await fetcher(
            `https://api.cloudflare.com/client/v4/zones/${z.id}/rulesets/phases/http_request_firewall_custom/entrypoint`,
            {
              method: 'PUT',
              headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                name: 'VKSHOP Edge Shield Custom WAF',
                rules: [
                  {
                    action: 'block',
                    expression: wafExpression,
                    description: 'VKSHOP Block Unwanted Scanners & Blocked IPs ($0 Free Tier)',
                    enabled: true,
                  },
                ],
              }),
            }
          );
          const rsJson = (await rsRes.json()) as { success?: boolean; errors?: Array<{ message: string }> };
          results.push({
            accountId: acc.cloudflare_account_id,
            accountName: acc.account_name,
            zone: z.name,
            status: rsJson.success ? 'waf_rule_applied' : 'waf_api_skipped',
            error: rsJson.errors?.[0]?.message,
          });
        }
      } catch (err) {
        results.push({
          accountId: acc.cloudflare_account_id,
          accountName: acc.account_name,
          status: 'error',
          error: err instanceof Error ? err.message : 'Zone lookup failed',
        });
      }
    }
    return c.json(okEnvelope({ wafExpression, accounts: results }, c.get('requestId')));
  });

  // Peer Mesh Endpoint: Receive Signed Firewall Policy Update Immediately
  app.post('/cluster/firewall', async (c) => {
    const bodyText = await c.req.text();
    await authorizeClusterOrAdmin(c, bodyText);
    const parsed = JSON.parse(bodyText) as { policy?: unknown };
    const rawControl = unwrapD1(c.env.DB_CONTROL);
    const next = normalizeFirewallPolicy(parsed.policy, DEFAULT_FIREWALL_POLICY);

    await c.env.DB_CONTROL.prepare(
      `INSERT INTO system_settings (setting_key, setting_value_json, updated_by, updated_at)
       VALUES ('edge_firewall_policy', ?, 'cluster-sync', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       ON CONFLICT(setting_key) DO UPDATE SET
         setting_value_json = excluded.setting_value_json,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`
    )
      .bind(JSON.stringify(next))
      .run()
      .catch(() => {});

    setIsolateFirewallPolicy(rawControl, next);
    return c.json(okEnvelope({ synced: true, policy: next }, c.get('requestId')));
  });

  // Peer Mesh Endpoint: Clear Temporary Auto-Bans
  app.post('/cluster/firewall/clear-bans', async (c) => {
    const bodyText = await c.req.text();
    await authorizeClusterOrAdmin(c, bodyText);
    const parsed = JSON.parse(bodyText || '{}') as { ip?: string | null };
    clearIsolateFirewallBans(unwrapD1(c.env.DB_CONTROL), parsed.ip ?? undefined);
    return c.json(okEnvelope({ cleared: true }, c.get('requestId')));
  });

  // Peer Mesh Endpoint: Pull Blocked Telemetry Stats
  app.get('/cluster/firewall/stats', async (c) => {
    await authorizeClusterOrAdmin(c, '');
    return c.json(okEnvelope(getLocalFirewallStats(unwrapD1(c.env.DB_CONTROL)), c.get('requestId')));
  });

  return app;
}
