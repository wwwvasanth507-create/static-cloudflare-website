import { describe, expect, it } from 'vitest';
import { signInternalHeaders } from '@vkshop/auth';
import { OFFICIAL_CLOUDFLARE_FREE_LIMITS, selectHealthyWorkerNode, STRICT_R2_BUCKET_CAP_BYTES } from '@vkshop/shared';
import { createVkshopTestHarness, type MemoryR2Bucket } from '../helpers/test-env.ts';

describe('Multi-Worker Multi-Account Cluster — Auto-Announce, Free-Limit Failover, Cross-Worker D1 & R2 Mesh', () => {
  it('auto-connects N Workers + D1 + R2, switches seamlessly at free limits under single domain, and shares D1 + R2 data across Workers', async () => {
    const h1 = await createVkshopTestHarness();
    const h2 = await createVkshopTestHarness(); // Second completely separate Cloudflare Account Worker + separate D1s + separate R2!

    // 1. Bootstrap Super Admin on Worker 1 (Primary Hub)
    const boot1 = await h1.request('/api/v1/auth/staff/bootstrap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Cluster Root', email: 'cluster@vkshop.test', password: 'SuperSecretPassword123' }),
    });
    expect(boot1.status).toBe(201);
    const { data: adminAuth } = (await boot1.json()) as { data: { token: string } };
    const adminHdr = { 'Content-Type': 'application/json', Authorization: `Bearer ${adminAuth.token}` };

    const clusterSecret = h1.env.INTERNAL_SERVICE_SIGNING_SECRET!;

    // 2. Newly deployed Worker 2 automatically announces itself + Account 2 + 1 R2 bucket (<= 9.5 GB) + its 6 own D1 DBs
    const announceBody = JSON.stringify({
      accountName: 'Cloudflare Account 2',
      cloudflareAccountId: '22223333444455556666777788889999',
      serviceName: 'vkshop-peer-2',
      workerEndpoint: 'https://vkshop-peer-2.acc2.workers.dev',
      clusterRole: 'peer',
      priority: 10,
      maxRequestsDaily: 95000,
      maxObservabilityDaily: 180000,
      requestsToday: 120,
      observabilityEventsToday: 0,
      r2Bucket: {
        bucketName: 'vkshop-media-acc2',
        maxCapacityBytes: 99_999_999_999, // Must be automatically clamped to strict 9.5 GB!
      },
      d1Databases: [
        { domainName: 'control', d1DatabaseId: 'd1-acc2-control', bindingName: 'DB_CONTROL' },
        { domainName: 'catalog', d1DatabaseId: 'd1-acc2-catalog', bindingName: 'DB_CATALOG' },
        { domainName: 'orders', d1DatabaseId: 'd1-acc2-orders', bindingName: 'DB_ORDERS' },
      ],
    });
    const sigHeaders = await signInternalHeaders({
      secret: clusterSecret,
      method: 'POST',
      path: '/api/v1/cluster/announce',
      bodyText: announceBody,
    });
    const annRes = await h1.request('/api/v1/cluster/announce', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...sigHeaders },
      body: announceBody,
    });
    expect(annRes.status).toBe(201);
    const annJson = (await annRes.json()) as {
      data: { connected: boolean; d1Count: number; bucketId: string; nodeId: string };
    };
    expect(annJson.data.connected).toBe(true);
    expect(annJson.data.d1Count).toBe(3);

    // Check R2 bucket capacity was strictly clamped to <= 9.5 GB AND free limits match 100k req / 200k obs
    expect(OFFICIAL_CLOUDFLARE_FREE_LIMITS.workersDailyRequests).toBe(100_000);
    expect(OFFICIAL_CLOUDFLARE_FREE_LIMITS.workersDailyObservabilityEvents).toBe(200_000);
    const bktRow = await h1.env.DB_CONTROL.prepare('SELECT max_capacity_bytes FROM storage_buckets WHERE id = ?')
      .bind(annJson.data.bucketId)
      .first<{ max_capacity_bytes: number }>();
    expect(Number(bktRow?.max_capacity_bytes)).toBeLessThanOrEqual(STRICT_R2_BUCKET_CAP_BYTES);

    // 3. Push primary Worker 1 (https://vkshop.test) past the 85% auto-switch threshold (88k / 95k)
    const hbRes = await h1.request('/api/v1/cluster/heartbeat', {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({
        workerEndpoint: 'https://vkshop.test',
        requestsToday: 88000,
        observabilityEventsToday: 12,
        latencyMs: 18,
      }),
    });
    expect(hbRes.status).toBe(200);

    const routeRes = await h1.request('/api/v1/cluster/route');
    expect(routeRes.status).toBe(200);
    const routeJson = (await routeRes.json()) as {
      data: {
        activeWorkerUrl: string;
        nodes: Array<{ serviceName: string; remainingRequests: number; observabilityEventsToday: number }>;
        capacitySummary: { totalWorkers: number; pooledDailyRequestsCap: number; pooledObservabilityCap: number };
      };
    };
    expect(routeJson.data.activeWorkerUrl).toBe('https://vkshop-peer-2.acc2.workers.dev');
    expect(routeJson.data.capacitySummary.totalWorkers).toBeGreaterThanOrEqual(2);
    expect(routeJson.data.capacitySummary.pooledDailyRequestsCap).toBeGreaterThanOrEqual(190_000);

    // Verify selectHealthyWorkerNode skips nodes hitting observability cap (200k) too!
    const routeCheck = selectHealthyWorkerNode([
      {
        id: 'w1',
        account_uuid: 'a1',
        service_name: 'w1',
        worker_endpoint: 'https://w1.workers.dev',
        health_status: 'healthy',
        priority: 1,
        requests_today: 1000,
        max_requests_daily: 95000,
        observability_events_today: 185000,
        max_observability_daily: 180000,
        is_enabled: 1,
        last_latency_ms: 10,
      },
      {
        id: 'w2',
        account_uuid: 'a2',
        service_name: 'w2',
        worker_endpoint: 'https://w2.workers.dev',
        health_status: 'healthy',
        priority: 5,
        requests_today: 500,
        max_requests_daily: 95000,
        observability_events_today: 50,
        max_observability_daily: 180000,
        is_enabled: 1,
        last_latency_ms: 15,
      },
    ]);
    expect(routeCheck?.node.worker_endpoint).toBe('https://w2.workers.dev');

    // 4. Data Sharing Across Separate Worker D1 Databases:
    // Create a brand & product in Hub (Worker 1 D1), export snapshot, and replicate cleanly into Worker 2's separate D1 DB!
    await h1.request('/api/v1/admin/brands', {
      method: 'POST',
      headers: adminHdr,
      body: JSON.stringify({ name: 'MultiCloud Audio', description: 'Shared across cluster' }),
    });

    const snapHeaders = await signInternalHeaders({
      secret: clusterSecret,
      method: 'GET',
      path: '/api/v1/cluster/snapshot/catalog',
    });
    const snapRes = await h1.request('/api/v1/cluster/snapshot/catalog', { headers: snapHeaders });
    expect(snapRes.status).toBe(200);
    const { data: snapData } = (await snapRes.json()) as { data: { domain: string; snapshot: unknown } };

    // Apply snapshot into Worker 2's totally separate DB_CATALOG!
    // Boot Worker 2 shards first by hitting health
    await h2.request('/api/v1/health');
    const repBody = JSON.stringify({ domain: 'catalog', snapshot: snapData.snapshot });
    const h2Secret = h2.env.INTERNAL_SERVICE_SIGNING_SECRET!;
    const repHeaders = await signInternalHeaders({
      secret: h2Secret,
      method: 'POST',
      path: '/api/v1/cluster/replicate',
      bodyText: repBody,
    });
    const repRes = await h2.request('/api/v1/cluster/replicate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...repHeaders },
      body: repBody,
    });
    expect(repRes.status).toBe(200);

    // Verify Worker 2 now serves the synced brand from its OWN separate DB_CATALOG!
    const w2Brand = await h2.env.DB_CATALOG.prepare("SELECT name FROM brands WHERE name = 'MultiCloud Audio'").first<{ name: string }>();
    expect(w2Brand?.name).toBe('MultiCloud Audio');

    // 5. Cross-Worker R2 Media Endpoint: upload media to Worker 1 R2 and stream via signed Peer /cluster/media/:objectId
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const form = new FormData();
    form.set('file', new Blob([pngBytes], { type: 'image/png' }), 'cluster-asset.png');
    form.set('category', 'product_image');
    form.set('entityType', 'product');
    form.set('entityId', 'prod_cluster_1');
    const upRes = await h1.request('/api/v1/storage/upload', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminAuth.token}` },
      body: form,
    });
    expect(upRes.status).toBe(201);
    const { data: uploaded } = (await upRes.json()) as { data: { objectId: string; objectKey: string } };
    expect((h1.env.R2_PRIMARY as unknown as MemoryR2Bucket).store.has(uploaded.objectKey)).toBe(true);

    const mediaHeaders = await signInternalHeaders({
      secret: clusterSecret,
      method: 'GET',
      path: `/api/v1/cluster/media/${uploaded.objectId}`,
    });
    const peerMediaRes = await h1.request(`/api/v1/cluster/media/${uploaded.objectId}`, { headers: mediaHeaders });
    expect(peerMediaRes.status).toBe(200);
    expect(peerMediaRes.headers.get('X-VKSHOP-Media-Node')).toBe('peer-r2');

    // 6. Hub real-account announcement deduplicates placeholder 'acc-primary' instead of creating a 3rd account!
    const hubAnnounceBody = JSON.stringify({
      accountName: 'Primary Hub Account',
      cloudflareAccountId: '11112222333344445555666677778888',
      serviceName: 'static-cloudflare-website',
      workerEndpoint: 'https://vkshop.test',
      nodeKey: 'self:11112222333344445555666677778888:static-cloudflare-website',
      clusterRole: 'hub',
      isPrimaryHub: true,
      priority: 1,
      r2Bucket: { bucketName: 'vkshop-media-primary' },
      d1Databases: [
        { domainName: 'control', d1DatabaseId: 'hub-d1-control', bindingName: 'DB_CONTROL', priority: 1 },
        { domainName: 'catalog', d1DatabaseId: 'hub-d1-catalog', bindingName: 'DB_CATALOG', priority: 1 },
      ],
    });
    const hubSigHeaders = await signInternalHeaders({
      secret: clusterSecret,
      method: 'POST',
      path: '/api/v1/cluster/announce',
      bodyText: hubAnnounceBody,
    });
    const hubAnnRes = await h1.request('/api/v1/cluster/announce', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...hubSigHeaders },
      body: hubAnnounceBody,
    });
    expect(hubAnnRes.status).toBe(201);

    const overviewRes = await h1.request('/api/v1/admin/infra/overview', {
      headers: { Authorization: `Bearer ${adminAuth.token}` },
    });
    expect(overviewRes.status).toBe(200);
    const overviewJson = (await overviewRes.json()) as {
      data: {
        accounts: Array<{ id: string; cloudflare_account_id: string }>;
        pooledTotals: { totalAccounts: number; totalBuckets: number; totalWorkers: number };
      };
    };
    expect(overviewJson.data.pooledTotals.totalAccounts).toBe(2);
    expect(overviewJson.data.pooledTotals.totalBuckets).toBe(2);
    expect(overviewJson.data.pooledTotals.totalWorkers).toBe(2);
    expect(overviewJson.data.accounts.some((a) => a.cloudflare_account_id === 'primary-worker-account')).toBe(false);
    expect(overviewJson.data.accounts.some((a) => a.cloudflare_account_id === '11112222333344445555666677778888')).toBe(true);

    // 7. Bidirectional Peer <-> Hub Timestamp Merge: Peer writes are merged into Hub AND older snapshots never clobber newer updated_at!
    const peerCustReg = await h2.request('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fullName: 'Peer Failover Shopper', email: 'peeruser@vkshop.test', password: 'Password1234' }),
    });
    expect(peerCustReg.status).toBe(201);
    const { data: peerCustAuth } = (await peerCustReg.json()) as { data: { user: { id: string } } };

    // Export customers snapshot from Peer h2 and merge into Hub h1
    const h2CustSnapHdr = await signInternalHeaders({
      secret: h2Secret,
      method: 'GET',
      path: '/api/v1/cluster/snapshot/customers',
    });
    const h2CustSnapRes = await h2.request('/api/v1/cluster/snapshot/customers', { headers: h2CustSnapHdr });
    expect(h2CustSnapRes.status).toBe(200);
    const { data: h2CustSnap } = (await h2CustSnapRes.json()) as { data: { snapshot: unknown } };

    const h1RepBody = JSON.stringify({ domain: 'customers', snapshot: h2CustSnap.snapshot });
    const h1RepHdr = await signInternalHeaders({
      secret: clusterSecret,
      method: 'POST',
      path: '/api/v1/cluster/replicate',
      bodyText: h1RepBody,
    });
    const h1MergeRes = await h1.request('/api/v1/cluster/replicate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...h1RepHdr },
      body: h1RepBody,
    });
    expect(h1MergeRes.status).toBe(200);

    // Hub h1 now has Peer's customer!
    const h1Customer = await h1.env.DB_CUSTOMERS.prepare('SELECT email FROM customers WHERE id = ?')
      .bind(peerCustAuth.user.id)
      .first<{ email: string }>();
    expect(h1Customer?.email).toBe('peeruser@vkshop.test');

    // Update customer name + newer updated_at on h2, then verify an older snapshot from h1 NEVER overwrites h2's newer row!
    const staleH1SnapRes = await h1.request('/api/v1/cluster/snapshot/customers', {
      headers: await signInternalHeaders({ secret: clusterSecret, method: 'GET', path: '/api/v1/cluster/snapshot/customers' }),
    });
    const { data: staleH1Snap } = (await staleH1SnapRes.json()) as { data: { snapshot: unknown } };

    const futureIso = new Date(Date.now() + 60_000).toISOString();
    await h2.env.DB_CUSTOMERS.prepare('UPDATE customers SET full_name = ?, updated_at = ? WHERE id = ?')
      .bind('Newer Peer Name', futureIso, peerCustAuth.user.id)
      .run();

    const h2ProtectBody = JSON.stringify({ domain: 'customers', snapshot: staleH1Snap.snapshot });
    const h2ProtectRes = await h2.request('/api/v1/cluster/replicate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(await signInternalHeaders({
          secret: h2Secret,
          method: 'POST',
          path: '/api/v1/cluster/replicate',
          bodyText: h2ProtectBody,
        })),
      },
      body: h2ProtectBody,
    });
    expect(h2ProtectRes.status).toBe(200);

    const h2After = await h2.env.DB_CUSTOMERS.prepare('SELECT full_name FROM customers WHERE id = ?')
      .bind(peerCustAuth.user.id)
      .first<{ full_name: string }>();
    expect(h2After?.full_name).toBe('Newer Peer Name');

    // 8. Mirror R2 binary file from h1 -> h2 via /cluster/media-upload & verify /cluster/apply-deletes removes deleted records + R2 file
    const h2UploadHdrs = await signInternalHeaders({
      secret: h2Secret,
      method: 'POST',
      path: '/api/v1/cluster/media-upload',
      bodyText: '',
    });
    const mirrorForm = new FormData();
    mirrorForm.set('objectKey', uploaded.objectKey);
    mirrorForm.set('mimeType', 'image/png');
    mirrorForm.set('file', new File([pngBytes], 'cluster-asset.png', { type: 'image/png' }));
    const mirrorRes = await h2.request('/api/v1/cluster/media-upload', {
      method: 'POST',
      headers: h2UploadHdrs,
      body: mirrorForm,
    });
    expect(mirrorRes.status).toBe(201);
    expect((h2.env.R2_PRIMARY as unknown as MemoryR2Bucket).store.has(uploaded.objectKey)).toBe(true);

    // Tombstone delete propagates removal to Peer DB & Peer R2!
    const delBody = JSON.stringify({
      deletes: [{ domain: 'catalog', table: 'brands', column: 'name', value: 'MultiCloud Audio' }],
      r2Keys: [uploaded.objectKey],
    });
    const delRes = await h2.request('/api/v1/cluster/apply-deletes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(await signInternalHeaders({
          secret: h2Secret,
          method: 'POST',
          path: '/api/v1/cluster/apply-deletes',
          bodyText: delBody,
        })),
      },
      body: delBody,
    });
    expect(delRes.status).toBe(200);
    const deletedBrand = await h2.env.DB_CATALOG.prepare("SELECT id FROM brands WHERE name = 'MultiCloud Audio'").first();
    expect(deletedBrand).toBeNull();
    expect((h2.env.R2_PRIMARY as unknown as MemoryR2Bucket).store.has(uploaded.objectKey)).toBe(false);

    // 9. Incremental delta export (?since=) & zero-write no-op replication guard
    const syncLogsBefore = await h1.env.DB_CONTROL.prepare('SELECT COUNT(*) AS cnt FROM cluster_sync_log').first<{ cnt: number }>();
    const snapAgain = await h1.request('/api/v1/cluster/snapshot/customers', {
      headers: await signInternalHeaders({ secret: clusterSecret, method: 'GET', path: '/api/v1/cluster/snapshot/customers' }),
    });
    const { data: againData } = (await snapAgain.json()) as { data: { snapshot: unknown } };
    const noopBody = JSON.stringify({ domain: 'customers', snapshot: againData.snapshot });
    const noopRes = await h1.request('/api/v1/cluster/replicate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(await signInternalHeaders({ secret: clusterSecret, method: 'POST', path: '/api/v1/cluster/replicate', bodyText: noopBody })),
      },
      body: noopBody,
    });
    expect(noopRes.status).toBe(200);
    const noopJson = (await noopRes.json()) as { data: { restoredRows: number } };
    expect(noopJson.data.restoredRows).toBe(0);

    const syncLogsAfter = await h1.env.DB_CONTROL.prepare('SELECT COUNT(*) AS cnt FROM cluster_sync_log').first<{ cnt: number }>();
    expect(syncLogsAfter?.cnt).toBe(syncLogsBefore?.cnt);

    // Delta ?since= on h2 only exports rows touched at/after futureIso (skipping untouched historical rows)
    const deltaHdr = await signInternalHeaders({ secret: h2Secret, method: 'GET', path: '/api/v1/cluster/snapshot/customers' });
    const deltaRes = await h2.request(`/api/v1/cluster/snapshot/customers?since=${encodeURIComponent(futureIso)}`, {
      headers: deltaHdr,
    });
    expect(deltaRes.status).toBe(200);
    const deltaJson = (await deltaRes.json()) as {
      data: { snapshot: { tables: { customers: Array<{ full_name: string }> } } };
    };
    expect(deltaJson.data.snapshot.tables.customers.length).toBe(1);
    expect(deltaJson.data.snapshot.tables.customers[0].full_name).toBe('Newer Peer Name');
  });
});
