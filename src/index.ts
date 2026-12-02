import { analyzeMediaUrl } from './analyzer.ts';
import {
  isAllowedMediaProxyUrl,
  jsonResponse,
  sanitizeFilename,
  securityHeaders,
  withEdgeCache,
} from './cache.ts';
import { searchInternetArchive } from './sources/archive.ts';
import { searchJamendo } from './sources/jamendo.ts';
import { searchWikimediaCommons } from './sources/wikimedia.ts';
import type { Env, MediaItem, MediaKind, SearchResponse, SourceId, SourceStatus } from './types.ts';

function parseKind(raw: string | null): MediaKind | 'all' {
  if (raw === 'audio' || raw === 'video') return raw;
  return 'all';
}

function interleaveGroups(groups: MediaItem[][]): MediaItem[] {
  const result: MediaItem[] = [];
  const maxLen = groups.reduce((max, g) => Math.max(max, g.length), 0);
  for (let i = 0; i < maxLen; i += 1) {
    for (const group of groups) {
      if (i < group.length) result.push(group[i]);
    }
  }
  return result;
}

async function runUnifiedSearch(
  query: string,
  kind: MediaKind | 'all',
  sourceFilter: string,
  env: Env,
  fetchFn: typeof fetch
): Promise<Omit<SearchResponse, 'cached'>> {
  const wantIA = sourceFilter === 'all' || sourceFilter === 'internet-archive';
  const wantWM = sourceFilter === 'all' || sourceFilter === 'wikimedia-commons';
  const wantJamendo = (sourceFilter === 'all' || sourceFilter === 'jamendo') && kind !== 'video';

  const tasks: Array<{
    source: SourceId;
    promise: Promise<{ items: MediaItem[]; note?: string }>;
  }> = [];

  if (wantIA) {
    tasks.push({
      source: 'internet-archive',
      promise: searchInternetArchive(query, kind, 8, fetchFn).then((items) => ({ items })),
    });
  }
  if (wantWM) {
    tasks.push({
      source: 'wikimedia-commons',
      promise: searchWikimediaCommons(query, kind, 6, fetchFn).then((items) => ({ items })),
    });
  }
  if (wantJamendo) {
    tasks.push({
      source: 'jamendo',
      promise: searchJamendo(query, env.JAMENDO_CLIENT_ID, 6, fetchFn),
    });
  }

  const settled = await Promise.allSettled(tasks.map((t) => t.promise));
  const sources: SourceStatus[] = [];
  const groups: MediaItem[][] = [];

  settled.forEach((outcome, index) => {
    const source = tasks[index].source;
    if (outcome.status === 'fulfilled') {
      groups.push(outcome.value.items);
      sources.push({
        source,
        ok: true,
        count: outcome.value.items.length,
        ...(outcome.value.note ? { note: outcome.value.note } : {}),
      });
    } else {
      sources.push({
        source,
        ok: false,
        count: 0,
        note: outcome.reason instanceof Error ? outcome.reason.message : 'Upstream error',
      });
    }
  });

  return {
    query,
    kind,
    items: interleaveGroups(groups),
    sources,
  };
}

export async function handleApiRequest(
  request: Request,
  env: Env,
  fetchFn: typeof fetch = fetch
): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: securityHeaders({
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      }),
    });
  }

  const url = new URL(request.url);
  const path = url.pathname;

  if (path === '/api/health' && request.method === 'GET') {
    return jsonResponse({
      ok: true,
      service: env.APP_NAME || 'OpenWave Media Studio',
      runtime: 'cloudflare-workers',
      legalPolicy: 'Open-license / Creative Commons direct media & official ToS-compliant embeds only.',
      sources: {
        internetArchive: true,
        wikimediaCommons: true,
        jamendo: Boolean(env.JAMENDO_CLIENT_ID),
        officialEmbeds: ['youtube', 'spotify'],
      },
    });
  }

  if (path === '/api/search' && request.method === 'GET') {
    const query = (url.searchParams.get('q') ?? '').trim();
    const kind = parseKind(url.searchParams.get('kind'));
    const source = url.searchParams.get('source') ?? 'all';
    const effectiveQuery = query || (kind === 'video' ? 'space exploration' : 'ambient electronic');

    const { data, cached } = await withEdgeCache(request, 180, () =>
      runUnifiedSearch(effectiveQuery, kind, source, env, fetchFn)
    );

    return jsonResponse({ ...data, cached } satisfies SearchResponse, 200, 180);
  }

  if (path === '/api/discover' && request.method === 'GET') {
    const { data, cached } = await withEdgeCache(request, 300, async () => {
      const [audioFeed, videoFeed] = await Promise.all([
        runUnifiedSearch('ambient', 'audio', 'all', env, fetchFn),
        runUnifiedSearch('space', 'video', 'all', env, fetchFn),
      ]);
      return {
        audio: audioFeed.items.slice(0, 8),
        video: videoFeed.items.slice(0, 8),
        sources: [...audioFeed.sources, ...videoFeed.sources],
      };
    });

    return jsonResponse({ ...data, cached }, 200, 300);
  }

  if (path === '/api/analyze' && (request.method === 'GET' || request.method === 'POST')) {
    let targetUrl = url.searchParams.get('url') ?? '';
    if (request.method === 'POST' && !targetUrl) {
      try {
        const body = (await request.json()) as { url?: string };
        targetUrl = body.url ?? '';
      } catch {
        return jsonResponse({ error: 'Invalid JSON request body.' }, 400);
      }
    }

    if (!targetUrl.trim()) {
      return jsonResponse({ error: 'Missing required "url" parameter.' }, 400);
    }

    try {
      if (request.method === 'GET') {
        const { data, cached } = await withEdgeCache(request, 300, () =>
          analyzeMediaUrl(targetUrl, fetchFn)
        );
        return jsonResponse({ ...data, cached }, 200, 300);
      }
      const analysis = await analyzeMediaUrl(targetUrl, fetchFn);
      return jsonResponse({ ...analysis, cached: false }, 200);
    } catch (err) {
      return jsonResponse(
        { error: err instanceof Error ? err.message : 'Unable to analyze URL.' },
        400
      );
    }
  }

  if (path === '/api/download' && request.method === 'GET') {
    const rawTarget = url.searchParams.get('url') ?? '';
    const safeUrl = isAllowedMediaProxyUrl(rawTarget);
    if (!safeUrl) {
      return jsonResponse(
        {
          error:
            'Download proxy only permits HTTPS URLs from verified open-license hosts (archive.org, upload.wikimedia.org, jamendo.com).',
        },
        403
      );
    }

    const upstream = await fetchFn(safeUrl.toString(), {
      headers: {
        'User-Agent': 'OpenWaveMediaStudio/1.0',
      },
    });

    if (!upstream.ok || !upstream.body) {
      return jsonResponse({ error: `Upstream download failed (${upstream.status}).` }, 502);
    }

    const ext = safeUrl.pathname.split('.').pop()?.replace(/[^a-zA-Z0-9]/g, '') || 'bin';
    const requestedName = sanitizeFilename(url.searchParams.get('filename') ?? 'openwave-track');
    const finalName = requestedName.toLowerCase().endsWith(`.${ext.toLowerCase()}`)
      ? requestedName
      : `${requestedName}.${ext}`;

    const headers = securityHeaders({
      'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${finalName}"`,
      'Cache-Control': 'public, max-age=3600',
    });
    const len = upstream.headers.get('content-length');
    if (len) headers.set('Content-Length', len);

    return new Response(upstream.body, { status: 200, headers });
  }

  return jsonResponse({ error: 'API route not found.' }, 404);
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
    return jsonResponse({ error: 'Static assets binding not configured.' }, 404);
  },
} satisfies ExportedHandler<Env>;
