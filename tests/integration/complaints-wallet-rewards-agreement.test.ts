import { describe, expect, it } from 'vitest';
import { createVkshopTestHarness } from '../helpers/test-env.ts';

describe('VKSHOP End-to-End: Seller Legal Agreement Gate, Wallet Top-Up, Rewards Checkout, Order Complaints & All-Activity WhatsApp', () => {
  it('enforces seller agreement view + PDF, wallet top-up via Admin QR & Verifier, admin rewards purchase, order complaints to seller+admin+reply, primary reg address, and weekly sales WA', async () => {
    const { request, env } = await createVkshopTestHarness();

    // 1. Bootstrap Super Admin
    const bootRes = await request('/api/v1/auth/staff/bootstrap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'VK Super Admin', email: 'super@vkshop.test', password: 'SuperSecretPassword123' }),
    });
    expect(bootRes.status).toBe(201);
    const { data: adminAuth } = (await bootRes.json()) as { data: { token: string } };
    const adminHdr = { 'Content-Type': 'application/json', Authorization: `Bearer ${adminAuth.token}` };

    // 2. Register Seller 1 & Seller 2
    const sellerRegRes = await request('/api/v1/sellers/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'madurai_crafts',
        ownerName: 'Karthik M',
        email: 'madurai@vkshop.test',
        password: 'SellerPass123',
        storeName: 'Madurai Craft Bazaar',
        storeAddress: '12 West Masi Street, Madurai, TN',
        storeContact: '9876540011',
        upiId: 'madurai@upi',
        aadhaarNumber: '998877665544',
        agreedToTerms: true,
        aadhaarFrontKey: 'kyc/front1',
        aadhaarBackKey: 'kyc/back1',
        photoKey: 'kyc/photo1',
        signatureKey: 'kyc/sig1',
      }),
    });
    expect(sellerRegRes.status).toBe(201);
    const { data: seller1 } = (await sellerRegRes.json()) as { data: { storeId: string; token: string } };
    const sellerHdr = { 'Content-Type': 'application/json', Authorization: `Bearer ${seller1.token}` };

    const seller2RegRes = await request('/api/v1/sellers/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'fake_seller',
        ownerName: 'Fake Seller',
        email: 'fake@vkshop.test',
        password: 'SellerPass123',
        storeName: 'Fake Bazaar',
        storeAddress: 'Unknown',
        storeContact: '9876540022',
        upiId: 'fake@upi',
        aadhaarNumber: '112233445566',
        agreedToTerms: true,
        aadhaarFrontKey: 'kyc/f2',
        aadhaarBackKey: 'kyc/b2',
        photoKey: 'kyc/p2',
        signatureKey: 'kyc/s2',
      }),
    });
    expect(seller2RegRes.status).toBe(201);
    const { data: seller2 } = (await seller2RegRes.json()) as { data: { storeId: string } };

    // Admin CANNOT approve or reject pending seller before viewing Agreement PDF
    const blockedApprove = await request(`/api/v1/admin/sellers/${seller1.storeId}/approve`, {
      method: 'POST',
      headers: adminHdr,
    });
    expect(blockedApprove.status).toBe(409);

    const blockedReject = await request(`/api/v1/admin/sellers/${seller2.storeId}/reject`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ status: 'Rejected', reason: 'Invalid docs' }),
    });
    expect(blockedReject.status).toBe(409);

    // Admin downloads/views Seller 1 Legal KYC Agreement PDF (returns valid PDF 1.4 bytes and unlocks approval)
    const pdfRes = await request(`/api/v1/admin/sellers/${seller1.storeId}/agreement-pdf`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${adminAuth.token}` },
    });
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get('content-type')).toContain('application/pdf');
    const pdfText = await pdfRes.text();
    expect(pdfText.startsWith('%PDF-1.4')).toBe(true);
    expect(pdfText).toContain('Madurai Craft Bazaar');
    expect(pdfText).toContain('998877665544');
    expect(pdfText).toContain('SELLER KYC LEGAL AGREEMENT');
    expect(pdfText).toContain('initiate legal action against the registered address');

    // View Seller 2 HTML Agreement & Reject Seller 2
    const htmlAgr = await request(`/api/v1/admin/sellers/${seller2.storeId}/agreement-pdf?format=html`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${adminAuth.token}` },
    });
    expect(htmlAgr.status).toBe(200);
    expect(await htmlAgr.text()).toContain('Fake Bazaar');

    const rejectRes = await request(`/api/v1/admin/sellers/${seller2.storeId}/reject`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ status: 'Rejected', reason: 'Incomplete KYC photo' }),
    });
    expect(rejectRes.status).toBe(200);

    // Now Approve Seller 1 -> triggers SELLER_APPROVED WhatsApp
    const approveRes = await request(`/api/v1/admin/sellers/${seller1.storeId}/approve`, {
      method: 'POST',
      headers: adminHdr,
    });
    expect(approveRes.status).toBe(200);

    // 3. Approved Seller adds a product -> triggers NEW_PRODUCT_ADDED WhatsApp
    const addProd = await request('/api/v1/seller/products', {
      method: 'POST',
      headers: sellerHdr,
      body: JSON.stringify({
        categoryId: 'cat-electronics',
        titleEn: 'Handmade Brass Vilakku Lamp',
        descriptionEn: 'Traditional Thanjavur brass lamp',
        pricePaise: 30000,
        mrpPaise: 45000,
        initialStock: 20,
      }),
    });
    expect(addProd.status).toBe(201);
    const { data: prod } = (await addProd.json()) as { data: { id: string } };

    // 4. Customer registers WITH address -> saved as Primary (is_default = 1)
    const custReg = await request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'priya_k',
        fullName: 'Priya Krishnan',
        email: 'priya@vkshop.test',
        phone: '9876543210',
        password: 'CustPassword123',
        address: {
          doorNo: '22A',
          street: 'Gandhi Road',
          villageCity: 'Madurai',
          district: 'Madurai',
          state: 'Tamil Nadu',
          postalCode: '625001',
          contactNumber: '9876543210',
        },
      }),
    });
    expect(custReg.status).toBe(201);
    const { data: custAuth } = (await custReg.json()) as { data: { user: { id: string }; token: string } };
    const custHdr = { 'Content-Type': 'application/json', Authorization: `Bearer ${custAuth.token}` };

    const addrListRes = await request('/api/v1/customers/addresses', { headers: custHdr });
    const { data: addrList } = (await addrListRes.json()) as { data: { addresses: Array<Record<string, unknown>> } };
    expect(addrList.addresses.length).toBe(1);
    expect(addrList.addresses[0].label).toBe('Primary');
    expect(addrList.addresses[0].is_default).toBe(1);
    const primaryAddrId = String(addrList.addresses[0].id);

    // Customer adds alternate Office address (not overriding Primary)
    const altAddrRes = await request('/api/v1/customers/addresses', {
      method: 'POST',
      headers: custHdr,
      body: JSON.stringify({
        label: 'Work',
        recipientName: 'Priya Office',
        phone: '9876543210',
        line1: 'TIDEL Park, Taramani',
        city: 'Chennai',
        state: 'Tamil Nadu',
        postalCode: '600113',
        isDefault: false,
      }),
    });
    expect(altAddrRes.status).toBe(201);

    // 5. Wallet Top-Up using exact order UPI QR + Verifier workflow
    const topup1Res = await request('/api/v1/customers/wallet/topup', {
      method: 'POST',
      headers: custHdr,
      body: JSON.stringify({ amountPaise: 50000 }),
    });
    expect(topup1Res.status).toBe(201);
    const { data: topup1 } = (await topup1Res.json()) as {
      data: { orderId: string; orderNumber: string; paymentId: string; upiId: string; qrSvg: string };
    };
    expect(topup1.orderNumber.startsWith('WAL-')).toBe(true);
    expect(topup1.qrSvg).toContain('<svg');

    // Submit 12-digit UTR
    const submitUtr1 = await request('/api/v1/payments/upi/submit-utr', {
      method: 'POST',
      headers: custHdr,
      body: JSON.stringify({ paymentId: topup1.paymentId, utrNumber: '777788889999', customerNote: 'GPay topup' }),
    });
    expect(submitUtr1.status).toBe(201);

    // Wallet NOT credited before Verifier approves
    const preDash = await request('/api/v1/customers/dashboard', { headers: custHdr });
    const preDashJson = (await preDash.json()) as { data: { walletBalancePaise: number; orders: unknown[]; walletTopups: unknown[] } };
    expect(preDashJson.data.walletBalancePaise).toBe(0);
    expect(preDashJson.data.orders.length).toBe(0); // wallet topups are separate from physical product orders
    expect(preDashJson.data.walletTopups.length).toBe(1);

    // Verifier inspects queue and APPROVES top-up 1
    const vQueue = await request('/api/v1/verifier/payments?status=PENDING', { headers: adminHdr });
    const vQueueJson = (await vQueue.json()) as { data: { items: Array<{ id: string; order_id: string }> } };
    const pv1 = vQueueJson.data.items.find((p) => p.order_id === topup1.orderId);
    expect(pv1).toBeTruthy();

    const vApprove = await request(`/api/v1/verifier/payments/${pv1!.id}/decision`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ decision: 'APPROVE' }),
    });
    expect(vApprove.status).toBe(200);

    // Reject a second wallet top-up with reason -> verify wallet stays unchanged and reason saved
    const topup2Res = await request('/api/v1/customers/wallet/topup', {
      method: 'POST',
      headers: custHdr,
      body: JSON.stringify({ amountPaise: 25000 }),
    });
    const { data: topup2 } = (await topup2Res.json()) as { data: { orderId: string; paymentId: string } };
    await request('/api/v1/payments/upi/submit-utr', {
      method: 'POST',
      headers: custHdr,
      body: JSON.stringify({ paymentId: topup2.paymentId, utrNumber: '666655554444' }),
    });
    const vQueue2 = await request('/api/v1/verifier/payments?status=PENDING', { headers: adminHdr });
    const vQueue2Json = (await vQueue2.json()) as { data: { items: Array<{ id: string; order_id: string }> } };
    const pv2 = vQueue2Json.data.items.find((p) => p.order_id === topup2.orderId);
    await request(`/api/v1/verifier/payments/${pv2!.id}/decision`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ decision: 'REJECT', reason: 'Bank statement mismatch' }),
    });

    const postDash = await request('/api/v1/customers/dashboard', { headers: custHdr });
    const postDashJson = (await postDash.json()) as {
      data: { walletBalancePaise: number; walletTopups: Array<{ order_id?: string; decision_reason?: string }> };
    };
    expect(postDashJson.data.walletBalancePaise).toBe(50000);
    expect(postDashJson.data.walletTopups.some((t) => t.decision_reason === 'Bank statement mismatch')).toBe(true);

    // 6. Admin sets Reward rules & awards 400 Reward Points (₹400 value) -> Customer buys ₹300 + ₹49 = ₹349 product using Reward Points!
    const setRewardsRes = await request('/api/v1/admin/rewards/settings', {
      method: 'PUT',
      headers: adminHdr,
      body: JSON.stringify({ enableRewards: true, pointsPer100Inr: 10, pointValuePaise: 100, maxRedeemPercent: 100 }),
    });
    expect(setRewardsRes.status).toBe(200);

    const grantPtsRes = await request(`/api/v1/admin/customers/${custAuth.user.id}/rewards`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ points: 400, txType: 'credit', description: 'Welcome Loyalty Bonus' }),
    });
    expect(grantPtsRes.status).toBe(200);

    // Checkout using Primary Address & Reward Points (100% paid via wallet_points!)
    const checkoutRes = await request('/api/v1/checkout', {
      method: 'POST',
      headers: custHdr,
      body: JSON.stringify({
        addressId: primaryAddrId,
        paymentMethod: 'wallet_points',
        useRewardPoints: true,
        useWallet: true,
        items: [{ productId: prod.id, quantity: 1 }],
      }),
    });
    expect(checkoutRes.status).toBe(201);
    const { data: orderCreated } = (await checkoutRes.json()) as {
      data: { orderId: string; orderNumber: string; remainingPayablePaise: number; totalPaise: number };
    };
    expect(orderCreated.remainingPayablePaise).toBe(0);

    // 7. Customer opens Order Detail & Raises Complaint -> goes to BOTH Seller & Admin -> Admin warns Seller with Details -> Seller replies!
    const raiseComp = await request('/api/v1/customers/complaints', {
      method: 'POST',
      headers: custHdr,
      body: JSON.stringify({
        orderId: orderCreated.orderId,
        orderNumber: orderCreated.orderNumber,
        sellerId: seller1.storeId,
        subject: 'Outer brass polish scratched',
        description: 'Received item with minor scratch on base.',
      }),
    });
    expect(raiseComp.status).toBe(201);
    const { data: raisedComp } = (await raiseComp.json()) as { data: { id: string } };

    // Concern Seller sees the complaint in Seller Dashboard
    const sellerDash = await request('/api/v1/seller/dashboard', { headers: sellerHdr });
    const sellerDashJson = (await sellerDash.json()) as {
      data: { complaints: Array<{ id: string; order_number: string; subject: string }> };
    };
    expect(sellerDashJson.data.complaints.some((c) => c.id === raisedComp.id && c.order_number === orderCreated.orderNumber)).toBe(true);

    // Admin sends warning + detailed notes to Seller
    const warnRes = await request(`/api/v1/admin/complaints/${raisedComp.id}/warn`, {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({
        warningMessage: 'Dispatch QC check failed on brass order.',
        adminDetails: 'Please arrange replacement polish kit within 48h and respond.',
        status: 'Investigating',
      }),
    });
    expect(warnRes.status).toBe(200);

    // Seller replies to complaint
    const replyRes = await request(`/api/v1/seller/complaints/${raisedComp.id}/reply`, {
      method: 'POST',
      headers: sellerHdr,
      body: JSON.stringify({
        reply: 'Apologies! Dispatching replacement unit today with extra bubble wrap.',
        status: 'Resolved',
      }),
    });
    expect(replyRes.status).toBe(200);

    // Customer dashboard reflects Admin Warning + Details + Seller Reply
    const custAfterComp = await request('/api/v1/customers/dashboard', { headers: custHdr });
    const custAfterJson = (await custAfterComp.json()) as {
      data: { complaints: Array<Record<string, unknown>> };
    };
    const compRecord = custAfterJson.data.complaints.find((c) => String(c.id) === raisedComp.id);
    expect(compRecord?.warning_message).toContain('Dispatch QC check failed');
    expect(compRecord?.admin_details).toContain('48h');
    expect(compRecord?.seller_reply).toContain('Dispatching replacement unit');
    expect(compRecord?.status).toBe('Resolved');

    // 8. Weekly Seller Sales WhatsApp report (both Admin trigger & Seller self-trigger)
    const weeklyAdmin = await request('/api/v1/admin/sellers/weekly-sales-whatsapp', {
      method: 'POST',
      headers: adminHdr,
      body: '{}',
    });
    expect(weeklyAdmin.status).toBe(200);

    const weeklySeller = await request('/api/v1/seller/weekly-sales-whatsapp', {
      method: 'POST',
      headers: sellerHdr,
    });
    expect(weeklySeller.status).toBe(200);

    // 9. Verify ALL WhatsApp activity events were generated live in DB_CONTROL
    const waRows = await env.DB_CONTROL.prepare('SELECT event_type FROM whatsapp_messages').all<{ event_type: string }>();
    const events = new Set((waRows.results ?? []).map((r) => r.event_type));
    for (const requiredEv of [
      'SELLER_APPROVED',
      'SELLER_REJECTED',
      'NEW_PRODUCT_ADDED',
      'WALLET_TOPUP_SUBMITTED',
      'WALLET_TOPUP_APPROVED',
      'WALLET_TOPUP_REJECTED',
      'REWARD_POINTS_ADJUSTED',
      'ORDER_PLACED',
      'COMPLAINT_RAISED',
      'COMPLAINT_WARNING_ADMIN',
      'COMPLAINT_SELLER_REPLY',
      'WEEKLY_SELLER_SALES',
    ]) {
      expect(events.has(requiredEv)).toBe(true);
    }
  });
});
