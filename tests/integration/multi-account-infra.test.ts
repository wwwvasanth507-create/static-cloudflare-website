import { describe, expect, it } from 'vitest';
import { RemoteD1Database, selectHealthyD1Shard, type D1ShardRecord } from '@vkshop/database';
import { STRICT_R2_BUCKET_CAP_BYTES } from '@vkshop/shared';
import { createVkshopTestHarness } from '../helpers/test-env.ts';

describe('Multi-Account Cloudflare Infrastructure — N D1 DBs + 9.5 GB/Account R2 + Workers', () => {
  it('enforces 1 R2 bucket per Cloudflare account capped at 9.5 GB and pools N accounts + N D1 DBs under Super Admin', async () => {
    const { request } = await createVkshopTestHarness();

    const boot = await request('/api/v1/auth/staff/bootstrap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Root Admin', email: 'root@vkshop.in', password: 'SuperPassword123' }),
    });
    expect(boot.status).toBe(201);
    const { data: adminAuth } = (await boot.json()) as { data: { token: string } };
    const authHeader = { 'Content-Type': 'application/json', Authorization: `Bearer ${adminAuth.token}` };

    // 1. Register 2 external Cloudflare Accounts
    const a1Res = await request('/api/v1/admin/storage/accounts', {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        accountName: 'Cloudflare Account 2',
        cloudflareAccountId: 'cf-acc-0002',
        credentialRef: 'cred_acc_2',
        workerUrl: 'https://vkshop-worker-2.workers.dev',
        priority: 10,
      }),
    });
    expect(a1Res.status).toBe(201);
    const { data: acc2 } = (await a1Res.json()) as { data: { id: string } };

    const a2Res = await request('/api/v1/admin/storage/accounts', {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        accountName: 'Cloudflare Account 3',
        cloudflareAccountId: 'cf-acc-0003',
        credentialRef: 'cred_acc_3',
        priority: 20,
      }),
    });
    expect(a2Res.status).toBe(201);
    const { data: acc3 } = (await a2Res.json()) as { data: { id: string } };

    // 2. Reject R2 bucket > 9.5 GB
    const overCap = await request('/api/v1/admin/storage/buckets', {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        accountUuid: acc2.id,
        bucketName: 'vkshop-r2-over',
        endpointUrl: 'https://cf-acc-0002.r2.cloudflarestorage.com',
        credentialRef: 'cred_acc_2',
        maxCapacityBytes: STRICT_R2_BUCKET_CAP_BYTES + 1024 * 1024,
        priority: 10,
      }),
    });
    expect(overCap.status).toBe(400);

    // 3. Register exact 9.5 GB R2 bucket on Account 2 -> Succeeds
    const b2Res = await request('/api/v1/admin/storage/buckets', {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        accountUuid: acc2.id,
        bucketName: 'vkshop-r2-acc2',
        endpointUrl: 'https://cf-acc-0002.r2.cloudflarestorage.com',
        credentialRef: 'cred_acc_2',
        maxCapacityBytes: STRICT_R2_BUCKET_CAP_BYTES,
        priority: 10,
      }),
    });
    expect(b2Res.status).toBe(201);

    // 4. Reject 2nd R2 bucket on Account 2 (strict 1 bucket per account)
    const dupBucketSameAcc = await request('/api/v1/admin/storage/buckets', {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        accountUuid: acc2.id,
        bucketName: 'vkshop-r2-acc2-second',
        endpointUrl: 'https://cf-acc-0002.r2.cloudflarestorage.com',
        credentialRef: 'cred_acc_2',
        maxCapacityBytes: STRICT_R2_BUCKET_CAP_BYTES,
        priority: 11,
      }),
    });
    expect(dupBucketSameAcc.status).toBe(409);

    // 5. Register Account 3's 9.5 GB R2 bucket -> Pooled capacity grows to 19.0 GB (+ primary)
    const b3Res = await request('/api/v1/admin/storage/buckets', {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        accountUuid: acc3.id,
        bucketName: 'vkshop-r2-acc3',
        endpointUrl: 'https://cf-acc-0003.r2.cloudflarestorage.com',
        credentialRef: 'cred_acc_3',
        maxCapacityBytes: STRICT_R2_BUCKET_CAP_BYTES,
        priority: 20,
      }),
    });
    expect(b3Res.status).toBe(201);

    // 6. Connect secondary D1 SQL Databases to Account 2 and Account 3
    const d1Res2 = await request('/api/v1/admin/infra/d1-shards', {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        accountUuid: acc2.id,
        domainName: 'catalog',
        d1DatabaseId: '11111111-2222-3333-4444-555555555552',
        bindingName: 'REMOTE_HTTP_D1',
        priority: 10,
        maxRowsReadDaily: 4500000,
        maxRowsWrittenDaily: 85000,
      }),
    });
    expect(d1Res2.status).toBe(201);

    const d1Res3 = await request('/api/v1/admin/infra/d1-shards', {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        accountUuid: acc3.id,
        domainName: 'orders',
        d1DatabaseId: '11111111-2222-3333-4444-555555555553',
        bindingName: 'REMOTE_HTTP_D1',
        priority: 20,
      }),
    });
    expect(d1Res3.status).toBe(201);

    // 7. Register secondary Edge Worker node
    const wrkRes = await request('/api/v1/admin/infra/workers', {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        accountUuid: acc2.id,
        serviceName: 'vkshop-edge-worker-2',
        workerEndpoint: 'https://vkshop-worker-2.workers.dev',
        credentialRef: 'cred_acc_2',
        priority: 10,
      }),
    });
    expect(wrkRes.status).toBe(201);

    // 8. Verify Super Admin unified overview reflects all N Accounts, N R2 Buckets, N D1 DBs, and Workers
    const ovRes = await request('/api/v1/admin/infra/overview', {
      headers: { Authorization: `Bearer ${adminAuth.token}` },
    });
    expect(ovRes.status).toBe(200);
    const { data: ov } = (await ovRes.json()) as {
      data: {
        pooledTotals: {
          totalAccounts: number;
          totalBuckets: number;
          totalR2CapacityBytes: number;
          totalD1Databases: number;
          totalWorkers: number;
        };
      };
    };
    expect(ov.pooledTotals.totalAccounts).toBeGreaterThanOrEqual(2);
    expect(ov.pooledTotals.totalBuckets).toBeGreaterThanOrEqual(2);
    expect(ov.pooledTotals.totalR2CapacityBytes).toBeGreaterThanOrEqual(2 * STRICT_R2_BUCKET_CAP_BYTES);
    expect(ov.pooledTotals.totalD1Databases).toBeGreaterThanOrEqual(2);
    expect(ov.pooledTotals.totalWorkers).toBeGreaterThanOrEqual(1);
  });

  it('executes queries via RemoteD1Database REST API and fails over when primary D1 hits free daily cap', async () => {
    const calledUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      calledUrls.push(String(input));
      return new Response(
        JSON.stringify({
          success: true,
          result: [{ results: [{ ok: 1 }], success: true, meta: { rows_read: 1, rows_written: 0 } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const remoteDb = new RemoteD1Database({
      accountId: 'cf-acc-0002',
      databaseId: 'db-uuid-2',
      apiToken: 'test-token',
      fetchFn: mockFetch,
    });
    const row = await remoteDb.prepare('SELECT 1 AS ok').first<{ ok: number }>();
    expect(row?.ok).toBe(1);
    expect(calledUrls[0]).toContain('/accounts/cf-acc-0002/d1/database/db-uuid-2/query');

    // Auto-failover test when primary D1 hits daily read limit
    const shards: D1ShardRecord[] = [
      {
        id: 'sh-1',
        account_uuid: 'acc-1',
        cloudflare_account_id: 'cf-1',
        credential_ref: 'c1',
        domain_name: 'catalog',
        d1_database_id: 'db-1',
        binding_name: 'DB_CATALOG',
        is_primary: 1,
        health_status: 'healthy',
        priority: 1,
        rows_read_today: 4_500_000, // exhausted free daily read cap
        rows_written_today: 100,
        storage_bytes_used: 1024,
        max_rows_read_daily: 4_500_000,
        max_rows_written_daily: 85_000,
        max_storage_bytes: 4_800_000_000,
        is_external_api: 0,
        is_enabled: 1,
      },
      {
        id: 'sh-2',
        account_uuid: 'acc-2',
        cloudflare_account_id: 'cf-2',
        credential_ref: 'c2',
        domain_name: 'catalog',
        d1_database_id: 'db-2',
        binding_name: 'REMOTE_HTTP_D1',
        is_primary: 0,
        health_status: 'healthy',
        priority: 2,
        rows_read_today: 1200,
        rows_written_today: 0,
        storage_bytes_used: 1024,
        max_rows_read_daily: 4_500_000,
        max_rows_written_daily: 85_000,
        max_storage_bytes: 4_800_000_000,
        is_external_api: 1,
        is_enabled: 1,
      },
    ];

    const selectedForRead = selectHealthyD1Shard(shards, 'catalog', 'read');
    expect(selectedForRead?.id).toBe('sh-2');
    const selectedForWrite = selectHealthyD1Shard(shards, 'catalog', 'write');
    expect(selectedForWrite?.id).toBe('sh-1');
  });
});
