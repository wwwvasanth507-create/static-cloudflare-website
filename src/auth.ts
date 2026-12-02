import type { BucketPoolManager } from './storage/r2-manager.ts';
import type { Env, PublicUser, SessionTokenPayload, UserRecord, UserRole } from './types.ts';

const USERS_KEY = '_system/users.json';
const SESSION_COOKIE = 'edgekart_session';
const encoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(str: string): Uint8Array {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function getSigningSecret(env: Env): string {
  if (env.AUTH_SECRET && env.AUTH_SECRET.length >= 16) return env.AUTH_SECRET;
  // Deterministic fallback derived from configured bucket & app identifiers for local dev;
  // production deployments should always set AUTH_SECRET via `wrangler secret put AUTH_SECRET`.
  return `edgekart-dev-secret-${env.PRIMARY_ACCOUNT_ID || 'local'}-${env.APP_NAME || 'store'}`;
}

export async function hashPassword(password: string, existingSalt?: string): Promise<{ hash: string; salt: string }> {
  const saltBytes = existingSalt
    ? fromBase64Url(existingSalt)
    : crypto.getRandomValues(new Uint8Array(16));
  const saltBuf = saltBytes.buffer.slice(
    saltBytes.byteOffset,
    saltBytes.byteOffset + saltBytes.byteLength
  ) as ArrayBuffer;

  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );

  const derived = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: saltBuf,
      iterations: 100_000,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );

  return {
    hash: toBase64Url(new Uint8Array(derived)),
    salt: toBase64Url(saltBytes),
  };
}

export async function verifyPassword(password: string, hash: string, salt: string): Promise<boolean> {
  const computed = await hashPassword(password, salt);
  return timingSafeEqual(fromBase64Url(computed.hash), fromBase64Url(hash));
}

export async function createSessionToken(user: PublicUser, env: Env): Promise<string> {
  const payload: SessionTokenPayload = {
    sub: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    exp: Date.now() + 7 * 24 * 60 * 60 * 1000,
  };
  const encodedPayload = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(getSigningSecret(env)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(encodedPayload));
  return `${encodedPayload}.${toBase64Url(new Uint8Array(sig))}`;
}

export async function verifySessionToken(token: string, env: Env): Promise<SessionTokenPayload | null> {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encodedPayload, encodedSig] = parts;
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(getSigningSecret(env)),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const sigBytes = fromBase64Url(encodedSig);
    const sigBuf = sigBytes.buffer.slice(sigBytes.byteOffset, sigBytes.byteOffset + sigBytes.byteLength) as ArrayBuffer;
    const valid = await crypto.subtle.verify('HMAC', key, sigBuf, encoder.encode(encodedPayload));
    if (!valid) return null;

    const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(encodedPayload))) as SessionTokenPayload;
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

export function extractTokenFromRequest(request: Request): string | null {
  const authHeader = request.headers.get('Authorization');
  if (authHeader?.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  const cookie = request.headers.get('Cookie') ?? '';
  for (const part of cookie.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === SESSION_COOKIE) {
      return decodeURIComponent(rest.join('='));
    }
  }
  return null;
}

export function buildSessionCookie(token: string, maxAgeSeconds = 7 * 24 * 3600): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

export function toPublicUser(user: UserRecord): PublicUser {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    createdAt: user.createdAt,
  };
}

export async function listUsers(pool: BucketPoolManager): Promise<UserRecord[]> {
  return pool.readJson<UserRecord[]>(USERS_KEY, []);
}

export async function hasSuperAdmin(pool: BucketPoolManager, env: Env): Promise<boolean> {
  if (env.SUPER_ADMIN_EMAIL && env.SUPER_ADMIN_PASSWORD) return true;
  const users = await listUsers(pool);
  return users.some((u) => u.role === 'super_admin');
}

export async function registerUser(params: {
  pool: BucketPoolManager;
  name: string;
  email: string;
  password: string;
  role?: UserRole;
}): Promise<PublicUser> {
  const email = params.email.trim().toLowerCase();
  const name = params.name.trim();
  if (!name || name.length < 2) throw new Error('Name must be at least 2 characters.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Valid email address is required.');
  if (!params.password || params.password.length < 6) {
    throw new Error('Password must be at least 6 characters.');
  }

  const users = await listUsers(params.pool);
  if (users.some((u) => u.email === email)) {
    throw new Error('An account with this email already exists.');
  }

  const { hash, salt } = await hashPassword(params.password);
  const record: UserRecord = {
    id: `usr_${crypto.randomUUID().slice(0, 12)}`,
    name,
    email,
    role: params.role === 'super_admin' ? 'super_admin' : 'seller',
    passwordHash: hash,
    passwordSalt: salt,
    createdAt: new Date().toISOString(),
  };

  users.push(record);
  await params.pool.writeJson(USERS_KEY, users);
  return toPublicUser(record);
}

export async function authenticateUser(params: {
  pool: BucketPoolManager;
  env: Env;
  email: string;
  password: string;
}): Promise<PublicUser> {
  const email = params.email.trim().toLowerCase();

  // Check env-configured Super Admin credentials first if present
  if (
    params.env.SUPER_ADMIN_EMAIL &&
    params.env.SUPER_ADMIN_PASSWORD &&
    email === params.env.SUPER_ADMIN_EMAIL.trim().toLowerCase() &&
    params.password === params.env.SUPER_ADMIN_PASSWORD
  ) {
    return {
      id: 'usr_super_admin_env',
      name: 'Super Admin',
      email,
      role: 'super_admin',
      createdAt: new Date().toISOString(),
    };
  }

  const users = await listUsers(params.pool);
  const user = users.find((u) => u.email === email);
  if (!user) {
    throw new Error('Invalid email or password.');
  }
  const ok = await verifyPassword(params.password, user.passwordHash, user.passwordSalt);
  if (!ok) {
    throw new Error('Invalid email or password.');
  }
  return toPublicUser(user);
}

export async function getSessionUser(request: Request, env: Env): Promise<SessionTokenPayload | null> {
  const token = extractTokenFromRequest(request);
  if (!token) return null;
  return verifySessionToken(token, env);
}
