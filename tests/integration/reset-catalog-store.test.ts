import { describe, expect, it } from 'vitest';
import { resolveCategoryImageUrl, resolveStoreLogoUrl } from '@vkshop/shared';
import { createVkshopTestHarness } from '../helpers/test-env.ts';

describe('Global Categories, Admin Sample Product Removal, Seller Store Logo Default, and WhatsApp Temp Password Reset Gate', () => {
  it('supports 30 world categories with pictures, seller store logo upload + VKSHOP default, permanent product removal, and multi-role one-time WhatsApp temp password reset', async () => {
    const { request } = await createVkshopTestHarness();

    // 1. Bootstrap Super Admin
    const bootRes = await request('/api/v1/auth/staff/bootstrap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Root Admin', email: 'root@vkshop.test', password: 'SuperSecretPassword123' }),
    });
    expect(bootRes.status).toBe(201);
    const { data: adminAuth } = (await bootRes.json()) as { data: { token: string } };
    const adminHdr = { 'Content-Type': 'application/json', Authorization: `Bearer ${adminAuth.token}` };

    // 2. Verify all 30 global categories exist with image URLs
    const catRes = await request('/api/v1/categories');
    expect(catRes.status).toBe(200);
    const { data: catData } = (await catRes.json()) as {
      data: { categories: Array<{ id: string; slug: string; image_url?: string }> };
    };
    expect(catData.categories.length).toBeGreaterThanOrEqual(30);
    expect(catData.categories.some((c) => c.slug === 'pet-supplies')).toBe(true);
    expect(catData.categories.some((c) => c.slug === 'smartphones-tablets')).toBe(true);
    expect(resolveCategoryImageUrl(catData.categories[0])).toMatch(/^\/categories\/.+\.svg$/);

    // 3. Register Seller & verify default logo fallback, then upload & save custom store logo
    const sellerReg = await request('/api/v1/sellers/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'madurai_silk',
        ownerName: 'Meena Sundaram',
        email: 'madurai@vkshop.test',
        password: 'SellerPassword123',
        storeName: 'Madurai Silk House',
        storeAddress: 'South Masi Street, Madurai, TN',
        storeContact: '9876543211',
        upiId: 'madurai@upi',
        aadhaarNumber: '123456789012',
        agreedToTerms: true,
      }),
    });
    expect(sellerReg.status).toBe(201);
    const { data: sellerData } = (await sellerReg.json()) as { data: { storeId: string; token: string } };
    const sellerHdr = { 'Content-Type': 'application/json', Authorization: `Bearer ${sellerData.token}` };

    await request(`/api/v1/admin/sellers/${sellerData.storeId}/agreement-pdf`, { method: 'GET', headers: adminHdr });
    await request(`/api/v1/admin/sellers/${sellerData.storeId}/approve`, { method: 'POST', headers: adminHdr });

    expect(resolveStoreLogoUrl(null)).toBe('/vkshop-logo.jpg');

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const logoForm = new FormData();
    logoForm.set('file', new Blob([pngBytes], { type: 'image/png' }), 'store-logo.png');
    logoForm.set('category', 'store_logo');
    logoForm.set('entityType', 'store');
    logoForm.set('entityId', sellerData.storeId);
    const logoUp = await request('/api/v1/storage/upload', {
      method: 'POST',
      headers: { Authorization: `Bearer ${sellerData.token}` },
      body: logoForm,
    });
    expect(logoUp.status).toBe(201);
    const { data: uploadedLogo } = (await logoUp.json()) as { data: { objectId: string } };

    const updateStoreRes = await request('/api/v1/seller/store', {
      method: 'PUT',
      headers: sellerHdr,
      body: JSON.stringify({ logoKey: uploadedLogo.objectId }),
    });
    expect(updateStoreRes.status).toBe(200);

    const storePublic = await request(`/api/v1/stores/${sellerData.storeId}`);
    expect(storePublic.status).toBe(200);
    const { data: storePubData } = (await storePublic.json()) as { data: { store: { logo_key?: string } } };
    expect(storePubData.store.logo_key).toBe(uploadedLogo.objectId);
    expect(resolveStoreLogoUrl(storePubData.store.logo_key)).toBe(`/api/v1/storage/objects/${uploadedLogo.objectId}`);

    // 4. Admin removes sample products permanently
    const removeSampleRes = await request('/api/v1/admin/products/bulk-delete', {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ removeSampleProducts: true }),
    });
    expect(removeSampleRes.status).toBe(200);
    const { data: rmData } = (await removeSampleRes.json()) as { data: { deletedCount: number } };
    expect(rmData.deletedCount).toBe(6);

    const remainingProds = await request('/api/v1/products');
    const { data: prodsJson } = (await remainingProds.json()) as { data: { items: Array<{ id: string }> } };
    expect(prodsJson.items.some((p) => p.id === 'prd-anc-headphones')).toBe(false);

    // 5. Forgot Password -> Admin WhatsApp Temp Password -> One-Time Login -> Mandatory New Password Gate (Customer & Seller)
    const custReg = await request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Karthik Buyer',
        username: 'karthik99',
        email: 'karthik@vkshop.test',
        phone: '9876509999',
        password: 'OldCustomerPass123',
      }),
    });
    expect(custReg.status).toBe(201);

    for (const identifier of ['karthik@vkshop.test', 'madurai_silk']) {
      const resetReqRes = await request('/api/v1/auth/password-reset/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier }),
      });
      expect(resetReqRes.status).toBe(200);
    }

    const listResets = await request('/api/v1/admin/password-resets', { headers: adminHdr });
    expect(listResets.status).toBe(200);
    const { data: resetList } = (await listResets.json()) as {
      data: { requests: Array<{ id: string; email: string; user_role: string }> };
    };
    expect(resetList.requests.length).toBeGreaterThanOrEqual(2);

    for (const reqItem of resetList.requests) {
      const sendTempRes = await request(`/api/v1/admin/password-resets/${reqItem.id}/send-temp-password`, {
        method: 'POST',
        headers: adminHdr,
        body: JSON.stringify({}),
      });
      expect(sendTempRes.status).toBe(200);
      const { data: issued } = (await sendTempRes.json()) as {
        data: { tempPassword: string; deepLink: string; phone: string };
      };
      expect(issued.tempPassword).toMatch(/^VK-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}$/);
      expect(issued.deepLink).toContain('https://wa.me/');

      // Login ONCE with temporary password -> mustChangePassword = true
      const tempLoginRes = await request('/api/v1/auth/unified-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: reqItem.email, password: issued.tempPassword }),
      });
      expect(tempLoginRes.status).toBe(200);
      const { data: tempLoginData } = (await tempLoginRes.json()) as {
        data: { user: { mustChangePassword?: boolean }; token: string };
      };
      expect(tempLoginData.user.mustChangePassword).toBe(true);

      // Second login attempt with same temporary password must be blocked!
      const reuseLogin = await request('/api/v1/auth/unified-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: reqItem.email, password: issued.tempPassword }),
      });
      expect(reuseLogin.status).toBe(403);

      // Trying protected endpoints before setting new password must fail with 403 PASSWORD_CHANGE_REQUIRED
      const blockedProtected = await request(
        reqItem.user_role === 'seller' ? '/api/v1/seller/dashboard' : '/api/v1/customers/dashboard',
        { headers: { Authorization: `Bearer ${tempLoginData.token}` } }
      );
      expect(blockedProtected.status).toBe(403);

      // Set permanent new password -> unlocks full access cleanly
      const newPass = 'BrandNewStrongPass99!';
      const changeRes = await request('/api/v1/auth/force-change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tempLoginData.token}` },
        body: JSON.stringify({ newPassword: newPass }),
      });
      expect(changeRes.status).toBe(200);
      const { data: changedData } = (await changeRes.json()) as {
        data: { passwordUpdated: boolean; token: string; user: { mustChangePassword?: boolean } };
      };
      expect(changedData.passwordUpdated).toBe(true);
      expect(changedData.user.mustChangePassword).toBe(false);

      const unlockedRes = await request(
        reqItem.user_role === 'seller' ? '/api/v1/seller/dashboard' : '/api/v1/customers/dashboard',
        { headers: { Authorization: `Bearer ${changedData.token}` } }
      );
      expect(unlockedRes.status).toBe(200);
    }
  });
});
