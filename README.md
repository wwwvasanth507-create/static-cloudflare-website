# EdgeKart — Serverless E-Commerce on Cloudflare Workers + R2

A full-featured Amazon / Flipkart style e-commerce marketplace running completely on **Cloudflare Workers + Static Assets + Cloudflare R2**.

## Key Architecture & Bucket Policy

- **Strictly 1 R2 Bucket per Cloudflare Account**: `validateBucketRegistry()` in [src/config/buckets.ts](src/config/buckets.ts) enforces that no two configured buckets can share the same Cloudflare `accountId`.
- **Admin Adds *N* Buckets via Coding**: Add additional entries to `CONFIGURED_BUCKETS` in [src/config/buckets.ts](src/config/buckets.ts) (using either Wrangler `r2_buckets` bindings or `driver: 's3'` with Cloudflare R2 S3 API + WebCrypto AWS SigV4 signing in [src/storage/s3-sigv4.ts](src/storage/s3-sigv4.ts)).
- **Super Admin Bucket Size Controls**: Super Admin can set per-bucket max storage size (MB/GB) and enable/disable buckets from the Super Admin console (`PATCH /api/admin/buckets/:id`). Uploads exceeding available quota are rejected (`507 Insufficient Storage`), and deleting products reclaims R2 storage quota.

## Features

- **Amazon / Flipkart-Style Storefront**: Category strip, keyword search, price/rating/stock filters, sorting, product detail gallery, ratings & reviews, wishlist, slide-over cart drawer (`EDGE10` 10% promo code), and checkout + order tracking.
- **Seller Product Upload Portal**: Signed-in users upload multi-image products stored directly in Cloudflare R2 (`products/<productId>/...`) and served via `/api/media/:bucketId/...`.
- **Super Admin Console**: One-time Super Admin bootstrap (or `SUPER_ADMIN_EMAIL` / `SUPER_ADMIN_PASSWORD` secrets), live R2 usage progress bars, dynamic quota resizing, usage recalculation, and order status management.

## Adding *N* Buckets via Code

Edit `CONFIGURED_BUCKETS` in `src/config/buckets.ts`:

```ts
{
  id: 'bucket-2',
  label: 'Account 2 R2 Store',
  accountId: 'your-second-cloudflare-account-id', // Strictly unique per bucket
  bucketName: 'edgekart-store-2',
  driver: 's3',
  s3SecretPrefix: 'R2_ACC2',
  defaultMaxBytes: 5 * 1024 * 1024 * 1024,
}
```

Then configure the R2 API token secrets for Account 2:

```bash
npx wrangler secret put R2_ACC2_ACCESS_KEY_ID
npx wrangler secret put R2_ACC2_SECRET_ACCESS_KEY
```

## Setup & Deployment

1. Create your primary R2 bucket in Cloudflare:
   ```bash
   npx wrangler r2 bucket create edgekart-store-1
   ```
2. Set production auth secrets:
   ```bash
   npx wrangler secret put AUTH_SECRET
   npx wrangler secret put SUPER_ADMIN_EMAIL
   npx wrangler secret put SUPER_ADMIN_PASSWORD
   ```
3. Verify, test, and deploy:
   ```bash
   npm install
   npm run typecheck
   npm test
   npm run dev          # Cloudflare Wrangler dev server
   npm run preview:node # Optional Node.js local preview with in-memory R2
   npm run deploy       # Deploy to Cloudflare Workers
   ```
