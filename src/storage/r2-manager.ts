import { resolveBucketRegistry } from '../config/buckets.ts';
import type {
  BucketStatusView,
  BucketUsageStats,
  ConfiguredBucket,
  Env,
  SystemStateDocument,
} from '../types.ts';
import { signR2S3Request } from './s3-sigv4.ts';

export class StorageQuotaError extends Error {
  status: number;
  constructor(message: string, status = 507) {
    super(message);
    this.name = 'StorageQuotaError';
    this.status = status;
  }
}

export interface StoredObjectPayload {
  body: ArrayBuffer;
  contentType: string;
  sizeBytes: number;
}

export interface BucketAdapter {
  id: string;
  config: ConfiguredBucket;
  isAvailable(): boolean;
  put(key: string, data: ArrayBuffer | Uint8Array | string, contentType: string): Promise<number>;
  get(key: string): Promise<StoredObjectPayload | null>;
  delete(key: string): Promise<void>;
  listKeys(prefix?: string): Promise<Array<{ key: string; size: number }>>;
}

function toUint8Array(data: ArrayBuffer | Uint8Array | string): Uint8Array {
  if (typeof data === 'string') return new TextEncoder().encode(data);
  if (data instanceof Uint8Array) return data;
  return new Uint8Array(data);
}

class NativeR2Adapter implements BucketAdapter {
  id: string;
  config: ConfiguredBucket;
  private r2: R2Bucket | undefined;

  constructor(config: ConfiguredBucket, r2: R2Bucket | undefined) {
    this.id = config.id;
    this.config = config;
    this.r2 = r2;
  }

  isAvailable(): boolean {
    return Boolean(this.r2);
  }

  async put(key: string, data: ArrayBuffer | Uint8Array | string, contentType: string): Promise<number> {
    if (!this.r2) throw new Error(`R2 binding "${this.config.bindingName}" is not bound in Env.`);
    const bytes = toUint8Array(data);
    await this.r2.put(key, bytes, { httpMetadata: { contentType } });
    return bytes.byteLength;
  }

  async get(key: string): Promise<StoredObjectPayload | null> {
    if (!this.r2) return null;
    const obj = await this.r2.get(key);
    if (!obj) return null;
    const body = await obj.arrayBuffer();
    return {
      body,
      contentType: obj.httpMetadata?.contentType || 'application/octet-stream',
      sizeBytes: obj.size ?? body.byteLength,
    };
  }

  async delete(key: string): Promise<void> {
    if (!this.r2) return;
    await this.r2.delete(key);
  }

  async listKeys(prefix = ''): Promise<Array<{ key: string; size: number }>> {
    if (!this.r2) return [];
    const results: Array<{ key: string; size: number }> = [];
    let cursor: string | undefined;
    do {
      const page = await this.r2.list({ prefix, cursor });
      for (const obj of page.objects) {
        results.push({ key: obj.key, size: obj.size });
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return results;
  }
}

class S3R2Adapter implements BucketAdapter {
  id: string;
  config: ConfiguredBucket;
  private accessKeyId: string | undefined;
  private secretAccessKey: string | undefined;
  private fetchFn: typeof fetch;

  constructor(config: ConfiguredBucket, env: Env, fetchFn: typeof fetch = fetch) {
    this.id = config.id;
    this.config = config;
    const prefix = config.s3SecretPrefix || '';
    this.accessKeyId = env[`${prefix}_ACCESS_KEY_ID`] as string | undefined;
    this.secretAccessKey = env[`${prefix}_SECRET_ACCESS_KEY`] as string | undefined;
    this.fetchFn = fetchFn;
  }

  isAvailable(): boolean {
    return Boolean(this.accessKeyId && this.secretAccessKey);
  }

  private objectUrl(key: string): string {
    const cleanKey = key.replace(/^\/+/, '');
    return `https://${this.config.accountId}.r2.cloudflarestorage.com/${this.config.bucketName}/${cleanKey}`;
  }

  async put(key: string, data: ArrayBuffer | Uint8Array | string, contentType: string): Promise<number> {
    if (!this.accessKeyId || !this.secretAccessKey) {
      throw new Error(`Missing S3 credentials for bucket "${this.id}" (${this.config.s3SecretPrefix}).`);
    }
    const bytes = toUint8Array(data);
    const signed = await signR2S3Request({
      method: 'PUT',
      endpointUrl: this.objectUrl(key),
      body: bytes,
      contentType,
      credentials: { accessKeyId: this.accessKeyId, secretAccessKey: this.secretAccessKey },
    });
    const bodyBuf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const res = await this.fetchFn(signed.url, {
      method: 'PUT',
      headers: signed.headers,
      body: bodyBuf,
    });
    if (!res.ok) {
      throw new Error(`R2 S3 PUT failed for "${this.id}/${key}" (${res.status}).`);
    }
    return bytes.byteLength;
  }

  async get(key: string): Promise<StoredObjectPayload | null> {
    if (!this.accessKeyId || !this.secretAccessKey) return null;
    const signed = await signR2S3Request({
      method: 'GET',
      endpointUrl: this.objectUrl(key),
      credentials: { accessKeyId: this.accessKeyId, secretAccessKey: this.secretAccessKey },
    });
    const res = await this.fetchFn(signed.url, { method: 'GET', headers: signed.headers });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`R2 S3 GET failed (${res.status}).`);
    const body = await res.arrayBuffer();
    return {
      body,
      contentType: res.headers.get('content-type') || 'application/octet-stream',
      sizeBytes: body.byteLength,
    };
  }

  async delete(key: string): Promise<void> {
    if (!this.accessKeyId || !this.secretAccessKey) return;
    const signed = await signR2S3Request({
      method: 'DELETE',
      endpointUrl: this.objectUrl(key),
      credentials: { accessKeyId: this.accessKeyId, secretAccessKey: this.secretAccessKey },
    });
    await this.fetchFn(signed.url, { method: 'DELETE', headers: signed.headers });
  }

  async listKeys(prefix = ''): Promise<Array<{ key: string; size: number }>> {
    if (!this.accessKeyId || !this.secretAccessKey) return [];
    const listUrl = `https://${this.config.accountId}.r2.cloudflarestorage.com/${this.config.bucketName}?list-type=2&prefix=${encodeURIComponent(prefix)}`;
    const signed = await signR2S3Request({
      method: 'GET',
      endpointUrl: listUrl,
      credentials: { accessKeyId: this.accessKeyId, secretAccessKey: this.secretAccessKey },
    });
    const res = await this.fetchFn(signed.url, { method: 'GET', headers: signed.headers });
    if (!res.ok) return [];
    const xml = await res.text();
    const entries: Array<{ key: string; size: number }> = [];
    const contentBlocks = xml.match(/<Contents>[\s\S]*?<\/Contents>/g) ?? [];
    for (const block of contentBlocks) {
      const keyMatch = block.match(/<Key>([^<]+)<\/Key>/);
      const sizeMatch = block.match(/<Size>(\d+)<\/Size>/);
      if (keyMatch) {
        entries.push({ key: keyMatch[1], size: sizeMatch ? Number(sizeMatch[1]) : 0 });
      }
    }
    return entries;
  }
}

const SYSTEM_STATE_KEY = '_system/bucket-state.json';

export class BucketPoolManager {
  readonly configs: ConfiguredBucket[];
  private adapters = new Map<string, BucketAdapter>();

  constructor(env: Env, customBuckets?: ConfiguredBucket[], fetchFn: typeof fetch = fetch) {
    this.configs = resolveBucketRegistry(customBuckets, env.PRIMARY_ACCOUNT_ID);
    for (const cfg of this.configs) {
      const adapter: BucketAdapter =
        cfg.driver === 'binding'
          ? new NativeR2Adapter(cfg, cfg.bindingName ? (env[cfg.bindingName] as R2Bucket | undefined) : undefined)
          : new S3R2Adapter(cfg, env, fetchFn);
      this.adapters.set(cfg.id, adapter);
    }
  }

  get primaryAdapter(): BucketAdapter {
    const first = this.adapters.get(this.configs[0].id);
    if (!first) throw new Error('Primary R2 bucket adapter missing.');
    return first;
  }

  getAdapter(bucketId: string): BucketAdapter | null {
    return this.adapters.get(bucketId) ?? null;
  }

  async readJson<T>(key: string, fallback: T): Promise<T> {
    const obj = await this.primaryAdapter.get(key);
    if (!obj) return fallback;
    try {
      return JSON.parse(new TextDecoder().decode(obj.body)) as T;
    } catch {
      return fallback;
    }
  }

  async writeJson(key: string, data: unknown): Promise<number> {
    return this.primaryAdapter.put(key, JSON.stringify(data, null, 2), 'application/json; charset=utf-8');
  }

  async getSystemState(): Promise<SystemStateDocument> {
    return this.readJson<SystemStateDocument>(SYSTEM_STATE_KEY, {
      bucketOverrides: {},
      bucketUsage: {},
    });
  }

  async saveSystemState(state: SystemStateDocument): Promise<void> {
    await this.writeJson(SYSTEM_STATE_KEY, state);
  }

  async getBucketStatuses(): Promise<BucketStatusView[]> {
    const state = await this.getSystemState();
    return this.configs.map((cfg) => {
      const adapter = this.adapters.get(cfg.id)!;
      const override = state.bucketOverrides[cfg.id];
      const usage: BucketUsageStats = state.bucketUsage[cfg.id] ?? {
        usedBytes: 0,
        objectCount: 0,
        productCount: 0,
      };
      const maxBytes = override?.maxBytes ?? cfg.defaultMaxBytes;
      const enabled = override ? override.enabled : true;
      const remainingBytes = Math.max(0, maxBytes - usage.usedBytes);
      const utilizationPercent =
        maxBytes > 0 ? Math.min(100, Number(((usage.usedBytes / maxBytes) * 100).toFixed(2))) : 100;

      return {
        id: cfg.id,
        label: cfg.label,
        accountId: cfg.accountId,
        bucketName: cfg.bucketName,
        driver: cfg.driver,
        configured: adapter.isAvailable(),
        enabled,
        maxBytes,
        usedBytes: usage.usedBytes,
        remainingBytes,
        utilizationPercent,
        objectCount: usage.objectCount,
        productCount: usage.productCount,
        updatedAt: override?.updatedAt ?? null,
      };
    });
  }

  async setBucketQuota(params: {
    bucketId: string;
    maxBytes: number;
    enabled?: boolean;
    adminEmail: string;
  }): Promise<BucketStatusView> {
    const cfg = this.configs.find((b) => b.id === params.bucketId);
    if (!cfg) {
      throw new Error(`Unknown bucket "${params.bucketId}".`);
    }
    const minBytes = 1024 * 1024; // 1 MB minimum
    const maxLimitBytes = 10 * 1024 * 1024 * 1024 * 1024; // 10 TB safety ceiling
    if (!Number.isFinite(params.maxBytes) || params.maxBytes < minBytes || params.maxBytes > maxLimitBytes) {
      throw new Error('Bucket size must be between 1 MB and 10 TB.');
    }

    const state = await this.getSystemState();
    const prev = state.bucketOverrides[cfg.id];
    state.bucketOverrides[cfg.id] = {
      maxBytes: Math.floor(params.maxBytes),
      enabled: params.enabled ?? prev?.enabled ?? true,
      updatedAt: new Date().toISOString(),
      updatedBy: params.adminEmail,
    };
    await this.saveSystemState(state);

    const all = await this.getBucketStatuses();
    return all.find((b) => b.id === cfg.id)!;
  }

  async selectBucketForUpload(requiredBytes: number, preferredBucketId?: string): Promise<BucketAdapter> {
    const statuses = await this.getBucketStatuses();
    const eligible = statuses
      .filter((s) => s.configured && s.enabled && s.usedBytes + requiredBytes <= s.maxBytes)
      .sort((a, b) => b.remainingBytes - a.remainingBytes);

    if (preferredBucketId) {
      const preferred = eligible.find((s) => s.id === preferredBucketId);
      if (preferred) return this.adapters.get(preferred.id)!;
      const target = statuses.find((s) => s.id === preferredBucketId);
      if (!target) throw new StorageQuotaError(`Requested bucket "${preferredBucketId}" does not exist.`, 400);
      if (!target.configured) throw new StorageQuotaError(`Bucket "${preferredBucketId}" credentials/binding not configured.`, 503);
      if (!target.enabled) throw new StorageQuotaError(`Bucket "${preferredBucketId}" is disabled by Super Admin.`, 403);
      throw new StorageQuotaError(
        `Bucket "${preferredBucketId}" quota exceeded (remaining ${(target.remainingBytes / (1024 * 1024)).toFixed(2)} MB).`,
        507
      );
    }

    if (eligible.length === 0) {
      const anyConfigured = statuses.some((s) => s.configured);
      if (!anyConfigured) {
        throw new StorageQuotaError('No R2 buckets are currently bound or configured.', 503);
      }
      throw new StorageQuotaError(
        'All configured R2 buckets have reached the Super Admin storage limit. Please contact Super Admin to increase bucket size or add another bucket.',
        507
      );
    }

    return this.adapters.get(eligible[0].id)!;
  }

  async adjustUsage(
    bucketId: string,
    deltaBytes: number,
    deltaObjects: number,
    deltaProducts: number
  ): Promise<void> {
    const state = await this.getSystemState();
    const cur = state.bucketUsage[bucketId] ?? { usedBytes: 0, objectCount: 0, productCount: 0 };
    state.bucketUsage[bucketId] = {
      usedBytes: Math.max(0, cur.usedBytes + deltaBytes),
      objectCount: Math.max(0, cur.objectCount + deltaObjects),
      productCount: Math.max(0, cur.productCount + deltaProducts),
    };
    await this.saveSystemState(state);
  }

  async recalculateUsageFromR2(): Promise<BucketStatusView[]> {
    const state = await this.getSystemState();
    for (const cfg of this.configs) {
      const adapter = this.adapters.get(cfg.id)!;
      if (!adapter.isAvailable()) continue;
      const keys = await adapter.listKeys('products/');
      const usedBytes = keys.reduce((sum, item) => sum + item.size, 0);
      const productMetadataCount = keys.filter((k) => k.key.endsWith('/product.json')).length;
      state.bucketUsage[cfg.id] = {
        usedBytes,
        objectCount: keys.length,
        productCount: productMetadataCount,
      };
    }
    await this.saveSystemState(state);
    return this.getBucketStatuses();
  }
}
