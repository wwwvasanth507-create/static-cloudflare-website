import { classifyOpenLicense, stripHtml } from '../license.ts';
import type { MediaFormat, MediaItem, MediaKind } from '../types.ts';

interface WikimediaExtField {
  value?: string;
}

interface WikimediaImageInfo {
  url?: string;
  size?: number;
  mime?: string;
  mediatype?: string;
  duration?: number;
  extmetadata?: {
    LicenseShortName?: WikimediaExtField;
    LicenseUrl?: WikimediaExtField;
    Artist?: WikimediaExtField;
    ImageDescription?: WikimediaExtField;
    DateTimeOriginal?: WikimediaExtField;
  };
}

interface WikimediaPage {
  pageid?: number;
  title?: string;
  fullurl?: string;
  imageinfo?: WikimediaImageInfo[];
}

interface WikimediaApiResponse {
  query?: {
    pages?: Record<string, WikimediaPage>;
  };
}

const WIKIMEDIA_HEADERS = {
  Accept: 'application/json',
  'User-Agent': 'OpenWaveMediaStudio/1.0 (https://github.com/wwwvasanth507-create/static-cloudflare-website)',
};

function mimeToShortFormat(mime: string): string {
  const lower = mime.toLowerCase();
  if (lower.includes('mpeg') || lower.includes('mp3')) return 'MP3';
  if (lower.includes('ogg')) return 'OGG';
  if (lower.includes('flac')) return 'FLAC';
  if (lower.includes('wav')) return 'WAV';
  if (lower.includes('webm')) return 'WEBM';
  if (lower.includes('mp4')) return 'MP4';
  return lower.split('/')[1]?.toUpperCase() || 'MEDIA';
}

export function mapWikimediaPageToItem(page: WikimediaPage): MediaItem | null {
  const info = page.imageinfo?.[0];
  if (!info?.url || !info.mime) return null;

  const isAudio = info.mediatype === 'AUDIO' || info.mime.startsWith('audio/');
  const isVideo = info.mediatype === 'VIDEO' || info.mime.startsWith('video/');
  if (!isAudio && !isVideo) return null;

  const kind: MediaKind = isVideo ? 'video' : 'audio';
  const rawTitle = (page.title ?? 'Wikimedia File').replace(/^File:/i, '').replace(/\.[^.]+$/, '');
  const title = rawTitle.replace(/_/g, ' ').trim();
  const ext = info.extmetadata ?? {};
  const creator = stripHtml(ext.Artist?.value) || 'Wikimedia Commons Contributor';
  const description = stripHtml(ext.ImageDescription?.value).slice(0, 300);
  const licenseName = stripHtml(ext.LicenseShortName?.value);
  const licenseUrl = ext.LicenseUrl?.value ?? null;

  const license = classifyOpenLicense({
    licenseName,
    licenseUrl,
    title,
    creator,
    sourceLabel: 'Wikimedia Commons',
  });

  if (!license.downloadAllowed) return null;

  const shortFmt = mimeToShortFormat(info.mime);
  const format: MediaFormat = {
    url: info.url,
    format: shortFmt,
    mimeType: info.mime,
    sizeBytes: info.size ?? null,
    bitrateKbps: null,
    qualityLabel: `Original ${shortFmt}`,
  };

  return {
    id: `wm:${page.pageid ?? rawTitle}`,
    source: 'wikimedia-commons',
    kind,
    title,
    creator,
    description,
    durationSeconds: info.duration ? Math.round(info.duration) : null,
    thumbnailUrl: null,
    sourcePageUrl: page.fullurl || `https://commons.wikimedia.org/wiki/${encodeURIComponent(page.title ?? '')}`,
    embedOnly: false,
    embedUrl: null,
    streamUrl: info.url,
    downloadUrl: info.url,
    formats: [format],
    license,
    tags: [kind, shortFmt.toLowerCase(), 'wikimedia'],
    publishedYear: ext.DateTimeOriginal?.value?.slice(0, 4) ?? null,
  };
}

export async function searchWikimediaCommons(
  query: string,
  kind: MediaKind | 'all',
  limit = 8,
  fetchFn: typeof fetch = fetch
): Promise<MediaItem[]> {
  const typeFilter =
    kind === 'audio'
      ? 'filetype:audio'
      : kind === 'video'
        ? 'filetype:video'
        : '(filetype:audio OR filetype:video)';

  const cleanQ = query.trim() || 'classical music';
  const apiUrl = new URL('https://commons.wikimedia.org/w/api.php');
  apiUrl.searchParams.set('action', 'query');
  apiUrl.searchParams.set('format', 'json');
  apiUrl.searchParams.set('generator', 'search');
  apiUrl.searchParams.set('gsrnamespace', '6');
  apiUrl.searchParams.set('gsrsearch', `${cleanQ} ${typeFilter}`);
  apiUrl.searchParams.set('gsrlimit', String(Math.min(limit + 4, 20)));
  apiUrl.searchParams.set('prop', 'imageinfo|info');
  apiUrl.searchParams.set('iiprop', 'url|size|mime|mediatype|extmetadata');
  apiUrl.searchParams.set('inprop', 'url');

  const res = await fetchFn(apiUrl.toString(), { headers: WIKIMEDIA_HEADERS });
  if (!res.ok) {
    throw new Error(`Wikimedia Commons search failed (${res.status})`);
  }

  const data = (await res.json()) as WikimediaApiResponse;
  const pages = Object.values(data.query?.pages ?? {});
  const items: MediaItem[] = [];

  for (const page of pages) {
    const mapped = mapWikimediaPageToItem(page);
    if (mapped) {
      items.push(mapped);
      if (items.length >= limit) break;
    }
  }
  return items;
}

export async function fetchWikimediaFile(
  fileTitle: string,
  fetchFn: typeof fetch = fetch
): Promise<MediaItem | null> {
  const normalizedTitle = fileTitle.startsWith('File:') ? fileTitle : `File:${fileTitle}`;
  const apiUrl = new URL('https://commons.wikimedia.org/w/api.php');
  apiUrl.searchParams.set('action', 'query');
  apiUrl.searchParams.set('format', 'json');
  apiUrl.searchParams.set('titles', normalizedTitle);
  apiUrl.searchParams.set('prop', 'imageinfo|info');
  apiUrl.searchParams.set('iiprop', 'url|size|mime|mediatype|extmetadata');
  apiUrl.searchParams.set('inprop', 'url');

  const res = await fetchFn(apiUrl.toString(), { headers: WIKIMEDIA_HEADERS });
  if (!res.ok) return null;

  const data = (await res.json()) as WikimediaApiResponse;
  const pages = Object.values(data.query?.pages ?? {});
  for (const page of pages) {
    const mapped = mapWikimediaPageToItem(page);
    if (mapped) return mapped;
  }
  return null;
}
