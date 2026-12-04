import { describe, expect, it } from 'vitest';
import { createVkshopTestHarness, type MemoryR2Bucket } from '../helpers/test-env.ts';

describe('VKSHOP Storefront Live Features — Stores, Multi-Device DB Cart, Admin Store Delete, Rejection Reasons, All-Activity WhatsApp, Live Invoices & Return Toggle', () => {
  it('supports clicking Seller Store showcase, cross-device DB cart sync, all-activity live WhatsApp, rejection reasons, live invoices, live return disable, and permanent store delete across all DBs + R2', async () => {
    const { request, env } = await createVkshopTestHarness();
    const r2 = env.R2_PRIMARY as unknown as MemoryR2Bucket;

    // 1. Bootstrap Super Admin
    const bootRes = await request('/api/v1/auth/staff/bootstrap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Root Admin', email: 'root@vkshop.test', password: 'SuperSecretPassword123' }),
    });
    expect(bootRes.status).toBe(201);
    const { data: adminAuth } = (await bootRes.json()) as { data: { token: string } };
    const adminHdr = { 'Content-Type': 'application/json', Authorization: `Bearer ${adminAuth.token}` };

    // 2. Register & Approve a Seller Store + Upload Store Product Image to R2 + Create Product
    const sellerReg = await request('/api/v1/sellers/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'kovai_craft',
        ownerName: 'Arun Kovai',
        email: 'kovai@vkshop.test',
        password: 'SellerPassword123',
        storeName: 'Kovai Craft Studio',
        storeAddress: 'RS Puram, Coimbatore, TN',
        storeContact: '9876501234',
        upiId: 'kovai@upi',
        aadhaarNumber: '123456789012',
        agreedToTerms: true,
      }),
    });
    expect(sellerReg.status).toBe(201);
    const { data: sellerData } = (await sellerReg.json()) as { data: { storeId: string; token: string } };
    const sellerHdr = { 'Content-Type': 'application/json', Authorization: `Bearer ${sellerData.token}` };

    const viewAgr = await request(`/api/v1/admin/sellers/${sellerData.storeId}/agreement-pdf`, {
      method: 'GET',
      headers: adminHdr,
    });
    expect(viewAgr.status).toBe(200);

    const approveSeller = await request(`/api/v1/admin/sellers/${sellerData.storeId}/approve`, {
      method: 'POST',
      headers: adminHdr,
    });
    expect(approveSeller.status).toBe(200);

    // Upload R2 product image as seller
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const imgForm = new FormData();
    imgForm.set('file', new Blob([pngBytes], { type: 'image/png' }), 'craft.png');
    imgForm.set('category', 'product_image');
    imgForm.set('entityType', 'product');
    imgForm.set('entityId', sellerData.storeId);
    const imgUpRes = await request('/api/v1/storage/upload', {
      method: 'POST',
      headers: { Authorization: `Bearer ${sellerData.token}` },
      body: imgForm,
    });
    expect(imgUpRes.status).toBe(201);
    const { data: uploadedImg } = (await imgUpRes.json()) as {
      data: { objectId: string; bucketId: string; objectKey: string };
    };
    expect(r2.store.has(uploadedImg.objectKey)).toBe(true);

    // Seller creates product with image
    const createProd = await request('/api/v1/seller/products', {
      method: 'POST',
      headers: sellerHdr,
      body: JSON.stringify({
        categoryId: 'cat-home',
        sku: 'KOVAI-BRASS-01',
        slug: 'kovai-brass-vilakku',
        titleEn: 'Kovai Handmade Brass Vilakku',
        titleTa: 'கோவை கைவினைப் பித்தளை விளக்கு',
        brand: 'Kovai Craft',
        descriptionEn: 'Traditional handmade brass lamp from Coimbatore',
        descriptionTa: 'பாரம்பரிய பித்தளை விளக்கு',
        pricePaise: 129900,
        mrpPaise: 159900,
        initialStock: 20,
        imageObjectId: uploadedImg.objectId,
        bucketId: uploadedImg.bucketId,
        objectKey: uploadedImg.objectKey,
        mimeType: 'image/png',
      }),
    });
    expect(createProd.status).toBe(201);
    const { data: prodCreated } = (await createProd.json()) as { data: { id: string } };

    // 3. Fast combined bootstrap + Seller Store Showcase browsing (/stores/:id & /products?sellerId=...)
    const bootStorefront = await request('/api/v1/storefront/bootstrap');
    expect(bootStorefront.status).toBe(200);
    const bootJson = (await bootStorefront.json()) as {
      data: { stores: Array<{ id: string; productCount: number }>; products: Array<{ id: string }>; platformFeatures: Record<string, unknown> };
    };
    const kovaiStoreEntry = bootJson.data.stores.find((s) => s.id === sellerData.storeId);
    expect(kovaiStoreEntry).toBeDefined();
    expect(kovaiStoreEntry!.productCount).toBe(1);

    const storePageRes = await request(`/api/v1/stores/${sellerData.storeId}`);
    expect(storePageRes.status).toBe(200);
    const storePageJson = (await storePageRes.json()) as {
      data: { store: { store_name: string }; products: Array<{ id: string; media: unknown[]; availableStock: number }> };
    };
    expect(storePageJson.data.store.store_name).toBe('Kovai Craft Studio');
    expect(storePageJson.data.products.length).toBe(1);
    expect(storePageJson.data.products[0].availableStock).toBe(20);
    expect(storePageJson.data.products[0].media.length).toBe(1);

    // 4. Multi-Device Database Cart Sync (Device 1 adds -> Device 2 logs in -> sees exact live DB cart!)
    const custReg = await request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Meera Devi',
        email: 'meera@vkshop.test',
        phone: '9876511122',
        password: 'CustomerPassword123',
      }),
    });
    expect(custReg.status).toBe(201);
    const { data: dev1Auth } = (await custReg.json()) as { data: { token: string } };

    // Device 1 adds item to DB cart -> increments via mode:'add' + triggers ADDED_TO_CART WhatsApp activity
    const addRes1 = await request('/api/v1/cart/items', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${dev1Auth.token}` },
      body: JSON.stringify({ productId: prodCreated.id, quantity: 2, mode: 'add' }),
    });
    expect(addRes1.status).toBe(201);

    // Device 2 logs into same account & queries GET /api/v1/cart -> sees quantity 2 live from DB!
    const dev2Login = await request('/api/v1/auth/unified-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'meera@vkshop.test', password: 'CustomerPassword123' }),
    });
    expect(dev2Login.status).toBe(200);
    const { data: dev2Auth } = (await dev2Login.json()) as { data: { token: string } };

    const dev2CartRes = await request('/api/v1/cart', {
      headers: { Authorization: `Bearer ${dev2Auth.token}` },
    });
    expect(dev2CartRes.status).toBe(200);
    const dev2Cart = (await dev2CartRes.json()) as { data: { items: Array<{ productId: string; quantity: number }> } };
    expect(dev2Cart.data.items.length).toBe(1);
    expect(dev2Cart.data.items[0].productId).toBe(prodCreated.id);
    expect(dev2Cart.data.items[0].quantity).toBe(2);

    // Device 2 updates cart quantity -> Device 1 sees updated quantity 3!
    const patchCartRes = await request(`/api/v1/cart/items/${prodCreated.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${dev2Auth.token}` },
      body: JSON.stringify({ quantity: 3 }),
    });
    expect(patchCartRes.status).toBe(200);

    const dev1CartCheck = await request('/api/v1/cart', {
      headers: { Authorization: `Bearer ${dev1Auth.token}` },
    });
    const dev1Cart = (await dev1CartCheck.json()) as { data: { items: Array<{ quantity: number }> } };
    expect(dev1Cart.data.items[0].quantity).toBe(3);

    // 5. Checkout Order #1 (UTR Rejected -> Reason shown to user + WhatsApp PAYMENT_REJECTED + Invoice shows reason!)
    const cidAddress = {
      recipientName: 'Meera Devi',
      phone: '9876511122',
      doorNo: '18',
      street: 'Bazaar Road',
      line1: '18 Bazaar Road',
      city: 'Coimbatore',
      district: 'Coimbatore',
      state: 'Tamil Nadu',
      postalCode: '641001',
    };
    const co1Res = await request('/api/v1/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${dev1Auth.token}` },
      body: JSON.stringify({ shippingAddress: cidAddress, paymentMethod: 'direct_upi' }),
    });
    expect(co1Res.status).toBe(201);
    const { data: co1 } = (await co1Res.json()) as { data: { orderId: string; paymentId: string } };

    const submitUtr = await request('/api/v1/payments/upi/submit-utr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${dev1Auth.token}` },
      body: JSON.stringify({ paymentId: co1.paymentId, utrNumber: '411122223333', customerNote: 'GPay paid' }),
    });
    expect(submitUtr.status).toBe(201);

    // Verifier rejects UTR with specific reason
    const qRes = await request('/api/v1/verifier/payments?status=PENDING', { headers: adminHdr });
    const qJson = (await qRes.json()) as { data: { items: Array<{ id: string; order_id: string }> } };
    const vRow = qJson.data.items.find((x) => x.order_id === co1.orderId)!;
    const rejectReason = 'UTR 411122223333 did not settle in SBI merchant bank statement';

    const rejRes = await request(`/api/v1/verifier/payments/${vRow.id}/decision`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ decision: 'REJECT', reason: rejectReason }),
    });
    expect(rejRes.status).toBe(200);

    // Customer dashboard & order detail & invoice MUST show exact rejection reason + timeline!
    const dashRes = await request('/api/v1/customers/dashboard', {
      headers: { Authorization: `Bearer ${dev2Auth.token}` },
    });
    const dashJson = (await dashRes.json()) as {
      data: { orders: Array<{ id: string; payment_rejection_reason: string | null; order_status: string }> };
    };
    const rejectedOrder = dashJson.data.orders.find((o) => o.id === co1.orderId);
    expect(rejectedOrder?.payment_rejection_reason).toBe(rejectReason);

    const invHtmlRes = await request(`/api/v1/orders/${co1.orderId}/invoice?format=html`, {
      headers: { Authorization: `Bearer ${dev2Auth.token}` },
    });
    expect(invHtmlRes.status).toBe(200);
    const invHtml = await invHtmlRes.text();
    expect(invHtml).toContain(rejectReason);
    expect(invHtml).toContain('Live Order Status Timeline');
    expect(invHtml).toContain('PAYMENT_REJECTED');

    // 6. Checkout Order #2 -> Approve -> Seller Accepts -> Shipped -> Delivered -> Admin turns OFF Returns LIVE -> Return blocked!
    const co2Res = await request('/api/v1/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${dev2Auth.token}` },
      body: JSON.stringify({
        shippingAddress: cidAddress,
        paymentMethod: 'cod',
        items: [{ productId: prodCreated.id, quantity: 1 }],
      }),
    });
    expect(co2Res.status).toBe(201);
    const { data: co2 } = (await co2Res.json()) as { data: { orderId: string } };

    const q2Res = await request('/api/v1/verifier/payments?status=PENDING', { headers: adminHdr });
    const q2Json = (await q2Res.json()) as { data: { items: Array<{ id: string; order_id: string }> } };
    const vRow2 = q2Json.data.items.find((x) => x.order_id === co2.orderId)!;
    await request(`/api/v1/verifier/payments/${vRow2.id}/decision`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ decision: 'APPROVE' }),
    });
    await request(`/api/v1/seller/orders/${co2.orderId}/decision`, {
      method: 'POST',
      headers: sellerHdr,
      body: JSON.stringify({ decision: 'ACCEPT' }),
    });
    await request(`/api/v1/seller/orders/${co2.orderId}/stage`, {
      method: 'POST',
      headers: sellerHdr,
      body: JSON.stringify({ stage: 'Shipped', trackingNumber: 'TRK-LIVE-999' }),
    });

    // Invoice HTML reflects every live stage including Shipped & tracking ID!
    const inv2Html = await (
      await request(`/api/v1/orders/${co2.orderId}/invoice?format=html`, {
        headers: { Authorization: `Bearer ${dev2Auth.token}` },
      })
    ).text();
    expect(inv2Html).toContain('Shipped');
    expect(inv2Html).toContain('TRK-LIVE-999');

    // Admin disables Return option globally -> site-features reflects false & customer return request returns 403!
    const disableReturnsRes = await request('/api/v1/admin/platform-features', {
      method: 'PUT',
      headers: adminHdr,
      body: JSON.stringify({ enableReturns: false }),
    });
    expect(disableReturnsRes.status).toBe(200);

    const featRes = await request('/api/v1/site-features');
    const featJson = (await featRes.json()) as { data: { platformFeatures: { enableReturns: boolean } } };
    expect(featJson.data.platformFeatures.enableReturns).toBe(false);

    const blockedReturn = await request(`/api/v1/orders/${co2.orderId}/return`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${dev2Auth.token}` },
      body: JSON.stringify({ reason: 'Wrong size' }),
    });
    expect(blockedReturn.status).toBe(403);

    // 7. Verify ALL single activities logged to live WhatsApp feed (ADDED_TO_CART, UPDATED_CART, ORDER_PLACED, PAYMENT_SUBMITTED, PAYMENT_REJECTED, PAYMENT_APPROVED, SELLER_ACCEPTED, SHIPPED)
    const waAllRes = await request('/api/v1/admin/whatsapp/messages?status=ALL', { headers: adminHdr });
    expect(waAllRes.status).toBe(200);
    const waAllJson = (await waAllRes.json()) as { data: { messages: Array<{ event_type: string; message_text: string }> } };
    const eventTypes = new Set(waAllJson.data.messages.map((m) => m.event_type));
    expect(eventTypes.has('ADDED_TO_CART')).toBe(true);
    expect(eventTypes.has('UPDATED_CART')).toBe(true);
    expect(eventTypes.has('ORDER_PLACED')).toBe(true);
    expect(eventTypes.has('PAYMENT_SUBMITTED')).toBe(true);
    expect(eventTypes.has('PAYMENT_REJECTED')).toBe(true);
    expect(eventTypes.has('PAYMENT_APPROVED')).toBe(true);
    expect(eventTypes.has('SELLER_ACCEPTED')).toBe(true);
    expect(eventTypes.has('SHIPPED')).toBe(true);
    expect(
      waAllJson.data.messages.some((m) => m.event_type === 'PAYMENT_REJECTED' && m.message_text.includes(rejectReason))
    ).toBe(true);

    // 8. Admin PERMANENTLY Deletes Kovai Craft Studio -> Purges ALL DB rows + R2 media + Snapshot permanently!
    const delStoreRes = await request(`/api/v1/admin/sellers/${sellerData.storeId}`, {
      method: 'DELETE',
      headers: adminHdr,
    });
    expect(delStoreRes.status).toBe(200);
    const delData = (await delStoreRes.json()) as {
      data: { deleted: boolean; deletedProducts: number; deletedR2Objects: number };
    };
    expect(delData.data.deleted).toBe(true);
    expect(delData.data.deletedProducts).toBe(1);
    expect(delData.data.deletedR2Objects).toBeGreaterThanOrEqual(1);

    // R2 object, product, inventory, orders, and store record are ALL gone permanently!
    expect(r2.store.has(uploadedImg.objectKey)).toBe(false);
    const storeCheck = await request(`/api/v1/stores/${sellerData.storeId}`);
    expect(storeCheck.status).toBe(404);
    const prodCheck = await request(`/api/v1/products/${prodCreated.id}`);
    expect(prodCheck.status).toBe(404);
    const invRowCheck = await env.DB_INVENTORY.prepare('SELECT id FROM inventory WHERE product_id = ?')
      .bind(prodCreated.id)
      .first();
    expect(invRowCheck).toBeNull();
  });

  it('supports adding many saved CID addresses, modifying/defaulting/deleting them, and picking or auto-saving addresses at checkout', async () => {
    const { request } = await createVkshopTestHarness();

    const boot = await request('/api/v1/storefront/bootstrap');
    const bootJson = (await boot.json()) as { data: { products: Array<{ id: string }> } };
    const productId = bootJson.data.products[0].id;

    const reg = await request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Karthik Raja',
        email: 'karthik@vkshop.test',
        phone: '9876543219',
        password: 'Password1234',
      }),
    });
    expect(reg.status).toBe(201);
    const { data: auth } = (await reg.json()) as { data: { token: string } };
    const hdr = { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.token}` };

    // Add 2 saved addresses: Home & Work
    const a1Res = await request('/api/v1/customers/addresses', {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        label: 'Home',
        recipientName: 'Karthik Raja',
        phone: '9876543219',
        doorNo: '12A',
        street: 'Anna Nagar West',
        line1: '12A Anna Nagar West',
        city: 'Chennai',
        district: 'Chennai',
        state: 'Tamil Nadu',
        postalCode: '600040',
        landmark: 'Near Tower Park',
      }),
    });
    expect(a1Res.status).toBe(201);
    const { data: addr1 } = (await a1Res.json()) as { data: { id: string } };

    const a2Res = await request('/api/v1/customers/addresses', {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        label: 'Work',
        recipientName: 'Karthik Tech',
        phone: '9876500001',
        doorNo: 'Floor 4',
        street: 'OMR IT Corridor',
        line1: 'TIDEL Park, Taramani',
        city: 'Chennai',
        district: 'Chennai',
        state: 'Tamil Nadu',
        postalCode: '600113',
      }),
    });
    expect(a2Res.status).toBe(201);
    const { data: addr2 } = (await a2Res.json()) as { data: { id: string } };

    // Modify Work address -> updates doorNo, line1 & landmark
    const modRes = await request(`/api/v1/customers/addresses/${addr2.id}`, {
      method: 'PUT',
      headers: hdr,
      body: JSON.stringify({
        label: 'Office HQ',
        recipientName: 'Karthik Tech Lead',
        phone: '9876500001',
        doorNo: 'Suite 9',
        street: 'OMR Expressway',
        line1: 'Suite 9, TIDEL Park',
        city: 'Chennai',
        district: 'Chennai',
        state: 'Tamil Nadu',
        postalCode: '600113',
        landmark: 'Opp Taramani MRTS',
      }),
    });
    expect(modRes.status).toBe(200);

    // Promote modified address to Default
    const defRes = await request(`/api/v1/customers/addresses/${addr2.id}/default`, {
      method: 'POST',
      headers: hdr,
    });
    expect(defRes.status).toBe(200);

    // Checkout using saved addressId -> full modified CID fields are embedded on the order!
    const coRes = await request('/api/v1/checkout', {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        addressId: addr2.id,
        paymentMethod: 'cod',
        items: [{ productId, quantity: 1 }],
      }),
    });
    expect(coRes.status).toBe(201);
    const { data: coData } = (await coRes.json()) as { data: { orderId: string } };

    const ordRes = await request(`/api/v1/orders/${coData.orderId}`, { headers: hdr });
    const ordJson = (await ordRes.json()) as { data: { order: { shipping_address_json: string } } };
    const ship = JSON.parse(ordJson.data.order.shipping_address_json) as Record<string, string>;
    expect(ship.label).toBe('Office HQ');
    expect(ship.doorNo).toBe('Suite 9');
    expect(ship.landmark).toBe('Opp Taramani MRTS');
    expect(ship.postalCode).toBe('600113');

    // Checkout with a brand-new address and saveAddress: true -> auto-saved to customer address book!
    const co2Res = await request('/api/v1/checkout', {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({
        shippingAddress: {
          label: 'Parents',
          recipientName: 'Sivagami',
          phone: '9876512345',
          line1: '55 Temple Street',
          city: 'Madurai',
          district: 'Madurai',
          state: 'Tamil Nadu',
          postalCode: '625001',
        },
        saveAddress: true,
        paymentMethod: 'cod',
        items: [{ productId, quantity: 1 }],
      }),
    });
    expect(co2Res.status).toBe(201);

    const listRes = await request('/api/v1/customers/addresses', { headers: hdr });
    const listJson = (await listRes.json()) as { data: { addresses: Array<{ id: string; label: string; postal_code: string }> } };
    expect(listJson.data.addresses.length).toBe(3);
    expect(listJson.data.addresses.some((a) => a.label === 'Parents' && a.postal_code === '625001')).toBe(true);

    // Delete first address -> remaining 2 stay intact
    const delRes = await request(`/api/v1/customers/addresses/${addr1.id}`, {
      method: 'DELETE',
      headers: hdr,
    });
    expect(delRes.status).toBe(200);
    const listAfter = await request('/api/v1/customers/addresses', { headers: hdr });
    const listAfterJson = (await listAfter.json()) as { data: { addresses: Array<{ id: string }> } };
    expect(listAfterJson.data.addresses.length).toBe(2);
  });
});
