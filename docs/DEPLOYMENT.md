# VKSHOP Production Deployment Guide

## Prerequisites
1. Cloudflare account(s) authenticated via `npx wrangler login` or `CLOUDFLARE_API_TOKEN`.
2. Existing Cloudflare-managed domain DNS zone.
3. Razorpay and/or Cashfree sandbox/production credentials (optional if starting with Direct UPI QR).

## Step-by-Step Provisioning
1. Create the 6 D1 databases:
   ```bash
   node scripts/create-databases/index.mjs
   ```
   Copy the returned D1 UUIDs into `wrangler.jsonc`.
2. Create the primary R2 bucket and KV namespace:
   ```bash
   node scripts/create-buckets/index.mjs
   npx wrangler kv namespace create KV_CACHE
   ```
   Update `KV_CACHE` ID in `wrangler.jsonc`.
3. Configure Worker secrets (never commit these):
   ```bash
   npx wrangler secret put SESSION_SIGNING_SECRET
   npx wrangler secret put INTERNAL_SERVICE_SIGNING_SECRET
   npx wrangler secret put R2_ACCESS_KEY_IDS
   npx wrangler secret put R2_SECRET_ACCESS_KEYS
   npx wrangler secret put RAZORPAY_KEY_ID
   npx wrangler secret put RAZORPAY_KEY_SECRET
   npx wrangler secret put RAZORPAY_WEBHOOK_SECRET
   npx wrangler secret put CASHFREE_APP_ID
   npx wrangler secret put CASHFREE_SECRET_KEY
   npx wrangler secret put CASHFREE_WEBHOOK_SECRET
   ```
4. Apply D1 migrations remotely:
   ```bash
   npx wrangler d1 migrations apply vkshop-control --remote --config wrangler.jsonc
   npx wrangler d1 migrations apply vkshop-customers --remote --config wrangler.jsonc
   npx wrangler d1 migrations apply vkshop-catalog --remote --config wrangler.jsonc
   npx wrangler d1 migrations apply vkshop-orders --remote --config wrangler.jsonc
   npx wrangler d1 migrations apply vkshop-inventory --remote --config wrangler.jsonc
   npx wrangler d1 migrations apply vkshop-analytics --remote --config wrangler.jsonc
   ```
5. Build & deploy:
   ```bash
   npm run deploy
   ```
6. Open `/admin/` on your deployed Cloudflare domain to complete the one-time Super Admin bootstrap and register your R2 bucket(s) in the Resource Registry.
7. Verify health:
   ```bash
   APP_BASE_URL=https://your-domain.example node scripts/verify-deployment/index.mjs
   ```
