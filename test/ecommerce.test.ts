import test from 'node:test';
import assert from 'node:assert/strict';

import { handleApiRequest } from '../src/index.ts';
import type { Env } from '../src/types.ts';
import { MemoryR2Bucket } from './helpers/mock-r2.ts';

function createTestEnv(): Env {
  return {
    APP_NAME: 'EdgeKart Test',
    PRIMARY_ACCOUNT_ID: 'acc-test-1',
    AUTH_SECRET: 'test-signing-secret-at-least-32-chars',
    R2_BUCKET_1: new MemoryR2Bucket() as unknown as R2Bucket,
  };
}

test('Full E-Commerce lifecycle: Admin bootstrap, quota setting, product upload to R2, cart order, and delete', async () => {
  const env = createTestEnv();

  // 1. Bootstrap Super Admin
  const bootRes = await handleApiRequest(
    new Request('https://edgekart.test/api/auth/bootstrap-admin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Root Admin', email: 'admin@edgekart.test', password: 'superpassword' }),
    }),
    env
  );
  assert.equal(bootRes.status, 201);
  const { token: adminToken } = (await bootRes.json()) as { token: string };
  assert.ok(adminToken);

  // Duplicate bootstrap is rejected
  const bootAgain = await handleApiRequest(
    new Request('https://edgekart.test/api/auth/bootstrap-admin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Rogue', email: 'rogue@edgekart.test', password: 'password123' }),
    }),
    env
  );
  assert.equal(bootAgain.status, 409);

  // 2. Register Seller/Customer user
  const regRes = await handleApiRequest(
    new Request('https://edgekart.test/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Alice Seller', email: 'alice@edgekart.test', password: 'alicepassword' }),
    }),
    env
  );
  assert.equal(regRes.status, 201);
  const { token: sellerToken } = (await regRes.json()) as { token: string };

  // Non-admin cannot change bucket size
  const forbiddenQuota = await handleApiRequest(
    new Request('https://edgekart.test/api/admin/buckets/bucket-1', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sellerToken}`,
      },
      body: JSON.stringify({ sizeValue: 50, unit: 'MB' }),
    }),
    env
  );
  assert.equal(forbiddenQuota.status, 403);

  // 3. Super Admin sets bucket-1 size to 2 MB
  const setQuotaRes = await handleApiRequest(
    new Request('https://edgekart.test/api/admin/buckets/bucket-1', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ sizeValue: 2, unit: 'MB', enabled: true }),
    }),
    env
  );
  assert.equal(setQuotaRes.status, 200);
  const quotaBody = (await setQuotaRes.json()) as { bucket: { maxBytes: number } };
  assert.equal(quotaBody.bucket.maxBytes, 2 * 1024 * 1024);

  // 4. Seller uploads a product with image to R2
  const form = new FormData();
  form.set('title', 'Quantum Mechanical Keyboard');
  form.set('brand', 'KeyPro');
  form.set('category', 'Gaming');
  form.set('price', '100');
  form.set('mrp', '140');
  form.set('stock', '5');
  form.set('description', 'Compact wireless mechanical keyboard stored in R2.');
  form.set('highlights', 'Hot-swap\nRGB');
  form.append('images', new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'kb.png', { type: 'image/png' }));

  const uploadRes = await handleApiRequest(
    new Request('https://edgekart.test/api/products', {
      method: 'POST',
      headers: { Authorization: `Bearer ${sellerToken}` },
      body: form,
    }),
    env
  );
  assert.equal(uploadRes.status, 201);
  const { product } = (await uploadRes.json()) as {
    product: { id: string; bucketId: string; images: Array<{ url: string }> };
  };
  assert.equal(product.bucketId, 'bucket-1');
  assert.equal(product.images.length, 1);

  // 5. Verify uploaded image is served directly from R2 via /api/media/:bucketId/:key
  const mediaRes = await handleApiRequest(
    new Request(`https://edgekart.test${product.images[0].url}`),
    env
  );
  assert.equal(mediaRes.status, 200);
  assert.equal(mediaRes.headers.get('Content-Type'), 'image/png');
  assert.equal(mediaRes.headers.get('X-EdgeKart-Bucket'), 'bucket-1');

  // 6. Verify oversize upload exceeding 2 MB Super Admin quota is blocked with 507
  const hugeForm = new FormData();
  hugeForm.set('title', 'Too Large Item');
  hugeForm.set('brand', 'Big');
  hugeForm.set('category', 'Electronics');
  hugeForm.set('price', '50');
  hugeForm.append(
    'images',
    new File([new Uint8Array(2 * 1024 * 1024 + 1024)], 'huge.png', { type: 'image/png' })
  );
  const blockedUpload = await handleApiRequest(
    new Request('https://edgekart.test/api/products', {
      method: 'POST',
      headers: { Authorization: `Bearer ${sellerToken}` },
      body: hugeForm,
    }),
    env
  );
  assert.equal(blockedUpload.status, 507);

  // 7. Place order with EDGE10 promo code
  const orderRes = await handleApiRequest(
    new Request('https://edgekart.test/api/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sellerToken}`,
      },
      body: JSON.stringify({
        items: [{ productId: product.id, quantity: 2 }],
        promoCode: 'EDGE10',
        paymentMethod: 'upi',
        shippingAddress: {
          fullName: 'Alice Seller',
          phone: '9999999999',
          line1: '100 Edge Way',
          city: 'Austin',
          state: 'TX',
          postalCode: '78701',
        },
      }),
    }),
    env
  );
  assert.equal(orderRes.status, 201);
  const { order } = (await orderRes.json()) as { order: { total: number; discount: number } };
  assert.equal(order.discount, 20);
  assert.equal(order.total, 180);

  // 8. Delete product and verify image disappears from R2
  const delRes = await handleApiRequest(
    new Request(`https://edgekart.test/api/products/${product.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${sellerToken}` },
    }),
    env
  );
  assert.equal(delRes.status, 200);

  const missingMedia = await handleApiRequest(
    new Request(`https://edgekart.test${product.images[0].url}`),
    env
  );
  assert.equal(missingMedia.status, 404);
});
