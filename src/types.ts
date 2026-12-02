export type MediaKind = 'audio' | 'video';

export type SourceId =
  | 'internet-archive'
  | 'wikimedia-commons'
  | 'jamendo'
  | 'youtube-embed'
  | 'spotify-embed'
  | 'direct-open';

export type LicenseClassification =
  | 'public-domain'
  | 'cc0'
  | 'cc-by'
  | 'cc-by-sa'
  | 'cc-other'
  | 'official-embed'
  | 'unknown';

export interface LicenseInfo {
  name: string;
  classification: LicenseClassification;
  url: string | null;
  attributionText: string;
  downloadAllowed: boolean;
  commercialUse: boolean | null;
}

export interface MediaFormat {
  url: string;
  format: string;
  mimeType: string;
  sizeBytes: number | null;
  bitrateKbps: number | null;
  qualityLabel: string;
}

export interface MediaItem {
  id: string;
  source: SourceId;
  kind: MediaKind;
  title: string;
  creator: string;
  description: string;
  durationSeconds: number | null;
  thumbnailUrl: string | null;
  sourcePageUrl: string;
  embedOnly: boolean;
  embedUrl: string | null;
  streamUrl: string | null;
  downloadUrl: string | null;
  formats: MediaFormat[];
  license: LicenseInfo;
  tags: string[];
  publishedYear: string | null;
}

export interface SourceStatus {
  source: SourceId;
  ok: boolean;
  count: number;
  note?: string;
}

export interface SearchResponse {
  query: string;
  kind: MediaKind | 'all';
  items: MediaItem[];
  sources: SourceStatus[];
  cached: boolean;
}

export interface AnalyzeResponse {
  inputUrl: string;
  item: MediaItem;
  analysis: {
    detectedSource: SourceId;
    hasDirectMp3: boolean;
    hasDirectVideo: boolean;
    recommendedFormat: MediaFormat | null;
    legalSummary: string;
  };
}

export interface Env {
  ASSETS?: Fetcher;
  APP_NAME?: string;
  JAMENDO_CLIENT_ID?: string;
}
