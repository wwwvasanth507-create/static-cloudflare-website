import type { ConfiguredBucket } from '../types.ts';

export class BucketRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BucketRegistryError';
  }
}

const MB = 1024 * 1024;
const GB = 1024 * MB;

/**
 * CODE-DRIVEN MULTI-BUCKET REGISTRY
 * ==================================
 * Policy enforced by `validateBucketRegistry`:
 *   1. Each Cloudflare Account ID (`accountId`) can strictly own AT MOST ONE R2 bucket.
 *   2. Admins can add N buckets below (each tied to its own distinct Cloudflare account)
 *      either via Wrangler `r2_buckets` bindings (`driver: 'binding'`) or via R2 S3 API
 *      credentials (`driver: 's3'` + `<PREFIX>_ACCESS_KEY_ID` / `<PREFIX>_SECRET_ACCESS_KEY`).
 *
 * Example — adding a 2nd Cloudflare account & bucket via code:
 *   {
 *     id: 'bucket-2',
 *     label: 'Secondary Account R2 Store',
 *     accountId: 'your-second-cloudflare-account-id',
 *     bucketName: 'edgekart-store-2',
 *     driver: 's3',
 *     s3SecretPrefix: 'R2_ACC2',
 *     defaultMaxBytes: 5 * GB,
 *   },
 */
export const CONFIGURED_BUCKETS: ConfiguredBucket[] = [
  {
    id: 'bucket-1',
    label: 'Primary Cloudflare R2 Store',
    accountId: 'cf-account-primary',
    bucketName: 'edgekart-store-1',
    driver: 'binding',
    bindingName: 'R2_BUCKET_1',
    defaultMaxBytes: 2 * GB,
  },
];

export function resolveBucketRegistry(
  buckets: ConfiguredBucket[] = CONFIGURED_BUCKETS,
  primaryAccountId?: string
): ConfiguredBucket[] {
  const resolved = buckets.map((bucket, idx) =>
    idx === 0 && primaryAccountId && bucket.accountId === 'cf-account-primary'
      ? { ...bucket, accountId: primaryAccountId }
      : { ...bucket }
  );
  validateBucketRegistry(resolved);
  return resolved;
}

export function validateBucketRegistry(buckets: ConfiguredBucket[]): void {
  if (!Array.isArray(buckets) || buckets.length === 0) {
    throw new BucketRegistryError('At least one Cloudflare R2 bucket must be configured.');
  }

  const seenIds = new Set<string>();
  const seenAccounts = new Map<string, string>();
  const seenBindings = new Set<string>();

  for (const bucket of buckets) {
    const id = bucket.id.trim();
    const accountId = bucket.accountId.trim().toLowerCase();
    const bucketName = bucket.bucketName.trim();

    if (!id || !/^[a-z0-9-]+$/i.test(id)) {
      throw new BucketRegistryError(`Invalid bucket id "${bucket.id}". Use alphanumeric/hyphen characters.`);
    }
    if (seenIds.has(id)) {
      throw new BucketRegistryError(`Duplicate bucket id "${id}" in CONFIGURED_BUCKETS.`);
    }
    seenIds.add(id);

    if (!accountId) {
      throw new BucketRegistryError(`Bucket "${id}" must specify a Cloudflare accountId.`);
    }
    const existingForAccount = seenAccounts.get(accountId);
    if (existingForAccount) {
      throw new BucketRegistryError(
        `Cloudflare account "${bucket.accountId}" already owns bucket "${existingForAccount}". Strictly one R2 bucket per Cloudflare account is permitted.`
      );
    }
    seenAccounts.set(accountId, id);

    if (!bucketName) {
      throw new BucketRegistryError(`Bucket "${id}" must specify a bucketName.`);
    }

    if (!Number.isFinite(bucket.defaultMaxBytes) || bucket.defaultMaxBytes < MB) {
      throw new BucketRegistryError(
        `Bucket "${id}" defaultMaxBytes must be at least 1 MB (${MB} bytes).`
      );
    }

    if (bucket.driver === 'binding') {
      if (!bucket.bindingName) {
        throw new BucketRegistryError(`Bucket "${id}" with driver "binding" requires bindingName.`);
      }
      if (seenBindings.has(bucket.bindingName)) {
        throw new BucketRegistryError(`Duplicate bindingName "${bucket.bindingName}".`);
      }
      seenBindings.add(bucket.bindingName);
    } else if (bucket.driver === 's3') {
      if (!bucket.s3SecretPrefix) {
        throw new BucketRegistryError(`Bucket "${id}" with driver "s3" requires s3SecretPrefix.`);
      }
    } else {
      throw new BucketRegistryError(`Unsupported driver for bucket "${id}".`);
    }
  }
}
