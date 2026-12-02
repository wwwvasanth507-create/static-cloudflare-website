import { classifyOpenLicense, stripHtml } from '../license.ts';
import type { MediaFormat, MediaItem, MediaKind } from '../types.ts';

interface ArchiveSearchDoc {
  identifier: string;
  title?: string | string[];
  creator?: string | string[];
  description?: string | string[];
  mediatype?: string;
  licenseurl?: string;
  year?: string;
  subject?: string | string[];
  collection?: string | string[];
}

interface ArchiveSearchResponse {
  response?: {
    docs?: ArchiveSearchDoc[];
  };
}

export interface ArchiveFileEntry {
  name: string;
  format?: string;
  size?: string;
  length?: string;
  bitrate?: string;
  source?: string;
}

export interface ArchiveMetadataResponse {
  metadata?: {
    identifier?: string;
    title?: string | string[];
    creator?: string | string[];
    description?: string | string[];
    mediatype?: string;
    licenseurl?: string;
    rights?: string;
    year?: string;
    subject?: string | string[];
    collection?: string | string[];
  };
  files?: ArchiveFileEntry[];
}

const ARCHIVE_HEADERS = {
  Accept: 'application/json',
  'User-Agent': 'OpenWaveMediaStudio/1.0 (+https://github.com/wwwvasanth507-create/static-cloudflare-website)',
};

const AUDIO_FORMAT_MAP: Record<string, { label: string; mime: string; rank: number }> = {
  'VBR MP3': { label: 'VBR MP3', mime: 'audio/mpeg', rank: 100 },
  MP3: { label: 'MP3', mime: 'audio/mpeg', rank: 95 },
  '128Kbps MP3': { label: '128 kbps MP3', mime: 'audio/mpeg', rank: 90 },
  '64Kbps MP3': { label: '64 kbps MP3', mime: 'audio/mpeg', rank: 80 },
  'Ogg Vorbis': { label: 'Ogg Vorbis', mime: 'audio/ogg', rank: 70 },
  FLAC: { label: 'FLAC Lossless', mime: 'audio/flac', rank: 85 },
  WAVE: { label: 'WAV Audio', mime: 'audio/wav', rank: 60 },
};

const VIDEO_FORMAT_MAP: Record<string, { label: string; mime: string; rank: number }> = {
  'h.264': { label: 'MP4 (H.264)', mime: 'video/mp4', rank: 100 },
  'h.264 IA': { label: 'MP4 (H.264)', mime: 'video/mp4', rank: 98 },
  MPEG4: { label: 'MPEG4 Video', mime: 'video/mp4', rank: 95 },
  '512Kb MPEG4': { label: '512 kbps MP4', mime: 'video/mp4', rank: 85 },
  WebM: { label: 'WebM Video', mime: 'video/webm', rank: 90 },
  'Ogg Video': { label: 'Ogg Video', mime: 'video/ogg', rank: 70 },
};

function firstString(val: string | string[] | undefined): string {
  if (Array.isArray(val)) return val[0] ?? '';
  return val ?? '';
}

function toArray(val: string | string[] | undefined): string[] {
  if (!val) return [];
  return Array.isArray(val) ? val : [val];
}

function encodeArchivePath(fileName: string): string {
  return fileName
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function parseDuration(raw?: string): number | null {
  if (!raw) return null;
  if (/^\d+(\.\d+)?$/.test(raw)) return Math.round(Number(raw));
  const parts = raw.split(':').map(Number);
  if (parts.some((n) => Number.isNaN(n))) return null;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + Math.round(parts[2]);
  if (parts.length === 2) return parts[0] * 60 + Math.round(parts[1]);
  return null;
}

export function buildArchiveMediaItem(
  identifier: string,
  meta: ArchiveMetadataResponse['metadata'],
  files: ArchiveFileEntry[]
): MediaItem | null {
  const title = stripHtml(firstString(meta?.title)) || identifier;
  const creator = stripHtml(firstString(meta?.creator)) || 'Internet Archive Contributor';
  const description = stripHtml(firstString(meta?.description)).slice(0, 320);
  const collections = toArray(meta?.collection);

  if (collections.some((c) => /inlibrary|printdisabled/i.test(c))) {
    return null;
  }

  const isMovie = meta?.mediatype === 'movies';
  const kind: MediaKind = isMovie ? 'video' : 'audio';
  const formatTable = kind === 'video' ? VIDEO_FORMAT_MAP : AUDIO_FORMAT_MAP;

  const rankedFormats: Array<MediaFormat & { _rank: number }> = [];
  let durationSeconds: number | null = null;
  let thumbnailUrl: string | null = null;

  for (const file of files) {
    const fmt = file.format ?? '';
    if (!thumbnailUrl && (fmt === 'JPEG' || fmt === 'PNG' || fmt === 'Item Tile')) {
      thumbnailUrl = `https://archive.org/download/${encodeURIComponent(identifier)}/${encodeArchivePath(file.name)}`;
    }
    const spec = formatTable[fmt];
    if (!spec) continue;

    if (durationSeconds === null) {
      durationSeconds = parseDuration(file.length);
    }

    const bitrate = file.bitrate && !Number.isNaN(Number(file.bitrate)) ? Math.round(Number(file.bitrate)) : null;
    const sizeBytes = file.size && !Number.isNaN(Number(file.size)) ? Number(file.size) : null;
    const url = `https://archive.org/download/${encodeURIComponent(identifier)}/${encodeArchivePath(file.name)}`;

    rankedFormats.push({
      url,
      format: fmt.includes('MP3') ? 'MP3' : fmt.includes('MPEG4') || fmt.includes('h.264') ? 'MP4' : fmt.toUpperCase(),
      mimeType: spec.mime,
      sizeBytes,
      bitrateKbps: bitrate,
      qualityLabel: bitrate ? `${bitrate} kbps ${spec.label}` : spec.label,
      _rank: spec.rank,
    });
  }

  if (rankedFormats.length === 0) return null;

  rankedFormats.sort((a, b) => b._rank - a._rank);
  const formats: MediaFormat[] = rankedFormats.slice(0, 6).map(({ _rank, ...rest }) => rest);

  // If item has an open collection or explicit licenseurl/rights, classify it
  const hasOpenCollection = collections.some((c) =>
    /opensource_audio|opensource_movies|netlabels|prelinger|nasa|librivoxaudio|etree|audio_music/i.test(c)
  );
  const licenseHint = meta?.licenseurl || meta?.rights || (hasOpenCollection ? 'Creative Commons / Open Archive' : '');
  const license = classifyOpenLicense({
    licenseName: meta?.rights || (hasOpenCollection && !meta?.licenseurl ? 'Open Archive / Creative Commons' : undefined),
    licenseUrl: meta?.licenseurl ?? null,
    title,
    creator,
    sourceLabel: 'Internet Archive',
  });

  if (hasOpenCollection && license.classification === 'unknown' && !/all rights reserved/i.test(licenseHint)) {
    license.classification = 'cc-other';
    license.downloadAllowed = true;
    license.name = 'Open Archive / Community Audio-Video';
  }

  if (!license.downloadAllowed) return null;

  const preferredMp3 = formats.find((f) => f.format === 'MP3');
  const primary = preferredMp3 ?? formats[0];

  return {
    id: `ia:${identifier}`,
    source: 'internet-archive',
    kind,
    title,
    creator,
    description,
    durationSeconds,
    thumbnailUrl: thumbnailUrl ?? `https://archive.org/services/img/${encodeURIComponent(identifier)}`,
    sourcePageUrl: `https://archive.org/details/${encodeURIComponent(identifier)}`,
    embedOnly: false,
    embedUrl: `https://archive.org/embed/${encodeURIComponent(identifier)}`,
    streamUrl: primary.url,
    downloadUrl: primary.url,
    formats,
    license,
    tags: toArray(meta?.subject).slice(0, 6),
    publishedYear: meta?.year ?? null,
  };
}

export async function fetchArchiveItem(
  identifier: string,
  fetchFn: typeof fetch = fetch
): Promise<MediaItem | null> {
  const cleanId = identifier.replace(/[^a-zA-Z0-9._-]/g, '');
  if (!cleanId) return null;
  const res = await fetchFn(`https://archive.org/metadata/${encodeURIComponent(cleanId)}`, {
    headers: ARCHIVE_HEADERS,
  });
  if (!res.ok) return null;
  const payload = (await res.json()) as ArchiveMetadataResponse;
  return buildArchiveMediaItem(cleanId, payload.metadata, payload.files ?? []);
}

export async function searchInternetArchive(
  query: string,
  kind: MediaKind | 'all',
  limit = 8,
  fetchFn: typeof fetch = fetch
): Promise<MediaItem[]> {
  const mediaFilter =
    kind === 'audio'
      ? 'mediatype:(audio)'
      : kind === 'video'
        ? 'mediatype:(movies)'
        : '(mediatype:(audio) OR mediatype:(movies))';

  const openFilter =
    '(licenseurl:(*creativecommons.org*) OR licenseurl:(*publicdomain*) OR collection:(opensource_audio OR opensource_movies OR netlabels OR prelinger OR nasa))';

  const cleanQ = query.trim().replace(/[()"]/g, ' ');
  const textPart = cleanQ ? `(${cleanQ}) AND ` : '';
  const luceneQuery = `${textPart}${mediaFilter} AND ${openFilter}`;

  const searchUrl = new URL('https://archive.org/advancedsearch.php');
  searchUrl.searchParams.set('q', luceneQuery);
  searchUrl.searchParams.append('fl[]', 'identifier');
  searchUrl.searchParams.set('sort[]', 'downloads desc');
  searchUrl.searchParams.set('rows', String(Math.min(limit + 4, 16)));
  searchUrl.searchParams.set('page', '1');
  searchUrl.searchParams.set('output', 'json');

  const res = await fetchFn(searchUrl.toString(), { headers: ARCHIVE_HEADERS });
  if (!res.ok) {
    throw new Error(`Internet Archive search failed (${res.status})`);
  }

  const json = (await res.json()) as ArchiveSearchResponse;
  const docs = json.response?.docs ?? [];
  const candidates = docs.slice(0, limit + 2);

  const settled = await Promise.allSettled(
    candidates.map((doc) => fetchArchiveItem(doc.identifier, fetchFn))
  );

  const items: MediaItem[] = [];
  for (const outcome of settled) {
    if (outcome.status === 'fulfilled' && outcome.value) {
      items.push(outcome.value);
      if (items.length >= limit) break;
    }
  }
  return items;
}
