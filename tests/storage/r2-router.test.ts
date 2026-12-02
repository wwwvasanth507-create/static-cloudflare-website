import { describe, expect, it } from 'vitest';
import {
  R2StorageRouter,
  buildStorageObjectKey,
  presignS3Url,
  sha256HexBytes,
  validateMagicBytes,
} from '@vkshop/storage';
import { createVkshopTestHarness } from '../helpers/test-env.ts';

describe('Storage: Multi-Account R2 Router, Failover, Multipart & Integrity', () => {
  it('validates magic bytes and generates deterministic object keys', () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(validateMagicBytes(pngBytes, 'image/png')).toBe(true);
    expect(validateMagicBytes(new TextEncoder().encode('<script>alert(1)</script>'), 'image/png')).toBe(false);
    expect(buildStorageObjectKey('product_image', 'prd-1', 'obj-1', 'image/png')).toBe(
      'products/prd-1/images/obj-1.png'
    );
  });

  it('routes uploads across accounts, fails over when primary bucket fails, and verifies checksums', async () => {
    const { env } = await createVkshopTestHarness();

    await env.DB_CONTROL.batch([
      env.DB_CONTROL.prepare(
        `INSERT INTO cloudflare_accounts (id, account_name, cloudflare_account_id, credential_ref, priority)
         VALUES ('acc-1', 'Primary Account', 'cf-acc-1', 'cred_acc_1', 1),
                ('acc-2', 'Backup Account', 'cf-acc-2', 'cred_acc_2', 2)`
      ),
      env.DB_CONTROL.prepare(
        `INSERT INTO storage_buckets (id, account_uuid, bucket_name, endpoint_url, credential_ref, max_capacity_bytes, priority)
         VALUES ('bkt-1', 'acc-1', 'vkshop-b1', 'https://cf-acc-1.r2.cloudflarestorage.com', 'cred_acc_1', 10485760, 1),
                ('bkt-2', 'acc-2', 'vkshop-b2', 'https://cf-acc-2.r2.cloudflarestorage.com', 'cred_acc_2', 10485760, 2)`
      ),
    ]);

    const calls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('cf-acc-1')) {
        return new Response('Bucket offline', { status: 503 });
      }
      return new Response('', { status: 200 });
    };

    const router = new R2StorageRouter({
      controlDb: env.DB_CONTROL,
      resolveCredentials: (ref) => ({ accessKeyId: `${ref}_ak`, secretAccessKey: `${ref}_sk` }),
      fetchFn: mockFetch,
    });

    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const uploaded = await router.uploadBytesWithFailover({
      requesterId: 'adm-1',
      category: 'product_image',
      entityType: 'product',
      entityId: 'prd-1',
      mimeType: 'image/png',
      bytes: png,
    });

    expect(uploaded.bucketId).toBe('bkt-2');
    expect(calls.length).toBe(2);

    const b1 = await env.DB_CONTROL.prepare('SELECT health_status, reserved_bytes FROM storage_buckets WHERE id = ?')
      .bind('bkt-1')
      .first<{ health_status: string; reserved_bytes: number }>();
    expect(b1?.health_status).toBe('degraded');
    expect(b1?.reserved_bytes).toBe(0);

    const b2 = await env.DB_CONTROL.prepare('SELECT used_bytes, reserved_bytes FROM storage_buckets WHERE id = ?')
      .bind('bkt-2')
      .first<{ used_bytes: number; reserved_bytes: number }>();
    expect(b2?.used_bytes).toBe(png.byteLength);
    expect(b2?.reserved_bytes).toBe(0);
  });

  it('rejects checksum mismatches and cleans up expired reservations', async () => {
    const { env } = await createVkshopTestHarness();
    await env.DB_CONTROL.batch([
      env.DB_CONTROL.prepare(
        `INSERT INTO cloudflare_accounts (id, account_name, cloudflare_account_id, credential_ref, priority)
         VALUES ('acc-1', 'Primary', 'cf-acc-1', 'cred_1', 1)`
      ),
      env.DB_CONTROL.prepare(
        `INSERT INTO storage_buckets (id, account_uuid, bucket_name, endpoint_url, credential_ref, max_capacity_bytes, priority)
         VALUES ('bkt-1', 'acc-1', 'vkshop-b1', 'https://cf-acc-1.r2.cloudflarestorage.com', 'cred_1', 2097152, 1)`
      ),
    ]);

    const router = new R2StorageRouter({
      controlDb: env.DB_CONTROL,
      resolveCredentials: () => ({ accessKeyId: 'ak', secretAccessKey: 'sk' }),
    });

    const data = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const validSum = await sha256HexBytes(data);
    const resv = await router.reserveAndPresignUpload({
      requesterId: 'adm-1',
      category: 'product_image',
      entityType: 'product',
      entityId: 'prd-2',
      mimeType: 'image/png',
      sizeBytes: data.byteLength,
      checksumSha256: validSum,
    });
    expect(resv.presignedPutUrl).toContain('X-Amz-Signature=');

    await expect(
      router.commitReservedUpload({
        reservationId: resv.reservationId,
        objectId: resv.objectId,
        verifiedSizeBytes: data.byteLength,
        verifiedChecksumSha256: '0'.repeat(64),
      })
    ).rejects.toThrow(/checksum mismatch/i);

    // Force expiry and test cleanup
    await env.DB_CONTROL.prepare('UPDATE storage_reservations SET expires_at = ? WHERE id = ?')
      .bind('2020-01-01T00:00:00.000Z', resv.reservationId)
      .run();
    const cleaned = await router.cleanupExpiredReservations();
    expect(cleaned).toBe(1);
  });

  it('supports multipart upload init, part presigning, and completion over R2 S3 API', async () => {
    const { env } = await createVkshopTestHarness();
    await env.DB_CONTROL.batch([
      env.DB_CONTROL.prepare(
        `INSERT INTO cloudflare_accounts (id, account_name, cloudflare_account_id, credential_ref, priority)
         VALUES ('acc-1', 'Primary', 'cf-acc-1', 'cred_1', 1)`
      ),
      env.DB_CONTROL.prepare(
        `INSERT INTO storage_buckets (id, account_uuid, bucket_name, endpoint_url, credential_ref, max_capacity_bytes, priority)
         VALUES ('bkt-1', 'acc-1', 'vkshop-b1', 'https://cf-acc-1.r2.cloudflarestorage.com', 'cred_1', 104857600, 1)`
      ),
    ]);

    const router = new R2StorageRouter({
      controlDb: env.DB_CONTROL,
      resolveCredentials: () => ({ accessKeyId: 'ak', secretAccessKey: 'sk' }),
      fetchFn: async (url) => {
        if (String(url).includes('?uploads')) {
          return new Response('<InitiateMultipartUploadResult><UploadId>up_123</UploadId></InitiateMultipartUploadResult>', {
            status: 200,
          });
        }
        return new Response('<CompleteMultipartUploadResult/>', { status: 200 });
      },
    });

    const { uploadId } = await router.initiateMultipartUpload({
      bucketId: 'bkt-1',
      objectKey: 'products/p1/videos/v1.mp4',
      mimeType: 'video/mp4',
    });
    expect(uploadId).toBe('up_123');

    const partUrl = await router.presignMultipartPart({
      bucketId: 'bkt-1',
      objectKey: 'products/p1/videos/v1.mp4',
      uploadId,
      partNumber: 1,
    });
    expect(partUrl).toContain('partNumber=1');

    await expect(
      router.completeMultipartUpload({
        bucketId: 'bkt-1',
        objectKey: 'products/p1/videos/v1.mp4',
        uploadId,
        parts: [{ partNumber: 1, etag: '"abc"' }],
      })
    ).resolves.toBeUndefined();

    const readUrl = await presignS3Url({
      method: 'GET',
      url: 'https://cf-acc-1.r2.cloudflarestorage.com/vkshop-b1/products/p1/videos/v1.mp4',
      expiresSeconds: 120,
      credentials: { accessKeyId: 'ak', secretAccessKey: 'sk' },
    });
    expect(readUrl).toContain('X-Amz-Signature=');
  });
});
