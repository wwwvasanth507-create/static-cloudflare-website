import { AppError } from '@vkshop/shared';
import { presignS3Url, sha256HexBytes, signS3Request, type S3Credentials } from './sigv4.ts';

export type StorageCategory =
  | 'product_image'
  | 'product_video'
  | 'product_document'
  | 'customer_upload'
  | 'order_invoice'
  | 'store_banner'
  | 'store_logo'
  | 'category_image'
  | 'other_media';

export interface StorageBucketRow {
  id: string;
  account_uuid: string;
  bucket_name: string;
  endpoint_url: string;
  credential_ref: string;
  max_capacity_bytes: number;
  used_bytes: number;
  reserved_bytes: number;
  priority: number;
  health_status: 'healthy' | 'degraded' | 'offline';
  is_enabled: number;
  is_private: number;
}

export interface StorageReservationRow {
  id: string;
  bucket_id: string;
  object_key: string;
  category: StorageCategory;
  reserved_bytes: number;
  expected_checksum_sha256: string;
  expected_mime_type: string;
  requester_id: string;
  status: 'RESERVED' | 'COMMITTED' | 'RELEASED' | 'EXPIRED' | 'FAILED';
  expires_at: string;
}

export interface CredentialResolver {
  (credentialRef: string): S3Credentials | null;
}

export function normalizeMimeType(claimedMime: string, bytes?: Uint8Array): string {
  const lower = (claimedMime || '').trim().toLowerCase();
  if (lower === 'image/jpg' || lower === 'image/pjpeg') return 'image/jpeg';
  if (lower && MIME_TO_EXT[lower]) return lower;
  if (bytes && bytes.byteLength >= 12) {
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
    if (
      String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) === 'RIFF' &&
      String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]) === 'WEBP'
    ) {
      return 'image/webp';
    }
  }
  return lower;
}

const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'application/pdf': 'pdf',
  'application/vnd.apple.mpegurl': 'm3u8',
};

/** Validates actual binary magic bytes so spoofed extensions/MIME types are rejected */
export function validateMagicBytes(bytes: Uint8Array, claimedMime: string): boolean {
  if (bytes.byteLength < 4) return false;
  if (claimedMime === 'image/jpeg') {
    return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (claimedMime === 'image/png') {
    return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  }
  if (claimedMime === 'image/gif') {
    return bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38;
  }
  if (claimedMime === 'image/webp') {
    if (bytes.byteLength < 12) return false;
    const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    const webp = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    return riff === 'RIFF' && webp === 'WEBP';
  }
  if (claimedMime === 'application/pdf') {
    return String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) === '%PDF';
  }
  if (claimedMime === 'video/mp4') {
    if (bytes.byteLength < 8) return false;
    return String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]) === 'ftyp';
  }
  if (claimedMime === 'video/webm') {
    return bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
  }
  if (claimedMime === 'application/vnd.apple.mpegurl') {
    const head = new TextDecoder().decode(bytes.slice(0, 7));
    return head === '#EXTM3U';
  }
  return false;
}

export function buildStorageObjectKey(
  category: StorageCategory,
  entityId: string,
  objectId: string,
  mimeType: string
): string {
  const ext = MIME_TO_EXT[mimeType] || 'bin';
  const cleanEntity = entityId.replace(/[^a-zA-Z0-9_-]/g, '');
  const cleanObj = objectId.replace(/[^a-zA-Z0-9_-]/g, '');

  switch (category) {
    case 'product_image':
      return `products/${cleanEntity}/images/${cleanObj}.${ext}`;
    case 'product_video':
      return `products/${cleanEntity}/videos/${cleanObj}.${ext}`;
    case 'product_document':
      return `products/${cleanEntity}/documents/${cleanObj}.${ext}`;
    case 'order_invoice':
      return `documents/orders/${cleanEntity}/${cleanObj}.${ext}`;
    case 'store_banner':
      return `banners/${cleanObj}.${ext}`;
    case 'store_logo':
      return `stores/${cleanEntity}/logo/${cleanObj}.${ext}`;
    case 'category_image':
      return `categories/${cleanEntity}/${cleanObj}.${ext}`;
    default:
      return `uploads/${cleanEntity}/${cleanObj}.${ext}`;
  }
}

export class R2StorageRouter {
  private controlDb: D1Database;
  private resolveCredentials: CredentialResolver;
  private primaryBinding?: R2Bucket;
  private fetchFn: typeof fetch;

  constructor(params: {
    controlDb: D1Database;
    resolveCredentials: CredentialResolver;
    primaryBinding?: R2Bucket;
    fetchFn?: typeof fetch;
  }) {
    this.controlDb = params.controlDb;
    this.resolveCredentials = params.resolveCredentials;
    this.primaryBinding = params.primaryBinding;
    this.fetchFn = params.fetchFn ?? fetch;
  }

  private bucketObjectUrl(bucket: StorageBucketRow, objectKey: string): string {
    const cleanBase = bucket.endpoint_url.replace(/\/+$/, '');
    const cleanKey = objectKey.replace(/^\/+/, '');
    return `${cleanBase}/${bucket.bucket_name}/${cleanKey}`;
  }

  async cleanupExpiredReservations(): Promise<number> {
    const nowIso = new Date().toISOString();
    const expired = await this.controlDb
      .prepare(
        `SELECT id, bucket_id, reserved_bytes FROM storage_reservations
         WHERE status = 'RESERVED' AND expires_at < ?`
      )
      .bind(nowIso)
      .all<{ id: string; bucket_id: string; reserved_bytes: number }>();

    let releasedCount = 0;
    for (const row of expired.results ?? []) {
      await this.controlDb.batch([
        this.controlDb
          .prepare(`UPDATE storage_reservations SET status = 'EXPIRED' WHERE id = ? AND status = 'RESERVED'`)
          .bind(row.id),
        this.controlDb
          .prepare(
            `UPDATE storage_buckets
             SET reserved_bytes = MAX(0, reserved_bytes - ?)
             WHERE id = ?`
          )
          .bind(row.reserved_bytes, row.bucket_id),
      ]);
      releasedCount += 1;
    }
    return releasedCount;
  }

  async listEligibleBuckets(requiredBytes: number): Promise<StorageBucketRow[]> {
    const res = await this.controlDb
      .prepare(
        `SELECT * FROM storage_buckets
         WHERE is_enabled = 1
           AND health_status = 'healthy'
           AND (max_capacity_bytes - used_bytes - reserved_bytes) >= ?
         ORDER BY priority ASC, (max_capacity_bytes - used_bytes - reserved_bytes) DESC`
      )
      .bind(requiredBytes)
      .all<StorageBucketRow>();
    return res.results ?? [];
  }

  /**
   * Steps 6-11 of the routing algorithm:
   * Select eligible bucket, atomically reserve capacity, and generate a short-lived presigned PUT URL.
   */
  async reserveAndPresignUpload(params: {
    requesterId: string;
    category: StorageCategory;
    entityType: string;
    entityId: string;
    mimeType: string;
    sizeBytes: number;
    checksumSha256: string;
    uploadMode?: 'single' | 'multipart';
    ttlSeconds?: number;
  }): Promise<{
    reservationId: string;
    objectId: string;
    bucketId: string;
    objectKey: string;
    presignedPutUrl: string | null;
    expiresAt: string;
  }> {
    if (!MIME_TO_EXT[params.mimeType]) {
      throw new AppError(`Unsupported file type: ${params.mimeType}`, 400, 'INVALID_MIME_TYPE');
    }
    if (params.sizeBytes <= 0 || params.sizeBytes > 500 * 1024 * 1024) {
      throw new AppError('File size must be between 1 byte and 500 MB.', 400, 'INVALID_FILE_SIZE');
    }

    await this.cleanupExpiredReservations();
    const candidates = await this.listEligibleBuckets(params.sizeBytes);
    if (candidates.length === 0) {
      throw new AppError(
        'No healthy R2 storage buckets have sufficient remaining capacity.',
        507,
        'STORAGE_CAPACITY_EXHAUSTED'
      );
    }

    const objectId = crypto.randomUUID();
    const objectKey = buildStorageObjectKey(params.category, params.entityId, objectId, params.mimeType);
    const expiresAt = new Date(Date.now() + (params.ttlSeconds ?? 300) * 1000).toISOString();

    for (const bucket of candidates) {
      const reservationId = `res_${crypto.randomUUID()}`;
      try {
        // Atomic capacity check + reservation inside Control D1
        const updateRes = await this.controlDb
          .prepare(
            `UPDATE storage_buckets
             SET reserved_bytes = reserved_bytes + ?
             WHERE id = ?
               AND is_enabled = 1
               AND health_status = 'healthy'
               AND (max_capacity_bytes - used_bytes - reserved_bytes) >= ?`
          )
          .bind(params.sizeBytes, bucket.id, params.sizeBytes)
          .run();

        if ((updateRes.meta.changes ?? 0) === 0) {
          continue;
        }

        const dbCategory = params.category === 'store_logo' ? 'store_banner' : params.category;

        await this.controlDb.batch([
          this.controlDb
            .prepare(
              `INSERT INTO storage_reservations
               (id, bucket_id, object_key, category, reserved_bytes, expected_checksum_sha256, expected_mime_type, requester_id, status, expires_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'RESERVED', ?)`
            )
            .bind(
              reservationId,
              bucket.id,
              objectKey,
              dbCategory,
              params.sizeBytes,
              params.checksumSha256.toLowerCase(),
              params.mimeType,
              params.requesterId,
              expiresAt
            ),
          this.controlDb
            .prepare(
              `INSERT INTO storage_objects
               (id, bucket_id, object_key, category, entity_type, entity_id, mime_type, size_bytes, checksum_sha256, upload_mode, status, uploaded_by)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)`
            )
            .bind(
              objectId,
              bucket.id,
              objectKey,
              dbCategory,
              params.entityType,
              params.entityId,
              params.mimeType,
              params.sizeBytes,
              params.checksumSha256.toLowerCase(),
              params.uploadMode ?? 'single',
              params.requesterId
            ),
        ]);

        const creds = this.resolveCredentials(bucket.credential_ref);
        const presignedPutUrl = creds
          ? await presignS3Url({
              method: 'PUT',
              url: this.bucketObjectUrl(bucket, objectKey),
              expiresSeconds: params.ttlSeconds ?? 300,
              credentials: creds,
            })
          : null;

        return {
          reservationId,
          objectId,
          bucketId: bucket.id,
          objectKey,
          presignedPutUrl,
          expiresAt,
        };
      } catch {
        continue;
      }
    }

    throw new AppError('Failed to reserve capacity on any eligible R2 bucket.', 507, 'RESERVATION_FAILED');
  }

  /**
   * Direct server-mediated upload with magic-byte & checksum validation + automatic retry across eligible buckets.
   */
  async uploadBytesWithFailover(params: {
    requesterId: string;
    category: StorageCategory;
    entityType: string;
    entityId: string;
    mimeType: string;
    bytes: Uint8Array;
    hlsManifestKey?: string;
  }): Promise<{ objectId: string; bucketId: string; objectKey: string; checksumSha256: string; sizeBytes: number }> {
    const mimeType = normalizeMimeType(params.mimeType, params.bytes);
    if (!validateMagicBytes(params.bytes, mimeType)) {
      throw new AppError(
        `File binary signature does not match claimed MIME type "${params.mimeType}".`,
        400,
        'INVALID_FILE_SIGNATURE'
      );
    }

    const checksumSha256 = await sha256HexBytes(params.bytes);
    const maxAttempts = 3;
    let lastError = 'Unknown upload failure';

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const reservation = await this.reserveAndPresignUpload({
        requesterId: params.requesterId,
        category: params.category,
        entityType: params.entityType,
        entityId: params.entityId,
        mimeType,
        sizeBytes: params.bytes.byteLength,
        checksumSha256,
      });

      const bucket = await this.controlDb
        .prepare('SELECT * FROM storage_buckets WHERE id = ?')
        .bind(reservation.bucketId)
        .first<StorageBucketRow>();
      if (!bucket) continue;

      try {
        const creds = this.resolveCredentials(bucket.credential_ref);
        if (creds) {
          const signed = await signS3Request({
            method: 'PUT',
            url: this.bucketObjectUrl(bucket, reservation.objectKey),
            body: params.bytes,
            contentType: mimeType,
            credentials: creds,
          });
          const buf = params.bytes.buffer.slice(
            params.bytes.byteOffset,
            params.bytes.byteOffset + params.bytes.byteLength
          ) as ArrayBuffer;
          const putRes = await this.fetchFn(signed.url, {
            method: 'PUT',
            headers: signed.headers,
            body: buf,
          });
          if (!putRes.ok) {
            throw new Error(`R2 PUT HTTP ${putRes.status}`);
          }
        } else if (this.primaryBinding && bucket.priority === 1) {
          await this.primaryBinding.put(reservation.objectKey, params.bytes, {
            httpMetadata: { contentType: mimeType },
          });
        } else {
          throw new Error(`No credentials or R2 binding available for bucket ${bucket.id}`);
        }

        // Steps 13-17: Commit metadata, release reservation, mark object ACTIVE
        await this.commitReservedUpload({
          reservationId: reservation.reservationId,
          objectId: reservation.objectId,
          verifiedSizeBytes: params.bytes.byteLength,
          verifiedChecksumSha256: checksumSha256,
          hlsManifestKey: params.hlsManifestKey,
        });

        return {
          objectId: reservation.objectId,
          bucketId: reservation.bucketId,
          objectKey: reservation.objectKey,
          checksumSha256,
          sizeBytes: params.bytes.byteLength,
        };
      } catch (err) {
        lastError = err instanceof Error ? err.message : 'Upload failed';
        await this.markReservationFailedAndDegradeBucket({
          reservationId: reservation.reservationId,
          objectId: reservation.objectId,
          bucketId: bucket.id,
          reservedBytes: params.bytes.byteLength,
          reason: lastError,
        });
      }
    }

    throw new AppError(`Storage upload failed after retries: ${lastError}`, 502, 'STORAGE_UPLOAD_FAILED');
  }

  async commitReservedUpload(params: {
    reservationId: string;
    objectId: string;
    verifiedSizeBytes: number;
    verifiedChecksumSha256: string;
    hlsManifestKey?: string;
  }): Promise<void> {
    const resRow = await this.controlDb
      .prepare('SELECT * FROM storage_reservations WHERE id = ? AND status = ?')
      .bind(params.reservationId, 'RESERVED')
      .first<StorageReservationRow>();
    if (!resRow) {
      throw new AppError('Storage reservation not found or already finalized.', 409, 'INVALID_RESERVATION');
    }
    if (resRow.reserved_bytes !== params.verifiedSizeBytes) {
      throw new AppError('Uploaded object size mismatch against reservation.', 400, 'SIZE_MISMATCH');
    }
    if (resRow.expected_checksum_sha256 !== params.verifiedChecksumSha256.toLowerCase()) {
      throw new AppError('Uploaded object SHA-256 checksum mismatch.', 400, 'CHECKSUM_MISMATCH');
    }

    await this.controlDb.batch([
      this.controlDb
        .prepare(`UPDATE storage_reservations SET status = 'COMMITTED' WHERE id = ?`)
        .bind(params.reservationId),
      this.controlDb
        .prepare(
          `UPDATE storage_buckets
           SET used_bytes = used_bytes + ?, reserved_bytes = MAX(0, reserved_bytes - ?)
           WHERE id = ?`
        )
        .bind(params.verifiedSizeBytes, resRow.reserved_bytes, resRow.bucket_id),
      this.controlDb
        .prepare(
          `UPDATE storage_objects
           SET status = 'ACTIVE', hls_manifest_key = COALESCE(?, hls_manifest_key), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           WHERE id = ?`
        )
        .bind(params.hlsManifestKey ?? null, params.objectId),
    ]);
  }

  async markReservationFailedAndDegradeBucket(params: {
    reservationId: string;
    objectId: string;
    bucketId: string;
    reservedBytes: number;
    reason: string;
  }): Promise<void> {
    await this.controlDb.batch([
      this.controlDb
        .prepare(`UPDATE storage_reservations SET status = 'FAILED' WHERE id = ? AND status = 'RESERVED'`)
        .bind(params.reservationId),
      this.controlDb
        .prepare(`UPDATE storage_buckets SET reserved_bytes = MAX(0, reserved_bytes - ?), health_status = 'degraded' WHERE id = ?`)
        .bind(params.reservedBytes, params.bucketId),
      this.controlDb
        .prepare(`UPDATE storage_objects SET status = 'FAILED', failure_reason = ? WHERE id = ?`)
        .bind(params.reason, params.objectId),
      this.controlDb
        .prepare(
          `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json)
           VALUES (?, 'storage-router', 'system', 'BUCKET_DEGRADED_ALERT', 'storage_bucket', ?, ?)`
        )
        .bind(`aud_${crypto.randomUUID()}`, params.bucketId, JSON.stringify({ reason: params.reason })),
    ]);
  }

  /** Multipart upload orchestration over R2 S3 API */
  async initiateMultipartUpload(params: {
    bucketId: string;
    objectKey: string;
    mimeType: string;
  }): Promise<{ uploadId: string }> {
    const bucket = await this.controlDb
      .prepare('SELECT * FROM storage_buckets WHERE id = ?')
      .bind(params.bucketId)
      .first<StorageBucketRow>();
    if (!bucket) throw new AppError('Bucket not found.', 404, 'BUCKET_NOT_FOUND');
    const creds = this.resolveCredentials(bucket.credential_ref);
    if (!creds) throw new AppError('S3 credentials missing for multipart upload.', 500, 'MISSING_S3_CREDS');

    const signed = await signS3Request({
      method: 'POST',
      url: `${this.bucketObjectUrl(bucket, params.objectKey)}?uploads`,
      contentType: params.mimeType,
      credentials: creds,
    });
    const res = await this.fetchFn(signed.url, { method: 'POST', headers: signed.headers });
    if (!res.ok) throw new AppError(`Initiate multipart upload failed (${res.status}).`, 502, 'MULTIPART_INIT_FAILED');
    const xml = await res.text();
    const match = xml.match(/<UploadId>([^<]+)<\/UploadId>/);
    if (!match) throw new AppError('R2 did not return an UploadId.', 502, 'MULTIPART_INVALID_XML');
    return { uploadId: match[1] };
  }

  async presignMultipartPart(params: {
    bucketId: string;
    objectKey: string;
    uploadId: string;
    partNumber: number;
  }): Promise<string> {
    const bucket = await this.controlDb
      .prepare('SELECT * FROM storage_buckets WHERE id = ?')
      .bind(params.bucketId)
      .first<StorageBucketRow>();
    if (!bucket) throw new AppError('Bucket not found.', 404, 'BUCKET_NOT_FOUND');
    const creds = this.resolveCredentials(bucket.credential_ref);
    if (!creds) throw new AppError('S3 credentials missing.', 500, 'MISSING_S3_CREDS');

    const url = `${this.bucketObjectUrl(bucket, params.objectKey)}?partNumber=${params.partNumber}&uploadId=${encodeURIComponent(params.uploadId)}`;
    return presignS3Url({ method: 'PUT', url, expiresSeconds: 900, credentials: creds });
  }

  async completeMultipartUpload(params: {
    bucketId: string;
    objectKey: string;
    uploadId: string;
    parts: Array<{ partNumber: number; etag: string }>;
  }): Promise<void> {
    const bucket = await this.controlDb
      .prepare('SELECT * FROM storage_buckets WHERE id = ?')
      .bind(params.bucketId)
      .first<StorageBucketRow>();
    if (!bucket) throw new AppError('Bucket not found.', 404, 'BUCKET_NOT_FOUND');
    const creds = this.resolveCredentials(bucket.credential_ref);
    if (!creds) throw new AppError('S3 credentials missing.', 500, 'MISSING_S3_CREDS');

    const partsXml = params.parts
      .sort((a, b) => a.partNumber - b.partNumber)
      .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.etag}</ETag></Part>`)
      .join('');
    const bodyXml = `<CompleteMultipartUpload>${partsXml}</CompleteMultipartUpload>`;

    const signed = await signS3Request({
      method: 'POST',
      url: `${this.bucketObjectUrl(bucket, params.objectKey)}?uploadId=${encodeURIComponent(params.uploadId)}`,
      body: bodyXml,
      contentType: 'application/xml',
      credentials: creds,
    });
    const res = await this.fetchFn(signed.url, { method: 'POST', headers: signed.headers, body: bodyXml });
    if (!res.ok) throw new AppError(`Complete multipart upload failed (${res.status}).`, 502, 'MULTIPART_COMPLETE_FAILED');
  }

  async abortMultipartUpload(params: {
    bucketId: string;
    objectKey: string;
    uploadId: string;
  }): Promise<void> {
    const bucket = await this.controlDb
      .prepare('SELECT * FROM storage_buckets WHERE id = ?')
      .bind(params.bucketId)
      .first<StorageBucketRow>();
    if (!bucket) return;
    const creds = this.resolveCredentials(bucket.credential_ref);
    if (!creds) return;

    const signed = await signS3Request({
      method: 'DELETE',
      url: `${this.bucketObjectUrl(bucket, params.objectKey)}?uploadId=${encodeURIComponent(params.uploadId)}`,
      credentials: creds,
    });
    await this.fetchFn(signed.url, { method: 'DELETE', headers: signed.headers });
  }

  async getSignedReadUrl(bucketId: string, objectKey: string, expiresSeconds = 300): Promise<string> {
    const bucket = await this.controlDb
      .prepare('SELECT * FROM storage_buckets WHERE id = ?')
      .bind(bucketId)
      .first<StorageBucketRow>();
    if (!bucket) throw new AppError('Bucket not found.', 404, 'BUCKET_NOT_FOUND');
    const creds = this.resolveCredentials(bucket.credential_ref);
    if (!creds) {
      throw new AppError('Private bucket read requires S3 credentials or gateway binding.', 500, 'MISSING_S3_CREDS');
    }
    return presignS3Url({
      method: 'GET',
      url: this.bucketObjectUrl(bucket, objectKey),
      expiresSeconds,
      credentials: creds,
    });
  }

  /**
   * Permanently deletes objects from R2 (primary binding or external S3/R2 buckets) and reclaims storage_objects / bucket used_bytes.
   */
  async deleteStoredObjects(params: { objectIds?: string[]; objectKeys?: string[] }): Promise<{ deletedCount: number; freedBytes: number }> {
    const ids = Array.from(new Set((params.objectIds ?? []).filter(Boolean)));
    const keys = Array.from(new Set((params.objectKeys ?? []).filter(Boolean)));
    if (ids.length === 0 && keys.length === 0) return { deletedCount: 0, freedBytes: 0 };

    const foundRows: Array<{ id: string; bucket_id: string; object_key: string; size_bytes: number }> = [];
    for (const id of ids) {
      const row = await this.controlDb
        .prepare('SELECT id, bucket_id, object_key, size_bytes FROM storage_objects WHERE id = ?')
        .bind(id)
        .first<{ id: string; bucket_id: string; object_key: string; size_bytes: number }>();
      if (row) foundRows.push(row);
    }
    for (const key of keys) {
      if (foundRows.some((r) => r.object_key === key || r.id === key)) continue;
      const row = await this.controlDb
        .prepare('SELECT id, bucket_id, object_key, size_bytes FROM storage_objects WHERE object_key = ? OR id = ?')
        .bind(key, key)
        .first<{ id: string; bucket_id: string; object_key: string; size_bytes: number }>();
      if (row) foundRows.push(row);
    }

    const bucketCache = new Map<string, StorageBucketRow | null>();
    const freedByBucket = new Map<string, number>();
    let deletedCount = 0;
    let freedBytes = 0;

    for (const obj of foundRows) {
      let bucket = bucketCache.get(obj.bucket_id);
      if (bucket === undefined) {
        bucket = await this.controlDb
          .prepare('SELECT * FROM storage_buckets WHERE id = ?')
          .bind(obj.bucket_id)
          .first<StorageBucketRow>();
        bucketCache.set(obj.bucket_id, bucket ?? null);
      }

      try {
        const creds = bucket ? this.resolveCredentials(bucket.credential_ref) : null;
        if (creds && bucket) {
          const signed = await signS3Request({
            method: 'DELETE',
            url: this.bucketObjectUrl(bucket, obj.object_key),
            credentials: creds,
          });
          await this.fetchFn(signed.url, { method: 'DELETE', headers: signed.headers }).catch(() => {});
        } else if (this.primaryBinding) {
          await this.primaryBinding.delete(obj.object_key).catch(() => {});
        }
      } catch {
        // Proceed with metadata cleanup even if R2 object was already absent
      }

      const sz = Math.max(0, Number(obj.size_bytes ?? 0));
      freedBytes += sz;
      freedByBucket.set(obj.bucket_id, (freedByBucket.get(obj.bucket_id) ?? 0) + sz);
      deletedCount += 1;
    }

    // Also attempt raw key deletion on primary R2 if not tracked in storage_objects
    if (this.primaryBinding) {
      for (const rawKey of keys) {
        if (!foundRows.some((r) => r.object_key === rawKey || r.id === rawKey)) {
          await this.primaryBinding.delete(rawKey).catch(() => {});
        }
      }
    }

    const stmts: D1PreparedStatement[] = [];
    for (const obj of foundRows) {
      stmts.push(this.controlDb.prepare('DELETE FROM storage_objects WHERE id = ?').bind(obj.id));
    }
    for (const [bId, bBytes] of freedByBucket.entries()) {
      if (bBytes > 0) {
        stmts.push(
          this.controlDb
            .prepare('UPDATE storage_buckets SET used_bytes = MAX(0, used_bytes - ?) WHERE id = ?')
            .bind(bBytes, bId)
        );
      }
    }
    if (stmts.length > 0) {
      await this.controlDb.batch(stmts);
    }

    return { deletedCount, freedBytes };
  }
}

export * from './sigv4.ts';
