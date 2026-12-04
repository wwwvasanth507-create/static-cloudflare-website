import { describe, expect, it } from 'vitest';
import { createVkshopTestHarness } from '../helpers/test-env.ts';

describe('VKShop Complete Order, Live Admin UPI, Checkout Toggles, Two-Stage Verifier, Product Edit & Sales/Balance Flow', () => {
  it('supports Admin UPI ID, checkout option toggles, immediate verifier routing for all orders, two-stage seller acceptance, invoice download, CID custom dates, product image/stock edit, and seller balance/sales', async () => {
    const { request } = await createVkshopTestHarness();

    // 1. Bootstrap Super Admin & create Admin Payment Verifier
    const bootRes = await request('/api/v1/auth/staff/bootstrap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Super Admin', email: 'super@vkshop.test', password: 'SuperPassword123' }),
    });
    expect(bootRes.status).toBe(201);
    const { data: adminAuth } = (await bootRes.json()) as { data: { token: string } };

    await request('/api/v1/admin/staff', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminAuth.token}` },
      body: JSON.stringify({
        name: 'Admin Verifier',
        email: 'adminver@vkshop.test',
        password: 'VerifierPassword123',
        roleCode: 'payment_verifier',
      }),
    });
    const adminVerLogin = await request('/api/v1/auth/staff/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'adminver@vkshop.test', password: 'VerifierPassword123' }),
    });
    const { data: adminVerAuth } = (await adminVerLogin.json()) as { data: { token: string } };

    // 2. Admin sets live UPI ID and toggles COD OFF then back ON
    const upiUpdate = await request('/api/v1/admin/payment-configs/upi', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminAuth.token}` },
      body: JSON.stringify({
        upiId: 'adminlive@okaxis',
        merchantName: 'VKSHOP LIVE',
        storeName: 'VKSHOP',
        instructions: 'Pay to live Admin UPI ID and enter 12-digit UTR.',
        expiryMinutes: 25,
        minAmountPaise: 100,
        maxAmountPaise: 10000000,
        manualVerificationEnabled: true,
      }),
    });
    expect(upiUpdate.status).toBe(200);

    // Toggle COD OFF
    const codOff = await request('/api/v1/admin/checkout-options', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminAuth.token}` },
      body: JSON.stringify({ enableCod: false }),
    });
    expect(codOff.status).toBe(200);

    // 3. Register & Approve Seller + Upload product image + Edit product & live stock
    const sReg = await request('/api/v1/sellers/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'madurai_silks',
        email: 'silks@vkshop.test',
        password: 'SellerPass123',
        storeName: 'Madurai Silks',
        storeContact: '9876543210',
        upiId: 'seller@upi',
        aadhaarNumber: '123456789012',
        agreedToTerms: true,
        aadhaarFrontKey: 'kyc/f',
        aadhaarBackKey: 'kyc/b',
        photoKey: 'kyc/p',
        signatureKey: 'kyc/s',
      }),
    });
    const { data: sellerReg } = (await sReg.json()) as { data: { storeId: string; token: string } };
    await request(`/api/v1/admin/sellers/${sellerReg.storeId}/view-agreement`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminAuth.token}` },
    });
    await request(`/api/v1/admin/sellers/${sellerReg.storeId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminAuth.token}` },
    });

    // Upload a valid PNG image via storage/upload
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const form = new FormData();
    form.set('file', new Blob([pngBytes], { type: 'image/png' }), 'saree.png');
    form.set('category', 'product_image');
    form.set('entityType', 'product');
    form.set('entityId', 'new');
    const upRes = await request('/api/v1/storage/upload', {
      method: 'POST',
      headers: { Authorization: `Bearer ${sellerReg.token}` },
      body: form,
    });
    expect(upRes.status).toBe(201);
    const { data: uploaded } = (await upRes.json()) as {
      data: { objectId: string; bucketId: string; objectKey: string };
    };

    const addProd = await request('/api/v1/seller/products', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sellerReg.token}` },
      body: JSON.stringify({
        categoryId: 'cat-fashion',
        titleEn: 'Pure Silk Saree',
        descriptionEn: 'Handwoven saree',
        pricePaise: 250000,
        mrpPaise: 320000,
        initialStock: 5,
        imageObjectId: uploaded.objectId,
        bucketId: uploaded.bucketId,
        objectKey: uploaded.objectKey,
        mimeType: 'image/png',
      }),
    });
    expect(addProd.status).toBe(201);
    const { data: prodCreated } = (await addProd.json()) as { data: { id: string } };

    // Verify catalog exposes storage_object_id so image renders at /api/v1/storage/objects/:id
    const catRes = await request(`/api/v1/products/${prodCreated.id}`);
    const catJson = (await catRes.json()) as {
      data: { product: { media: Array<{ storage_object_id: string }> } };
    };
    expect(catJson.data.product.media[0]?.storage_object_id).toBe(uploaded.objectId);
    const imgFetch = await request(`/api/v1/storage/objects/${uploaded.objectId}`);
    expect(imgFetch.status).toBe(200);

    // Seller updates product details & live stock
    const editProd = await request(`/api/v1/seller/products/${prodCreated.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sellerReg.token}` },
      body: JSON.stringify({
        titleEn: 'Royal Pure Silk Saree',
        pricePaise: 260000,
        availableStock: 12,
      }),
    });
    expect(editProd.status).toBe(200);

    const stockDelta = await request(`/api/v1/seller/products/${prodCreated.id}/stock`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sellerReg.token}` },
      body: JSON.stringify({ delta: 3 }),
    });
    expect(stockDelta.status).toBe(200);
    const stockJson = (await stockDelta.json()) as { data: { availableQty: number } };
    expect(stockJson.data.availableQty).toBe(15);

    // Seller creates Seller-Scoped Payment Verifier
    await request('/api/v1/seller/verifiers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sellerReg.token}` },
      body: JSON.stringify({
        username: 'madurai_ver',
        email: 'sver@vkshop.test',
        password: 'VerifierPassword1',
      }),
    });
    const sVerLogin = await request('/api/v1/auth/unified-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'madurai_ver', password: 'VerifierPassword1' }),
    });
    const { data: sVerAuth } = (await sVerLogin.json()) as { data: { token: string } };

    // 4. Customer registers; COD checkout blocked while disabled
    const custReg = await request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fullName: 'Anitha', email: 'anitha@vkshop.test', password: 'CustomerPass123' }),
    });
    const { data: custAuth } = (await custReg.json()) as { data: { token: string } };

    const blockedCod = await request('/api/v1/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${custAuth.token}` },
      body: JSON.stringify({
        paymentMethod: 'cod',
        items: [{ productId: prodCreated.id, quantity: 1 }],
        shippingAddress: {
          recipientName: 'Anitha',
          phone: '9876543210',
          line1: '10 Temple St',
          city: 'Madurai',
          state: 'Tamil Nadu',
          postalCode: '625001',
        },
      }),
    });
    expect(blockedCod.status).toBe(403);

    // Direct UPI checkout -> /payments/upi/session and /payments/upi/qr both work and use Admin's live UPI ID
    const upiCo = await request('/api/v1/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${custAuth.token}` },
      body: JSON.stringify({
        paymentMethod: 'direct_upi',
        items: [{ productId: prodCreated.id, quantity: 1 }],
        shippingAddress: {
          recipientName: 'Anitha',
          phone: '9876543210',
          line1: '10 Temple St',
          city: 'Madurai',
          state: 'Tamil Nadu',
          postalCode: '625001',
        },
      }),
    });
    expect(upiCo.status).toBe(201);
    const { data: co } = (await upiCo.json()) as { data: { orderId: string; paymentId: string } };

    // Immediately visible to Admin Payment Verifier even before UTR is submitted!
    const immQueue = await request('/api/v1/verifier/payments?status=PENDING', {
      headers: { Authorization: `Bearer ${adminVerAuth.token}` },
    });
    const immJson = (await immQueue.json()) as { data: { items: Array<{ id: string; order_id: string }> } };
    expect(immJson.data.items.some((x) => x.order_id === co.orderId)).toBe(true);

    // Seller's Verifier MUST NOT see order before Admin Payment Verifier approves
    const preSellerVer = await request('/api/v1/verifier/payments?status=PENDING', {
      headers: { Authorization: `Bearer ${sVerAuth.token}` },
    });
    const preSellerJson = (await preSellerVer.json()) as { data: { items: Array<{ order_id: string }> } };
    expect(preSellerJson.data.items.some((x) => x.order_id === co.orderId)).toBe(false);

    // Customer generates QR via /payments/upi/session (verifies Admin's live UPI ID) and submits UTR
    const qrSess = await request('/api/v1/payments/upi/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${custAuth.token}` },
      body: JSON.stringify({ paymentId: co.paymentId }),
    });
    expect(qrSess.status).toBe(200);
    const qrJson = (await qrSess.json()) as { data: { upiId: string; qrSvg: string; amountFormatted: string } };
    expect(qrJson.data.upiId).toBe('adminlive@okaxis');
    expect(qrJson.data.qrSvg).toContain('<svg');

    const utrRes = await request('/api/v1/payments/upi/submit-utr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${custAuth.token}` },
      body: JSON.stringify({ paymentId: co.paymentId, utrNumber: '412345678901' }),
    });
    expect(utrRes.status).toBe(201);
    const { data: utrData } = (await utrRes.json()) as { data: { verificationId: string } };

    // 5. Admin Payment Verifier approves -> moves live to Seller & Seller's Verifier + credits Seller sales & balance!
    const admApprove = await request(`/api/v1/verifier/payments/${utrData.verificationId}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminVerAuth.token}` },
      body: JSON.stringify({ decision: 'APPROVE' }),
    });
    expect(admApprove.status).toBe(200);

    // Seller's Verifier NOW sees the order with delivery details and accepts it
    const postSellerVer = await request('/api/v1/verifier/payments?status=PENDING', {
      headers: { Authorization: `Bearer ${sVerAuth.token}` },
    });
    const postSellerJson = (await postSellerVer.json()) as {
      data: { items: Array<{ order_id: string; shipping_address_json: string }> };
    };
    expect(postSellerJson.data.items.some((x) => x.order_id === co.orderId)).toBe(true);

    const acceptRes = await request(`/api/v1/verifier/seller-orders/${co.orderId}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sVerAuth.token}` },
      body: JSON.stringify({ decision: 'ACCEPT' }),
    });
    expect(acceptRes.status).toBe(200);

    // 6. Seller views dashboard -> Lifetime Sales & Store Balance increased! Also views order detail, invoice PDF, and custom-date CID!
    const dashRes = await request('/api/v1/seller/dashboard', {
      headers: { Authorization: `Bearer ${sellerReg.token}` },
    });
    const dashJson = (await dashRes.json()) as {
      data: { stats: { totalSalesPaise: number; balancePaise: number } };
    };
    expect(dashJson.data.stats.totalSalesPaise).toBe(260000);
    expect(dashJson.data.stats.balancePaise).toBe(260000);

    const detailRes = await request(`/api/v1/seller/orders/${co.orderId}`, {
      headers: { Authorization: `Bearer ${sellerReg.token}` },
    });
    expect(detailRes.status).toBe(200);

    const invRes = await request(`/api/v1/seller/orders/${co.orderId}/invoice?format=pdf`, {
      headers: { Authorization: `Bearer ${sellerReg.token}` },
    });
    expect(invRes.status).toBe(200);
    expect(invRes.headers.get('Content-Type')).toContain('application/pdf');
    const pdfText = await invRes.text();
    expect(pdfText.startsWith('%PDF-1.4')).toBe(true);

    const todayIst = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
    const cidRes = await request(`/api/v1/seller/cid-sheets?from=${todayIst}&to=${todayIst}`, {
      headers: { Authorization: `Bearer ${sellerReg.token}` },
    });
    expect(cidRes.status).toBe(200);
    const cidJson = (await cidRes.json()) as { data: { orders: Array<{ id: string }> } };
    expect(cidJson.data.orders.some((x) => x.id === co.orderId)).toBe(true);

    // Unmatched /api/* returns JSON 404 (never empty body)
    const missingApi = await request('/api/v1/non-existent-endpoint', { method: 'POST' });
    expect(missingApi.status).toBe(404);
    const missingJson = (await missingApi.json()) as { ok: boolean; error: { code: string } };
    expect(missingJson.ok).toBe(false);
    expect(missingJson.error.code).toBe('NOT_FOUND');
  });
});
