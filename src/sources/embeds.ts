import type { MediaItem } from '../types.ts';

interface OEmbedPayload {
  title?: string;
  author_name?: string;
  thumbnail_url?: string;
  provider_name?: string;
}

const YOUTUBE_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
const SPOTIFY_PATH_RE = /^\/(track|album|playlist|episode|show)\/([a-zA-Z0-9]{10,32})/;

export function parseOfficialEmbedUrl(rawUrl: string):
  | { provider: 'youtube'; videoId: string; canonicalUrl: string; embedUrl: string }
  | { provider: 'spotify'; kind: string; id: string; canonicalUrl: string; embedUrl: string }
  | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }

  const host = url.hostname.toLowerCase().replace(/^www\./, '');

  if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com') {
    let videoId = url.searchParams.get('v') ?? '';
    if (!videoId && url.pathname.startsWith('/shorts/')) {
      videoId = url.pathname.split('/')[2] ?? '';
    }
    if (!videoId && url.pathname.startsWith('/embed/')) {
      videoId = url.pathname.split('/')[2] ?? '';
    }
    if (YOUTUBE_ID_RE.test(videoId)) {
      return {
        provider: 'youtube',
        videoId,
        canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
        embedUrl: `https://www.youtube-nocookie.com/embed/${videoId}`,
      };
    }
  }

  if (host === 'youtu.be') {
    const videoId = url.pathname.replace(/^\/+/, '').split('/')[0] ?? '';
    if (YOUTUBE_ID_RE.test(videoId)) {
      return {
        provider: 'youtube',
        videoId,
        canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
        embedUrl: `https://www.youtube-nocookie.com/embed/${videoId}`,
      };
    }
  }

  if (host === 'open.spotify.com') {
    const match = url.pathname.match(SPOTIFY_PATH_RE);
    if (match) {
      const [, kind, id] = match;
      return {
        provider: 'spotify',
        kind,
        id,
        canonicalUrl: `https://open.spotify.com/${kind}/${id}`,
        embedUrl: `https://open.spotify.com/embed/${kind}/${id}`,
      };
    }
  }

  return null;
}

export async function analyzeOfficialEmbed(
  rawUrl: string,
  fetchFn: typeof fetch = fetch
): Promise<MediaItem | null> {
  const parsed = parseOfficialEmbedUrl(rawUrl);
  if (!parsed) return null;

  const oembedEndpoint =
    parsed.provider === 'youtube'
      ? `https://www.youtube.com/oembed?url=${encodeURIComponent(parsed.canonicalUrl)}&format=json`
      : `https://open.spotify.com/oembed?url=${encodeURIComponent(parsed.canonicalUrl)}`;

  let meta: OEmbedPayload = {};
  try {
    const res = await fetchFn(oembedEndpoint, {
      headers: { Accept: 'application/json' },
    });
    if (res.ok) {
      meta = (await res.json()) as OEmbedPayload;
    }
  } catch {
    // Fallback to basic parsed metadata if oEmbed temporarily fails
  }

  const isYoutube = parsed.provider === 'youtube';
  const title =
    meta.title?.trim() ||
    (isYoutube ? `YouTube Video (${parsed.videoId})` : `Spotify ${parsed.kind} (${parsed.id})`);
  const creator = meta.author_name?.trim() || (isYoutube ? 'YouTube Creator' : 'Spotify Artist');

  return {
    id: `${parsed.provider}:${isYoutube ? parsed.videoId : `${parsed.kind}-${parsed.id}`}`,
    source: isYoutube ? 'youtube-embed' : 'spotify-embed',
    kind: isYoutube ? 'video' : 'audio',
    title,
    creator,
    description: isYoutube
      ? 'Official YouTube embedded playback. Direct MP3/video extraction is disabled to respect platform Terms of Service and creator rights.'
      : 'Official Spotify embedded preview/playback. Direct MP3 extraction is disabled to respect DRM and licensing.',
    durationSeconds: null,
    thumbnailUrl:
      meta.thumbnail_url ||
      (isYoutube ? `https://i.ytimg.com/vi/${parsed.videoId}/hqdefault.jpg` : null),
    sourcePageUrl: parsed.canonicalUrl,
    embedOnly: true,
    embedUrl: parsed.embedUrl,
    streamUrl: null,
    downloadUrl: null,
    formats: [
      {
        url: parsed.embedUrl,
        format: 'EMBED',
        mimeType: 'text/html',
        sizeBytes: null,
        bitrateKbps: null,
        qualityLabel: isYoutube ? 'Official YouTube IFrame Embed' : 'Official Spotify Embed Player',
      },
    ],
    license: {
      name: isYoutube ? 'Standard YouTube / Official Embed Only' : 'Spotify Proprietary / Official Embed Only',
      classification: 'official-embed',
      url: parsed.canonicalUrl,
      attributionText: `${title} — ${creator} (via ${isYoutube ? 'YouTube' : 'Spotify'} Official Embed)`,
      downloadAllowed: false,
      commercialUse: false,
    },
    tags: [isYoutube ? 'youtube' : 'spotify', 'official-embed'],
    publishedYear: null,
  };
}
