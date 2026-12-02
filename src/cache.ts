const ALLOWED_PROXY_HOSTS = new Set([
  'archive.org',
  'upload.wikimedia.org',
  'commons.wikimedia.org',
]);

function isAllowedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (ALLOWED_PROXY_HOSTS.has(lower)) return true;
  if (lower.endsWith('.archive.org')) return true;
  if (lower.endsWith('.jamendo.com')) return true;
  return false;
}

export function isAllowedMediaProxyUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.port && parsed.port !== '443') return null;
    if (!isAllowedHost(parsed.hostname)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function securityHeaders(extra: Record<string, string> = {}): Headers {
  const headers = new Headers(extra);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('X-Frame-Options', 'SAMEORIGIN');
  return headers;
}

export function jsonResponse(
  data: unknown,
  status = 200,
  cacheSeconds = 0
): Response {
  const headers = securityHeaders({
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  if (cacheSeconds > 0) {
    headers.set('Cache-Control', `public, max-age=${cacheSeconds}, s-maxage=${cacheSeconds}`);
  } else {
    headers.set('Cache-Control', 'no-store');
  }
  return new Response(JSON.stringify(data, null, 2), { status, headers });
}

export async function withEdgeCache<T>(
  request: Request,
  ttlSeconds: number,
  loader: () => Promise<T>
): Promise<{ data: T; cached: boolean }> {
  const cacheStorage =
    typeof caches !== 'undefined' && 'default' in caches
      ? (caches as unknown as { default: Cache }).default
      : null;

  const cacheKey = new Request(request.url, { method: 'GET' });
  if (cacheStorage && request.method === 'GET' && ttlSeconds > 0) {
    const hit = await cacheStorage.match(cacheKey);
    if (hit) {
      const data = (await hit.json()) as T;
      return { data, cached: true };
    }
  }

  const data = await loader();

  if (cacheStorage && request.method === 'GET' && ttlSeconds > 0) {
    const resp = new Response(JSON.stringify(data), {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': `public, max-age=${ttlSeconds}`,
      },
    });
    await cacheStorage.put(cacheKey, resp);
  }

  return { data, cached: false };
}

export function sanitizeFilename(name: string, fallback = 'openwave-media'): string {
  const cleaned = name
    .replace(/[^a-zA-Z0-9._ -]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}
