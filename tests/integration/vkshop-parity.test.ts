import { describe, expect, it } from 'vitest';
import { applyMigrations } from '@vkshop/database';
import { SqliteD1Database } from '@vkshop/database/sqlite-d1';
import {
  buildWhatsAppDeepLink,
  calculateCommissionDuePaise,
  formatInternationalPhone,
  isProductAvailableInAddress,
  lockInCommissionRateChange,
} from '@vkshop/shared';
import { createVkshopTestHarness, loadDomainMigrations } from '../helpers/test-env.ts';

describe('VKShop Parity — Sellers, Commissions, Regions, Verifiers, Wallet & WhatsApp Queue', () => {
  it('enforces exact VKShop commission carryover math across rate changes', () => {
    const store = {
      total_sales_paise: 100_000_00, // ₹1,00,000 sales
      sales_at_last_commission_paise: 0,
      commission_percentage: 10,
      commission_carryover_paise: 0,
    };
    expect(calculateCommissionDuePaise(store)).toBe(10_000_00); // ₹10,000 due at 10%

    // Admin increases rate from 10% -> 20%
    const locked = lockInCommissionRateChange(store, 20);
    expect(locked.commission_carryover_paise).toBe(10_000_00); // Prior ₹10k locked in
    expect(locked.sales_at_last_commission_paise).toBe(100_000_00);

    // Additional ₹50,000 sales at the new 20% rate -> ₹10,000 carryover + ₹10,000 = ₹20,000
    locked.total_sales_paise = 150_000_00;
    expect(calculateCommissionDuePaise(locked)).toBe(20_000_00);
  });

  it('matches VKShop exact region, district boundary, and pincode range rules', () => {
    // Ship everywhere when empty
    expect(isProductAvailableInAddress({}, { country: 'India', postalCode: '600001' })).toBe(true);

    // Whole-word boundary check ("Salem" must NOT match "Salemvakkam", SHOULD match "Salem District")
    expect(
      isProductAvailableInAddress(
        { available_districts: ['Salem'] },
        { country: 'India', state: 'Tamil Nadu', district: 'Salemvakkam', postalCode: '600001' }
      )
    ).toBe(false);
    expect(
      isProductAvailableInAddress(
        { available_districts: ['Salem'] },
        { country: 'India', state: 'Tamil Nadu', district: 'Salem District', postalCode: '636001' }
      )
    ).toBe(true);

    // Pincode range matching (600001-600120)
    expect(
      isProductAvailableInAddress(
        { available_pincodes: ['600001-600120'] },
        { country: 'India', postalCode: '600042' }
      )
    ).toBe(true);
    expect(
      isProductAvailableInAddress(
        { available_pincodes: ['600001-600120'] },
        { country: 'India', postalCode: '641001' }
      )
    ).toBe(false);

    // International phone + WhatsApp deep link format
    expect(formatInternationalPhone('9876543210')).toBe('919876543210');
    expect(buildWhatsAppDeepLink('9876543210', 'Hi VKSHOP')).toContain('https://wa.me/919876543210?text=Hi%20VKSHOP');
  });

  it('runs complete Seller KYC -> Approval -> Seller Product -> Scoped Verifier -> COD/Wallet Checkout -> WhatsApp Optimistic Lock flow', async () => {
    const { request } = await createVkshopTestHarness();

    // 1. Bootstrap Super Admin
    const bootRes = await request('/api/v1/auth/staff/bootstrap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Super Admin', email: 'super@vkshop.in', password: 'SuperPassword123' }),
    });
    expect(bootRes.status).toBe(201);
    const { data: adminAuth } = (await bootRes.json()) as { data: { token: string } };

    // 2. Seller KYC Registration
    const sReg = await request('/api/v1/sellers/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'kaveri_seller',
        email: 'kaveri@vkshop.in',
        password: 'SellerPass123',
        storeName: 'Kaveri Crafts',
        storeContact: '9876543210',
        upiId: 'kaveri@upi',
        aadhaarNumber: '123456789012',
        agreedToTerms: true,
        aadhaarFrontKey: 'kyc/front',
        aadhaarBackKey: 'kyc/back',
        photoKey: 'kyc/photo',
        signatureKey: 'kyc/sign',
      }),
    });
    expect(sReg.status).toBe(201);
    const { data: sellerReg } = (await sReg.json()) as { data: { storeId: string; status: string; token: string } };
    expect(sellerReg.status).toBe('Pending');

    // Unapproved seller cannot publish products
    const deniedAdd = await request('/api/v1/seller/products', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sellerReg.token}` },
      body: JSON.stringify({
        categoryId: 'cat-electronics',
        titleEn: 'Pending Item',
        descriptionEn: 'Blocked until approved',
        pricePaise: 50000,
      }),
    });
    expect(deniedAdd.status).toBe(403);

    // 3. Super Admin views Legal KYC Agreement first, then Approves Seller
    const viewRes = await request(`/api/v1/admin/sellers/${sellerReg.storeId}/view-agreement`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminAuth.token}` },
    });
    expect(viewRes.status).toBe(200);

    const approveRes = await request(`/api/v1/admin/sellers/${sellerReg.storeId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminAuth.token}` },
    });
    expect(approveRes.status).toBe(200);

    // Unified Login by USERNAME works for Seller
    const sellerLogin = await request('/api/v1/auth/unified-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'kaveri_seller', password: 'SellerPass123' }),
    });
    expect(sellerLogin.status).toBe(200);
    const { data: sellerAuth } = (await sellerLogin.json()) as { data: { user: { role: string }; token: string } };
    expect(sellerAuth.user.role).toBe('seller');

    // 4. Approved Seller publishes Chennai-only Pincode-restricted product
    const addProdRes = await request('/api/v1/seller/products', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sellerAuth.token}` },
      body: JSON.stringify({
        categoryId: 'cat-home',
        titleEn: 'Handmade Kumbakonam Lamp',
        descriptionEn: 'Traditional solid brass diya lamp',
        pricePaise: 120000,
        mrpPaise: 150000,
        initialStock: 10,
        availableCountries: [],
        availableStates: [],
        availableDistricts: [],
        availablePincodes: ['600001-600120'],
      }),
    });
    expect(addProdRes.status).toBe(201);
    const { data: createdProd } = (await addProdRes.json()) as { data: { id: string } };

    // Pincode availability endpoint test
    const pinOk = await request(`/api/v1/products/${createdProd.id}/check-availability`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ postalCode: '600028' }),
    });
    expect(((await pinOk.json()) as { data: { available: boolean } }).data.available).toBe(true);

    const pinBad = await request(`/api/v1/products/${createdProd.id}/check-availability`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ postalCode: '560001' }),
    });
    expect(((await pinBad.json()) as { data: { available: boolean } }).data.available).toBe(false);

    // 5. Seller creates Seller-Scoped Verifier & signs verifier in via unified-login
    const verCreate = await request('/api/v1/seller/verifiers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sellerAuth.token}` },
      body: JSON.stringify({
        username: 'kaveri_verifier',
        email: 'ver@kaveri.in',
        password: 'VerifierPassword1',
      }),
    });
    expect(verCreate.status).toBe(201);

    const verLogin = await request('/api/v1/auth/unified-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'kaveri_verifier', password: 'VerifierPassword1' }),
    });
    expect(verLogin.status).toBe(200);
    const { data: verAuth } = (await verLogin.json()) as { data: { user: { role: string }; redirectTo: string } };
    expect(verAuth.user.role).toBe('verifier');
    expect(verAuth.redirectTo).toBe('/verifier/');

    // 6. Customer registers with CID address & places COD order -> triggers WhatsApp Queue + Optimistic Claim
    const custReg = await request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'priya_buyer',
        fullName: 'Priya Dharshini',
        email: 'priya@example.com',
        phone: '9876501234',
        password: 'BuyerPassword123',
        address: {
          doorNo: '12A',
          street: 'Cathedral Rd',
          villageCity: 'Chennai',
          district: 'Chennai',
          state: 'Tamil Nadu',
          postalCode: '600028',
        },
      }),
    });
    expect(custReg.status).toBe(201);
    const { data: custAuth } = (await custReg.json()) as { data: { token: string } };

    // Out-of-region checkout blocked (Bengaluru 560001)
    const blockedCheckout = await request('/api/v1/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${custAuth.token}` },
      body: JSON.stringify({
        paymentMethod: 'cod',
        shippingAddress: {
          label: 'Other',
          recipientName: 'Priya',
          phone: '9876501234',
          line1: 'MG Road',
          city: 'Bengaluru',
          state: 'Karnataka',
          postalCode: '560001',
        },
        items: [{ productId: createdProd.id, quantity: 1 }],
      }),
    });
    expect(blockedCheckout.status).toBe(400);

    // Valid Chennai pincode COD checkout succeeds & enqueues WhatsApp notification
    const okCheckout = await request('/api/v1/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${custAuth.token}` },
      body: JSON.stringify({
        paymentMethod: 'cod',
        shippingAddress: {
          label: 'Home',
          recipientName: 'Priya',
          phone: '9876501234',
          line1: '12A Cathedral Road',
          city: 'Chennai',
          state: 'Tamil Nadu',
          postalCode: '600028',
        },
        items: [{ productId: createdProd.id, quantity: 1 }],
      }),
    });
    expect(okCheckout.status).toBe(201);

    // 7. Admin inspects WhatsApp queue & performs atomic claim + concurrent duplicate claim gets 409
    const waList = await request('/api/v1/admin/whatsapp/messages?status=PENDING', {
      headers: { Authorization: `Bearer ${adminAuth.token}` },
    });
    const waJson = (await waList.json()) as { data: { messages: Array<{ id: string; version: number }> } };
    expect(waJson.data.messages.length).toBeGreaterThanOrEqual(1);
    const firstMsg = waJson.data.messages[0];

    const claim1 = await request(`/api/v1/admin/whatsapp/claim/${firstMsg.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminAuth.token}` },
      body: JSON.stringify({ version: firstMsg.version }),
    });
    expect(claim1.status).toBe(200);

    const claimRace = await request(`/api/v1/admin/whatsapp/claim/${firstMsg.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminAuth.token}` },
      body: JSON.stringify({ version: firstMsg.version }),
    });
    expect(claimRace.status).toBe(409);

    // AI Shopping Assistant returns R2-backed picks
    const aiRes = await request('/api/v1/ai/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Best lamp under 2000' }),
    });
    expect(aiRes.status).toBe(200);
    const aiJson = (await aiRes.json()) as { data: { reply: string; products: unknown[] } };
    expect(aiJson.data.products.length).toBeGreaterThan(0);
  });

  it('recovers idempotently from partial ALTER TABLE migrations and concurrent cold-start isolates without 500 error', async () => {
    const db = new SqliteD1Database();
    const controlMigs = loadDomainMigrations('control');
    // Apply only 0001 and 0002 (simulating an existing live D1 database before VKShop parity upgrade)
    await applyMigrations(db, controlMigs.slice(0, 2));

    // Simulate a partial/raced ALTER TABLE ADD COLUMN before migration_versions recorded 0003
    await db.prepare("ALTER TABLE admin_users ADD COLUMN staff_type TEXT NOT NULL DEFAULT 'admin'").run();

    // Concurrent isolate migration race must succeed cleanly without duplicate column error
    const [r1, r2] = await Promise.all([
      applyMigrations(db, controlMigs),
      applyMigrations(db, controlMigs),
    ]);
    expect(r1.applied.length + r2.applied.length).toBeGreaterThanOrEqual(2);
    const ver = await db.prepare("SELECT version FROM migration_versions WHERE version = '0004_sessions'").first();
    expect(ver).toBeTruthy();
  });
});
