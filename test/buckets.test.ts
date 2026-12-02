import test from 'node:test';
import assert from 'node:assert/strict';

import { BucketRegistryError, validateBucketRegistry } from '../src/config/buckets.ts';
import { BucketPoolManager, StorageQuotaError } from '../src/storage/r2-manager.ts';
import { signR2S3Request } from '../src/storage/s3-sigv4.ts';
import type { ConfiguredBucket, Env } from '../src/types.ts';
import { MemoryR2Bucket } from './helpers/mock-r2.ts';

const MB = 1024 * 1024;

test('validateBucketRegistry strictly enforces 1 R2 bucket per Cloudflare account', () => {
  assert.throws(
    () =>
      validateBucketRegistry([
        {
          id: 'bucket-1',
          label: 'Primary',
          accountId: 'acc-111',
          bucketName: 'store-1',
          driver: 'binding',
          bindingName: 'R2_BUCKET_1',
          defaultMaxBytes: 100 * MB,
        },
        {
          id: 'bucket-2',
          label: 'Illegal Second Bucket on Same Account',
          accountId: 'acc-111',
          bucketName: 'store-2',
          driver: 's3',
          s3SecretPrefix: 'R2_ACC2',
          defaultMaxBytes: 100 * MB,
        },
      ]),
    (err: unknown) =>
      err instanceof BucketRegistryError &&
      /Strictly one R2 bucket per Cloudflare account is permitted/i.test(err.message)
  );
});

test('validateBucketRegistry accepts N buckets when each belongs to a distinct Cloudflare account', () => {
  assert.doesNotThrow(() =>
    validateBucketRegistry([
      {
        id: 'bucket-1',
        label: 'Account 1',
        accountId: 'acc-1',
        bucketName: 'store-1',
        driver: 'binding',
        bindingName: 'R2_BUCKET_1',
        defaultMaxBytes: 500 * MB,
      },
      {
        id: 'bucket-2',
        label: 'Account 2',
        accountId: 'acc-2',
        bucketName: 'store-2',
        driver: 's3',
        s3SecretPrefix: 'R2_ACC2',
        defaultMaxBytes: 500 * MB,
      },
      {
        id: 'bucket-3',
        label: 'Account 3',
        accountId: 'acc-3',
        bucketName: 'store-3',
        driver: 's3',
        s3SecretPrefix: 'R2_ACC3',
        defaultMaxBytes: 500 * MB,
      },
    ])
  );
});

test('BucketPoolManager routes uploads across N buckets and enforces Super Admin quota', async () => {
  const r2One = new MemoryR2Bucket() as unknown as R2Bucket;
  const r2Two = new MemoryR2Bucket() as unknown as R2Bucket;

  const customBuckets: ConfiguredBucket[] = [
    {
      id: 'bucket-1',
      label: 'Primary',
      accountId: 'acc-1',
      bucketName: 'store-1',
      driver: 'binding',
      bindingName: 'R2_BUCKET_1',
      defaultMaxBytes: 2 * MB,
    },
    {
      id: 'bucket-2',
      label: 'Secondary',
      accountId: 'acc-2',
      bucketName: 'store-2',
      driver: 'binding',
      bindingName: 'R2_BUCKET_2',
      defaultMaxBytes: 5 * MB,
    },
  ];

  const env: Env = {
    R2_BUCKET_1: r2One,
    R2_BUCKET_2: r2Two,
  };

  const pool = new BucketPoolManager(env, customBuckets);

  // Super Admin lowers bucket-1 quota to 1 MB and bucket-2 to 2 MB
  await pool.setBucketQuota({ bucketId: 'bucket-1', maxBytes: 1 * MB, adminEmail: 'admin@edgekart.test' });
  await pool.setBucketQuota({ bucketId: 'bucket-2', maxBytes: 2 * MB, adminEmail: 'admin@edgekart.test' });

  // bucket-2 has 2 MB free vs 1 MB on bucket-1 -> auto-selects bucket-2
  const chosen = await pool.selectBucketForUpload(1.5 * MB);
  assert.equal(chosen.id, 'bucket-2');

  // If requesting more than any bucket can hold -> throws StorageQuotaError (507)
  await assert.rejects(
    () => pool.selectBucketForUpload(3 * MB),
    (err: unknown) => err instanceof StorageQuotaError && err.status === 507
  );
});

test('signR2S3Request produces valid AWS4-HMAC-SHA256 headers for external R2 buckets', async () => {
  const signed = await signR2S3Request({
    method: 'PUT',
    endpointUrl: 'https://acc-2.r2.cloudflarestorage.com/edgekart-store-2/products/p1/img.png',
    body: new Uint8Array([1, 2, 3]),
    contentType: 'image/png',
    credentials: { accessKeyId: 'test-ak', secretAccessKey: 'test-sk' },
    now: new Date('2026-12-01T00:00:00.000Z'),
  });

  assert.match(signed.headers.Authorization, /^AWS4-HMAC-SHA256 Credential=test-ak\/20261201\/auto\/s3\/aws4_request/);
  assert.equal(signed.headers['x-amz-date'], '20261201T000000Z');
  assert.ok(signed.headers['x-amz-content-sha256'].length === 64);
});
