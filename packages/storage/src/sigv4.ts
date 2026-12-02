const encoder = new TextEncoder();

export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
}

function toHex(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = '';
  for (let i = 0; i < arr.length; i += 1) out += arr[i].toString(16).padStart(2, '0');
  return out;
}

export async function sha256HexBytes(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === 'string' ? encoder.encode(data) : data;
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  return toHex(await crypto.subtle.digest('SHA-256', buf));
}

async function hmacSha256(key: ArrayBuffer | Uint8Array, msg: string): Promise<ArrayBuffer> {
  const buf =
    key instanceof Uint8Array
      ? (key.buffer.slice(key.byteOffset, key.byteOffset + key.byteLength) as ArrayBuffer)
      : key;
  const cryptoKey = await crypto.subtle.importKey('raw', buf, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  return crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(msg));
}

async function deriveSigningKey(secretAccessKey: string, dateStamp: string, region: string): Promise<ArrayBuffer> {
  const kDate = await hmacSha256(encoder.encode(`AWS4${secretAccessKey}`), dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, 's3');
  return hmacSha256(kService, 'aws4_request');
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeRfc3986Path(pathname: string): string {
  return pathname
    .split('/')
    .map((s) => encodeRfc3986(s))
    .join('/');
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

export async function signS3Request(params: {
  method: 'GET' | 'PUT' | 'POST' | 'HEAD' | 'DELETE';
  url: string;
  body?: Uint8Array | string;
  contentType?: string;
  credentials: S3Credentials;
  now?: Date;
}): Promise<{ url: string; headers: Record<string, string> }> {
  const parsed = new URL(params.url);
  const region = params.credentials.region || 'auto';
  const { amzDate, dateStamp } = formatAmzDate(params.now ?? new Date());
  const payloadHash = await sha256HexBytes(params.body ?? new Uint8Array(0));

  const canonicalUri = encodeRfc3986Path(decodeURIComponent(parsed.pathname));
  const queryPairs = [...parsed.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b));
  const canonicalQuery = queryPairs.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join('&');

  const signHeaders: Record<string, string> = {
    host: parsed.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (params.contentType) signHeaders['content-type'] = params.contentType;

  const sortedHeaderKeys = Object.keys(signHeaders).sort();
  const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${signHeaders[k].trim()}\n`).join('');
  const signedHeaders = sortedHeaderKeys.join(';');

  const canonicalRequest = [
    params.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256HexBytes(canonicalRequest)].join('\n');
  const signingKey = await deriveSigningKey(params.credentials.secretAccessKey, dateStamp, region);
  const signature = toHex(await hmacSha256(signingKey, stringToSign));

  return {
    url: parsed.toString(),
    headers: {
      ...signHeaders,
      Authorization: `AWS4-HMAC-SHA256 Credential=${params.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
  };
}

export async function presignS3Url(params: {
  method: 'GET' | 'PUT';
  url: string;
  expiresSeconds: number;
  credentials: S3Credentials;
  now?: Date;
}): Promise<string> {
  const parsed = new URL(params.url);
  const region = params.credentials.region || 'auto';
  const { amzDate, dateStamp } = formatAmzDate(params.now ?? new Date());
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const expires = Math.min(3600, Math.max(30, Math.floor(params.expiresSeconds)));

  parsed.searchParams.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256');
  parsed.searchParams.set('X-Amz-Credential', `${params.credentials.accessKeyId}/${scope}`);
  parsed.searchParams.set('X-Amz-Date', amzDate);
  parsed.searchParams.set('X-Amz-Expires', String(expires));
  parsed.searchParams.set('X-Amz-SignedHeaders', 'host');

  const canonicalUri = encodeRfc3986Path(decodeURIComponent(parsed.pathname));
  const queryPairs = [...parsed.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b));
  const canonicalQuery = queryPairs.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join('&');
  const canonicalHeaders = `host:${parsed.host}\n`;

  const canonicalRequest = [
    params.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256HexBytes(canonicalRequest)].join('\n');
  const signingKey = await deriveSigningKey(params.credentials.secretAccessKey, dateStamp, region);
  const signature = toHex(await hmacSha256(signingKey, stringToSign));

  parsed.searchParams.set('X-Amz-Signature', signature);
  return parsed.toString();
}
