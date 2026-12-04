import type { UserRole } from '@vkshop/shared';

const encoder = new TextEncoder();

export interface SessionClaims {
  sub: string;
  sid: string;
  email: string;
  name: string;
  role: UserRole;
  kind: 'customer' | 'seller' | 'verifier' | 'staff';
  storeId?: string | null;
  permissions?: string[];
  mustChangePassword?: boolean;
  exp: number;
}

export function toHex(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = '';
  for (let i = 0; i < arr.length; i += 1) {
    out += arr[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function toBase64Url(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 1) {
    s += String.fromCharCode(bytes[i]);
  }
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(str: string): Uint8Array {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === 'string' ? encoder.encode(input) : input;
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return toHex(digest);
}

/**
 * WebCrypto PBKDF2-SHA256 (100,000 iterations) compatible with Cloudflare Workers V8 isolates.
 * Encapsulated behind a clean interface so Argon2id WASM/external workers can be swapped in seamlessly.
 */
export async function hashPassword(
  password: string,
  existingSalt?: string
): Promise<{ hash: string; salt: string }> {
  const saltBytes = existingSalt ? fromBase64Url(existingSalt) : crypto.getRandomValues(new Uint8Array(16));
  const saltBuf = saltBytes.buffer.slice(
    saltBytes.byteOffset,
    saltBytes.byteOffset + saltBytes.byteLength
  ) as ArrayBuffer;

  const keyMaterial = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBuf, iterations: 100_000, hash: 'SHA-256' },
    keyMaterial,
    256
  );

  return {
    hash: `pbkdf2_sha256$100000$${toBase64Url(new Uint8Array(bits))}`,
    salt: toBase64Url(saltBytes),
  };
}

export async function verifyPassword(password: string, storedHash: string, salt: string): Promise<boolean> {
  const computed = await hashPassword(password, salt);
  return constantTimeEqual(encoder.encode(computed.hash), encoder.encode(storedHash));
}

export async function signHmacSha256(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(data));
  return toBase64Url(new Uint8Array(sig));
}

export async function verifyHmacSha256Hex(secret: string, data: string, expectedHex: string): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(data));
  const computed = toHex(sig);
  return constantTimeEqual(encoder.encode(computed), encoder.encode(expectedHex.toLowerCase()));
}

export async function signSessionToken(claims: SessionClaims, secret: string): Promise<string> {
  const payload = toBase64Url(encoder.encode(JSON.stringify(claims)));
  const sig = await signHmacSha256(secret, payload);
  return `${payload}.${sig}`;
}

export async function verifySessionToken(token: string, secret: string): Promise<SessionClaims | null> {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  try {
    const expected = await signHmacSha256(secret, payload);
    if (!constantTimeEqual(encoder.encode(expected), encoder.encode(sig))) return null;
    const parsed = JSON.parse(new TextDecoder().decode(fromBase64Url(payload))) as SessionClaims;
    if (!parsed.exp || parsed.exp < Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** RFC 6238 TOTP MFA (6-digit, 30s step) in pure WebCrypto */
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function generateTotpSecret(length = 20): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += BASE32_ALPHABET[bytes[i] % 32];
  }
  return out;
}

function base32Decode(base32: string): Uint8Array {
  const clean = base32.toUpperCase().replace(/=+$/, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(bytes);
}

export async function generateTotpCode(secretBase32: string, timestampMs = Date.now()): Promise<string> {
  const counter = Math.floor(timestampMs / 30_000);
  const counterBytes = new Uint8Array(8);
  let tmp = counter;
  for (let i = 7; i >= 0; i -= 1) {
    counterBytes[i] = tmp & 0xff;
    tmp = Math.floor(tmp / 256);
  }
  const keyBytes = base32Decode(secretBase32);
  const keyBuf = keyBytes.buffer.slice(keyBytes.byteOffset, keyBytes.byteOffset + keyBytes.byteLength) as ArrayBuffer;
  const key = await crypto.subtle.importKey('raw', keyBuf, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const hmac = new Uint8Array(await crypto.subtle.sign('HMAC', key, counterBytes));
  const offset = hmac[hmac.length - 1] & 0x0f;
  const codeInt =
    (((hmac[offset] & 0x7f) << 24) |
      ((hmac[offset + 1] & 0xff) << 16) |
      ((hmac[offset + 2] & 0xff) << 8) |
      (hmac[offset + 3] & 0xff)) %
    1_000_000;
  return String(codeInt).padStart(6, '0');
}

export async function verifyTotpCode(secretBase32: string, code: string, nowMs = Date.now()): Promise<boolean> {
  for (const drift of [-30_000, 0, 30_000]) {
    const expected = await generateTotpCode(secretBase32, nowMs + drift);
    if (constantTimeEqual(encoder.encode(expected), encoder.encode(code.trim()))) {
      return true;
    }
  }
  return false;
}

/** Signed internal service-to-service HTTP headers with 5-minute replay guard */
export async function signInternalHeaders(params: {
  secret: string;
  method: string;
  path: string;
  bodyText?: string;
  timestampMs?: number;
}): Promise<Record<string, string>> {
  const ts = String(params.timestampMs ?? Date.now());
  const bodyHash = await sha256Hex(params.bodyText ?? '');
  const canonical = `${params.method.toUpperCase()}\n${params.path}\n${ts}\n${bodyHash}`;
  const sig = await signHmacSha256(params.secret, canonical);
  return {
    'X-VKShop-Timestamp': ts,
    'X-VKShop-Signature': sig,
  };
}

export async function verifyInternalHeaders(params: {
  secret: string;
  method: string;
  path: string;
  bodyText?: string;
  timestampHeader: string | null;
  signatureHeader: string | null;
  nowMs?: number;
}): Promise<boolean> {
  if (!params.timestampHeader || !params.signatureHeader) return false;
  const ts = Number(params.timestampHeader);
  const now = params.nowMs ?? Date.now();
  if (!Number.isFinite(ts) || Math.abs(now - ts) > 5 * 60_000) return false;
  const bodyHash = await sha256Hex(params.bodyText ?? '');
  const canonical = `${params.method.toUpperCase()}\n${params.path}\n${params.timestampHeader}\n${bodyHash}`;
  const expected = await signHmacSha256(params.secret, canonical);
  return constantTimeEqual(encoder.encode(expected), encoder.encode(params.signatureHeader));
}

export const ROLE_PERMISSIONS: Record<UserRole, string[]> = {
  customer: ['catalog:read', 'cart:*', 'orders:own', 'profile:own'],
  seller: ['seller:*', 'catalog:own', 'orders:own_store', 'verifiers:own_store', 'commissions:own'],
  verifier: ['payments:read', 'payments:verify', 'payments:reject', 'orders:verify'],
  payment_verifier: ['payments:read', 'payments:verify', 'payments:reject', 'payments:escalate'],
  sub_admin: [
    'catalog:*',
    'orders:read',
    'orders:update',
    'sellers:review',
    'banners:*',
    'complaints:*',
    'whatsapp:*',
    'analytics:read',
  ],
  admin: [
    'catalog:*',
    'orders:read',
    'orders:update',
    'inventory:*',
    'customers:read',
    'coupons:*',
    'sellers:*',
    'commissions:*',
    'banners:*',
    'complaints:*',
    'whatsapp:*',
    'analytics:read',
  ],
  super_admin: ['*'],
};

export function hasPermission(role: UserRole, required: string, customPermissions?: string[]): boolean {
  const perms = customPermissions && customPermissions.length > 0 ? customPermissions : (ROLE_PERMISSIONS[role] ?? []);
  if (perms.includes('*') || perms.includes(required)) return true;
  const [prefix] = required.split(':');
  return perms.includes(`${prefix}:*`);
}
