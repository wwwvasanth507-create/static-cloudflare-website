import { isAllowedMediaProxyUrl } from './cache.ts';
import { classifyOpenLicense } from './license.ts';
import { fetchArchiveItem } from './sources/archive.ts';
import { analyzeOfficialEmbed, parseOfficialEmbedUrl } from './sources/embeds.ts';
import { fetchWikimediaFile } from './sources/wikimedia.ts';
import type { AnalyzeResponse, MediaFormat, MediaItem, MediaKind } from './types.ts';

const DIRECT_EXT_MAP: Record<string, { kind: MediaKind; format: string; mime: string }> = {
  mp3: { kind: 'audio', format: 'MP3', mime: 'audio/mpeg' },
  ogg: { kind: 'audio', format: 'OGG', mime: 'audio/ogg' },
  oga: { kind: 'audio', format: 'OGG', mime: 'audio/ogg' },
  flac: { kind: 'audio', format: 'FLAC', mime: 'audio/flac' },
  wav: { kind: 'audio', format: 'WAV', mime: 'audio/wav' },
  mp4: { kind: 'video', format: 'MP4', mime: 'video/mp4' },
  webm: { kind: 'video', format: 'WEBM', mime: 'video/webm' },
  ogv: { kind: 'video', format: 'OGV', mime: 'video/ogg' },
};

function buildLegalSummary(item: MediaItem): string {
  if (item.embedOnly) {
    return `${item.license.name}: Official embedded player only. Direct audio/video extraction is disabled to respect copyright and platform Terms of Service.`;
  }
  if (item.license.downloadAllowed) {
    return `Verified open-license media (${item.license.name}). Streaming and direct download are permitted under its license terms—please keep attribution when sharing.`;
  }
  return `License status (${item.license.name}) could not be verified for direct download.`;
}

export function buildAnalyzeResponse(inputUrl: string, item: MediaItem): AnalyzeResponse {
  const mp3Format = item.formats.find((f) => f.format === 'MP3') ?? null;
  const videoFormat = item.formats.find((f) => f.format === 'MP4' || f.format === 'WEBM') ?? null;
  const recommendedFormat: MediaFormat | null = mp3Format ?? videoFormat ?? item.formats[0] ?? null;

  return {
    inputUrl,
    item,
    analysis: {
      detectedSource: item.source,
      hasDirectMp3: !item.embedOnly && Boolean(mp3Format),
      hasDirectVideo: !item.embedOnly && item.kind === 'video' && Boolean(videoFormat ?? item.formats[0]),
      recommendedFormat,
      legalSummary: buildLegalSummary(item),
    },
  };
}

export async function analyzeMediaUrl(
  rawUrl: string,
  fetchFn: typeof fetch = fetch
): Promise<AnalyzeResponse> {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Please enter a valid http(s) URL.');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Only HTTP/HTTPS URLs are supported.');
  }

  // 1. Official YouTube / Spotify embeds (embed-only, zero extraction)
  if (parseOfficialEmbedUrl(trimmed)) {
    const embedItem = await analyzeOfficialEmbed(trimmed, fetchFn);
    if (!embedItem) {
      throw new Error('Could not resolve official embed metadata for that URL.');
    }
    return buildAnalyzeResponse(trimmed, embedItem);
  }

  const host = parsed.hostname.toLowerCase();

  // 2. Internet Archive item pages
  if (host === 'archive.org' || host.endsWith('.archive.org')) {
    const detailsMatch = parsed.pathname.match(/^\/(?:details|embed|metadata)\/([^/?#]+)/);
    if (detailsMatch) {
      const item = await fetchArchiveItem(decodeURIComponent(detailsMatch[1]), fetchFn);
      if (!item) {
        throw new Error('No open-license audio/video streams were found for this Internet Archive item.');
      }
      return buildAnalyzeResponse(trimmed, item);
    }
  }

  // 3. Wikimedia Commons File pages
  if (host === 'commons.wikimedia.org') {
    const wikiMatch = parsed.pathname.match(/^\/wiki\/(File:[^?#]+)/i);
    if (wikiMatch) {
      const item = await fetchWikimediaFile(decodeURIComponent(wikiMatch[1]), fetchFn);
      if (!item) {
        throw new Error('This Wikimedia Commons file is not an open-license audio or video file.');
      }
      return buildAnalyzeResponse(trimmed, item);
    }
  }

  // 4. Direct open-media URLs on allowlisted open-archive hosts
  const safeDirect = isAllowedMediaProxyUrl(trimmed);
  if (safeDirect) {
    const ext = safeDirect.pathname.split('.').pop()?.toLowerCase() ?? '';
    const spec = DIRECT_EXT_MAP[ext];
    if (spec) {
      let sizeBytes: number | null = null;
      let mimeType = spec.mime;
      try {
        const head = await fetchFn(safeDirect.toString(), { method: 'HEAD' });
        if (head.ok) {
          const len = head.headers.get('content-length');
          const ct = head.headers.get('content-type');
          if (len && !Number.isNaN(Number(len))) sizeBytes = Number(len);
          if (ct) mimeType = ct.split(';')[0].trim();
        }
      } catch {
        // Proceed with extension-based metadata
      }

      const rawName = decodeURIComponent(safeDirect.pathname.split('/').pop() ?? 'Open Media');
      const title = rawName.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ');
      const item: MediaItem = {
        id: `direct:${safeDirect.toString()}`,
        source: 'direct-open',
        kind: spec.kind,
        title,
        creator: safeDirect.hostname,
        description: `Direct open-archive ${spec.format} stream verified on ${safeDirect.hostname}.`,
        durationSeconds: null,
        thumbnailUrl: null,
        sourcePageUrl: safeDirect.toString(),
        embedOnly: false,
        embedUrl: null,
        streamUrl: safeDirect.toString(),
        downloadUrl: safeDirect.toString(),
        formats: [
          {
            url: safeDirect.toString(),
            format: spec.format,
            mimeType,
            sizeBytes,
            bitrateKbps: null,
            qualityLabel: `Direct ${spec.format}`,
          },
        ],
        license: classifyOpenLicense({
          licenseName: 'Open Archive Direct Stream',
          title,
          creator: safeDirect.hostname,
          sourceLabel: safeDirect.hostname,
        }),
        tags: [spec.kind, spec.format.toLowerCase()],
        publishedYear: null,
      };
      item.license.downloadAllowed = true;
      return buildAnalyzeResponse(trimmed, item);
    }
  }

  throw new Error(
    'Unsupported URL. Supported links: Internet Archive items (archive.org/details/...), Wikimedia Commons media (commons.wikimedia.org/wiki/File:...), or official YouTube/Spotify links (embed-only).'
  );
}
