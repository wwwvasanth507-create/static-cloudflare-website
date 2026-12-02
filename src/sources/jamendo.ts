import { classifyOpenLicense } from '../license.ts';
import type { MediaItem } from '../types.ts';

interface JamendoTrack {
  id: string;
  name: string;
  duration: number;
  artist_name: string;
  album_image?: string;
  audio?: string;
  audiodownload?: string;
  audiodownload_allowed?: boolean;
  license_ccurl?: string;
  shareurl?: string;
  releasedate?: string;
  musicinfo?: {
    tags?: {
      genres?: string[];
    };
  };
}

interface JamendoResponse {
  results?: JamendoTrack[];
}

export async function searchJamendo(
  query: string,
  clientId: string | undefined,
  limit = 6,
  fetchFn: typeof fetch = fetch
): Promise<{ items: MediaItem[]; note?: string }> {
  if (!clientId) {
    return {
      items: [],
      note: 'Optional JAMENDO_CLIENT_ID not configured; Jamendo indie catalog skipped.',
    };
  }

  const url = new URL('https://api.jamendo.com/v3.0/tracks/');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('format', 'json');
  url.searchParams.set('limit', String(Math.min(limit, 15)));
  url.searchParams.set('search', query.trim() || 'ambient');
  url.searchParams.set('audioformat', 'mp32');
  url.searchParams.set('include', 'musicinfo');

  const res = await fetchFn(url.toString(), { headers: { Accept: 'application/json' } });
  if (!res.ok) {
    throw new Error(`Jamendo search failed (${res.status})`);
  }

  const payload = (await res.json()) as JamendoResponse;
  const items: MediaItem[] = [];

  for (const track of payload.results ?? []) {
    if (!track.audio) continue;
    const license = classifyOpenLicense({
      licenseUrl: track.license_ccurl ?? 'https://creativecommons.org/licenses/by/3.0/',
      title: track.name,
      creator: track.artist_name,
      sourceLabel: 'Jamendo',
    });
    const downloadAllowed = Boolean(track.audiodownload_allowed && track.audiodownload);
    license.downloadAllowed = downloadAllowed;

    items.push({
      id: `jam:${track.id}`,
      source: 'jamendo',
      kind: 'audio',
      title: track.name,
      creator: track.artist_name,
      description: 'Independent Creative Commons music track from Jamendo.',
      durationSeconds: track.duration || null,
      thumbnailUrl: track.album_image || null,
      sourcePageUrl: track.shareurl || `https://www.jamendo.com/track/${track.id}`,
      embedOnly: false,
      embedUrl: null,
      streamUrl: track.audio,
      downloadUrl: downloadAllowed ? (track.audiodownload ?? track.audio) : null,
      formats: [
        {
          url: track.audio,
          format: 'MP3',
          mimeType: 'audio/mpeg',
          sizeBytes: null,
          bitrateKbps: 192,
          qualityLabel: 'MP3 Stream (Jamendo)',
        },
      ],
      license,
      tags: track.musicinfo?.tags?.genres?.slice(0, 5) ?? ['indie', 'creative-commons'],
      publishedYear: track.releasedate?.slice(0, 4) ?? null,
    });
  }

  return { items };
}
