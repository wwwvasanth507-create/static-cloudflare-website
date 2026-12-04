import { hasPermission, signInternalHeaders } from '@vkshop/auth';
import { AppError, STRICT_R2_BUCKET_CAP_BYTES, okEnvelope } from '@vkshop/shared';
import { R2StorageRouter, type StorageCategory, type S3Credentials } from '@vkshop/storage';
import { accountRegisterSchema, bucketRegisterSchema, storageReserveSchema } from '@vkshop/validation';
import { Hono } from 'hono';
import type { GatewayVariables, VkshopEnv } from '../../gateway/src/env.ts';
import { assertR2UploadAllowed, recordMetric } from '../../gateway/src/free-tier-guard.ts';
import { replicateR2ObjectToPeers, resolveClusterSecret } from '../../infra-service/src/cluster-mesh.ts';

export function buildCredentialResolver(env: VkshopEnv): (ref: string) => S3Credentials | null {
  let accessMap: Record<string, string> = {};
  let secretMap: Record<string, string> = {};
  try {
    if (env.R2_ACCESS_KEY_IDS) accessMap = JSON.parse(env.R2_ACCESS_KEY_IDS);
    if (env.R2_SECRET_ACCESS_KEYS) secretMap = JSON.parse(env.R2_SECRET_ACCESS_KEYS);
  } catch {
    // ignore malformed JSON
  }
  return (ref: string) => {
    const accessKeyId = accessMap[ref];
    const secretAccessKey = secretMap[ref];
    if (!accessKeyId || !secretAccessKey) return null;
    return { accessKeyId, secretAccessKey, region: 'auto' };
  };
}

export function createStorageRouter(env: VkshopEnv): R2StorageRouter {
  return new R2StorageRouter({
    controlDb: env.DB_CONTROL,
    resolveCredentials: buildCredentialResolver(env),
    primaryBinding: env.R2_PRIMARY,
  });
}

export function createStorageRoutes() {
  const app = new Hono<{ Bindings: VkshopEnv; Variables: GatewayVariables }>();

  // Steps 1-11: Reserve R2 bucket capacity & get short-lived presigned upload URL
  app.post('/storage/reserve', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Authentication required.', 401, 'UNAUTHORIZED');
    const body = storageReserveSchema.parse(await c.req.json());
    await assertR2UploadAllowed(c.env, body.sizeBytes);

    if (
      ['product_image', 'product_video', 'product_document', 'store_banner', 'store_logo', 'category_image'].includes(
        body.category
      ) &&
      !hasPermission(session.role, 'catalog:*', session.permissions) &&
      session.role !== 'seller'
    ) {
      throw new AppError('Seller or Admin permission required for catalog/store media.', 403, 'FORBIDDEN');
    }

    const router = createStorageRouter(c.env);
    const result = await router.reserveAndPresignUpload({
      requesterId: session.sub,
      category: body.category,
      entityType: body.entityType,
      entityId: body.entityId,
      mimeType: body.mimeType,
      sizeBytes: body.sizeBytes,
      checksumSha256: body.checksumSha256,
      uploadMode: body.uploadMode,
    });
    return c.json(okEnvelope(result, c.get('requestId')), 201);
  });

  // Steps 13-17: Verify checksum/size & commit object metadata
  app.post('/storage/commit', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Authentication required.', 401, 'UNAUTHORIZED');
    const body = (await c.req.json()) as {
      reservationId: string;
      objectId: string;
      verifiedSizeBytes: number;
      verifiedChecksumSha256: string;
      hlsManifestKey?: string;
    };
    const router = createStorageRouter(c.env);
    await router.commitReservedUpload(body);
    return c.json(okEnvelope({ committed: true, objectId: body.objectId }, c.get('requestId')));
  });

  // Direct multipart form upload through Storage Router (validates magic bytes + SHA-256 + automatic bucket failover)
  app.post('/storage/upload', async (c) => {
    const session = c.get('session');
    if (!session) throw new AppError('Authentication required.', 401, 'UNAUTHORIZED');
    const form = await c.req.formData();
    const file = form.get('file');
    if (!(file instanceof File)) {
      throw new AppError('Multipart field "file" is required.', 400, 'MISSING_FILE');
    }
    const category = String(form.get('category') || 'other_media') as StorageCategory;
    const entityType = String(form.get('entityType') || 'product');
    const entityId = String(form.get('entityId') || 'general');
    const hlsManifestKey = String(form.get('hlsManifestKey') || '').trim() || undefined;

    if (
      ['product_image', 'product_video', 'product_document', 'store_banner', 'store_logo', 'category_image'].includes(category) &&
      !hasPermission(session.role, 'catalog:*', session.permissions) &&
      session.role !== 'seller'
    ) {
      throw new AppError('Seller or Admin permission required.', 403, 'FORBIDDEN');
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    await assertR2UploadAllowed(c.env, bytes.byteLength);
    const router = createStorageRouter(c.env);
    const uploaded = await router.uploadBytesWithFailover({
      requesterId: session.sub,
      category,
      entityType,
      entityId,
      mimeType: file.type,
      bytes,
      hlsManifestKey,
    });
    recordMetric(c.env, 'r2ClassA', 1);

    // Mirror uploaded binary immediately to Peer Workers' R2 buckets in waitUntil (0ms user latency)
    const mirrorTask = replicateR2ObjectToPeers(c.env, {
      objectKey: uploaded.objectKey,
      mimeType: file.type,
      bytes,
    }).catch(() => {});
    try {
      c.executionCtx.waitUntil(mirrorTask);
    } catch {
      // test runtime without executionCtx
    }

    return c.json(
      okEnvelope(
        {
          ...uploaded,
          deliveryUrl: `/api/v1/storage/objects/${uploaded.objectId}`,
        },
        c.get('requestId')
      ),
      201
    );
  });

  // Multipart Upload Lifecycle
  app.post('/storage/multipart/init', async (c) => {
    const session = c.get('session');
    if (!session || !hasPermission(session.role, 'catalog:*')) {
      throw new AppError('Forbidden.', 403, 'FORBIDDEN');
    }
    const body = (await c.req.json()) as { bucketId: string; objectKey: string; mimeType: string };
    const router = createStorageRouter(c.env);
    const res = await router.initiateMultipartUpload(body);
    return c.json(okEnvelope(res, c.get('requestId')), 201);
  });

  app.post('/storage/multipart/part-url', async (c) => {
    const session = c.get('session');
    if (!session || !hasPermission(session.role, 'catalog:*')) {
      throw new AppError('Forbidden.', 403, 'FORBIDDEN');
    }
    const body = (await c.req.json()) as {
      bucketId: string;
      objectKey: string;
      uploadId: string;
      partNumber: number;
    };
    const router = createStorageRouter(c.env);
    const url = await router.presignMultipartPart(body);
    return c.json(okEnvelope({ presignedPartUrl: url }, c.get('requestId')));
  });

  app.post('/storage/multipart/complete', async (c) => {
    const session = c.get('session');
    if (!session || !hasPermission(session.role, 'catalog:*')) {
      throw new AppError('Forbidden.', 403, 'FORBIDDEN');
    }
    const body = (await c.req.json()) as {
      bucketId: string;
      objectKey: string;
      uploadId: string;
      parts: Array<{ partNumber: number; etag: string }>;
    };
    const router = createStorageRouter(c.env);
    await router.completeMultipartUpload(body);
    return c.json(okEnvelope({ completed: true }, c.get('requestId')));
  });

  app.post('/storage/multipart/abort', async (c) => {
    const session = c.get('session');
    if (!session || !hasPermission(session.role, 'catalog:*')) {
      throw new AppError('Forbidden.', 403, 'FORBIDDEN');
    }
    const body = (await c.req.json()) as { bucketId: string; objectKey: string; uploadId: string };
    const router = createStorageRouter(c.env);
    await router.abortMultipartUpload(body);
    return c.json(okEnvelope({ aborted: true }, c.get('requestId')));
  });

  // Safe Media Delivery (resolves object metadata from Control DB + Cloudflare Edge Cache for public media)
  app.get('/storage/objects/:id', async (c) => {
    const objectId = c.req.param('id');
    const edgeCache =
      typeof caches !== 'undefined' && 'default' in caches
        ? (caches as unknown as { default: Cache }).default
        : null;
    const cacheReq = new Request(c.req.url);
    if (edgeCache && !c.req.header('Authorization')) {
      const hit = await edgeCache.match(cacheReq);
      if (hit) return hit;
    }

    const obj = await c.env.DB_CONTROL.prepare(
      `SELECT o.*, b.bucket_name, b.account_uuid, b.endpoint_url, b.credential_ref, b.is_private, b.priority
       FROM storage_objects o JOIN storage_buckets b ON b.id = o.bucket_id
       WHERE o.id = ? AND o.status = 'ACTIVE'`
    )
      .bind(objectId)
      .first<{
        id: string;
        bucket_id: string;
        account_uuid: string;
        object_key: string;
        mime_type: string;
        category: string;
        uploaded_by: string;
        is_private: number;
        priority: number;
      }>();

    if (!obj) throw new AppError('Storage object not found.', 404, 'OBJECT_NOT_FOUND');

    // Enforce authorization for private customer uploads & order invoices
    const isPrivateMedia = obj.category === 'order_invoice' || obj.category === 'customer_upload';
    if (isPrivateMedia) {
      const session = c.get('session');
      const allowedRoles = ['super_admin', 'admin', 'sub_admin', 'payment_verifier', 'verifier'];
      if (!session || (session.sub !== obj.uploaded_by && !allowedRoles.includes(session.role))) {
        throw new AppError('Forbidden.', 403, 'FORBIDDEN');
      }
    }

    // Always check local R2_PRIMARY first because live & batch sync mirror media across all Workers
    if (c.env.R2_PRIMARY) {
      const r2Obj = await c.env.R2_PRIMARY.get(obj.object_key);
      recordMetric(c.env, 'r2ClassB', 1);
      if (r2Obj) {
        const resp = new Response(r2Obj.body, {
          status: 200,
          headers: {
            'Content-Type': obj.mime_type,
            'Cache-Control': isPrivateMedia ? 'private, no-store' : 'public, max-age=86400',
            'X-Content-Type-Options': 'nosniff',
          },
        });
        if (!isPrivateMedia && edgeCache) {
          const putPromise = edgeCache.put(cacheReq, resp.clone()).catch(() => {});
          try {
            c.executionCtx.waitUntil(putPromise);
          } catch {
            // Test env without executionCtx
          }
        }
        return resp;
      }
    }

    // Cross-Worker R2 Media Bridge: stream from any healthy Peer Worker & self-heal into local R2!
    const selfName = typeof c.env.NODE_SERVICE_NAME === 'string' ? c.env.NODE_SERVICE_NAME.trim() : '';
    const peerNodes = await c.env.DB_CONTROL.prepare(
      `SELECT service_name, worker_endpoint FROM service_registry
       WHERE resource_type = 'worker' AND is_enabled = 1 AND health_status != 'offline'
         AND worker_endpoint IS NOT NULL
       ORDER BY CASE WHEN r2_bucket_id = ? THEN 0 ELSE 1 END, priority ASC`
    )
      .bind(obj.bucket_id)
      .all<{ service_name: string; worker_endpoint: string }>()
      .catch(() => ({ results: [] }));
    const secret = await resolveClusterSecret(c.env);
    if (secret) {
      for (const p of peerNodes.results ?? []) {
        if (!p.worker_endpoint || p.worker_endpoint.startsWith('http://local-')) continue;
        if (selfName && p.service_name === selfName) continue;
        const peerPath = `/api/v1/cluster/media/${encodeURIComponent(obj.id)}`;
        const headers = await signInternalHeaders({ secret, method: 'GET', path: peerPath });
        const peerRes = await fetch(`${p.worker_endpoint.replace(/\/+$/, '')}${peerPath}`, { headers }).catch(() => null);
        if (peerRes && peerRes.ok) {
          const buf = await peerRes.arrayBuffer();
          const out = new Response(buf, {
            status: 200,
            headers: {
              'Content-Type': obj.mime_type,
              'Cache-Control': isPrivateMedia ? 'private, no-store' : 'public, max-age=86400',
              'X-Content-Type-Options': 'nosniff',
            },
          });
          if (c.env.R2_PRIMARY) {
            const heal = c.env.R2_PRIMARY.put(obj.object_key, buf, { httpMetadata: { contentType: obj.mime_type } }).catch(() => {});
            try {
              c.executionCtx.waitUntil(heal);
            } catch {
              // ignore
            }
          }
          if (!isPrivateMedia && edgeCache) {
            try {
              c.executionCtx.waitUntil(edgeCache.put(cacheReq, out.clone()).catch(() => {}));
            } catch {
              // ignore
            }
          }
          return out;
        }
      }
    }

    const router = createStorageRouter(c.env);
    const signedUrl = await router.getSignedReadUrl(obj.bucket_id, obj.object_key, 120);
    return c.redirect(signedUrl, 302);
  });

  // Super Admin Multi-Account Cloudflare Resource Registry & Bucket Controls
  app.get('/admin/storage/registry', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'super_admin') {
      throw new AppError('Super Admin required.', 403, 'FORBIDDEN');
    }
    const [accounts, buckets, shards, objects] = await Promise.all([
      c.env.DB_CONTROL.prepare('SELECT * FROM cloudflare_accounts ORDER BY priority ASC').all(),
      c.env.DB_CONTROL.prepare(
        `SELECT b.*, a.account_name, a.cloudflare_account_id
         FROM storage_buckets b JOIN cloudflare_accounts a ON a.id = b.account_uuid
         ORDER BY b.priority ASC`
      ).all(),
      c.env.DB_CONTROL.prepare('SELECT * FROM database_shards ORDER BY priority ASC').all(),
      c.env.DB_CONTROL.prepare('SELECT id, bucket_id, object_key, category, mime_type, size_bytes, status, created_at FROM storage_objects ORDER BY created_at DESC LIMIT 50').all(),
    ]);
    return c.json(
      okEnvelope(
        {
          accounts: accounts.results ?? [],
          buckets: buckets.results ?? [],
          shards: shards.results ?? [],
          recentObjects: objects.results ?? [],
        },
        c.get('requestId')
      )
    );
  });

  app.post('/admin/storage/accounts', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'super_admin') {
      throw new AppError('Super Admin required.', 403, 'FORBIDDEN');
    }
    const body = accountRegisterSchema.parse(await c.req.json());
    const id = `acc_${crypto.randomUUID()}`;
    await c.env.DB_CONTROL.prepare(
      `INSERT INTO cloudflare_accounts (id, account_name, cloudflare_account_id, credential_ref, worker_url, priority)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(id, body.accountName, body.cloudflareAccountId, body.credentialRef, body.workerUrl || null, body.priority)
      .run();
    return c.json(okEnvelope({ id, ...body }, c.get('requestId')), 201);
  });

  app.post('/admin/storage/buckets', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'super_admin') {
      throw new AppError('Super Admin required.', 403, 'FORBIDDEN');
    }
    const body = bucketRegisterSchema.parse(await c.req.json());
    if (body.maxCapacityBytes > STRICT_R2_BUCKET_CAP_BYTES) {
      throw new AppError(
        `Strict $0 Free-Tier policy: Each R2 bucket cannot exceed 9.5 GB (${STRICT_R2_BUCKET_CAP_BYTES} bytes).`,
        400,
        'R2_BUCKET_FREE_CAP_EXCEEDED'
      );
    }

    // Strict rule: 1 shared R2 bucket (9.5 GB max) per Cloudflare account
    const existingForAccount = await c.env.DB_CONTROL.prepare(
      'SELECT id, bucket_name FROM storage_buckets WHERE account_uuid = ? LIMIT 1'
    )
      .bind(body.accountUuid)
      .first<{ id: string; bucket_name: string }>();
    if (existingForAccount) {
      throw new AppError(
        `Strict policy: Cloudflare account already owns R2 bucket "${existingForAccount.bucket_name}". Only 1 R2 bucket (max 9.5 GB) is allowed per Cloudflare account — register another Cloudflare account to connect another +9.5 GB bucket.`,
        409,
        'ACCOUNT_ONE_BUCKET_ONLY'
      );
    }

    const id = `bkt_${crypto.randomUUID()}`;
    await c.env.DB_CONTROL.prepare(
      `INSERT INTO storage_buckets
       (id, account_uuid, bucket_name, endpoint_url, credential_ref, max_capacity_bytes, priority, is_private)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        id,
        body.accountUuid,
        body.bucketName,
        body.endpointUrl,
        body.credentialRef,
        body.maxCapacityBytes,
        body.priority,
        body.isPrivate ? 1 : 0
      )
      .run();
    return c.json(okEnvelope({ id, ...body }, c.get('requestId')), 201);
  });

  app.patch('/admin/storage/buckets/:id', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'super_admin') {
      throw new AppError('Super Admin required.', 403, 'FORBIDDEN');
    }
    const bucketId = c.req.param('id');
    const body = (await c.req.json()) as {
      maxCapacityBytes?: number;
      priority?: number;
      isEnabled?: boolean;
      healthStatus?: 'healthy' | 'degraded' | 'offline';
    };
    if (typeof body.maxCapacityBytes === 'number' && body.maxCapacityBytes > STRICT_R2_BUCKET_CAP_BYTES) {
      throw new AppError(
        `Strict $0 Free-Tier policy: Each R2 bucket cannot exceed 9.5 GB (${STRICT_R2_BUCKET_CAP_BYTES} bytes).`,
        400,
        'R2_BUCKET_FREE_CAP_EXCEEDED'
      );
    }
    await c.env.DB_CONTROL.prepare(
      `UPDATE storage_buckets
       SET max_capacity_bytes = COALESCE(?, max_capacity_bytes),
           priority = COALESCE(?, priority),
           is_enabled = COALESCE(?, is_enabled),
           health_status = COALESCE(?, health_status)
       WHERE id = ?`
    )
      .bind(
        body.maxCapacityBytes ?? null,
        body.priority ?? null,
        typeof body.isEnabled === 'boolean' ? (body.isEnabled ? 1 : 0) : null,
        body.healthStatus ?? null,
        bucketId
      )
      .run();

    await c.env.DB_CONTROL.prepare(
      `INSERT INTO audit_logs (id, actor_id, actor_role, action, target_type, target_id, details_json)
       VALUES (?, ?, ?, 'BUCKET_UPDATED', 'storage_bucket', ?, ?)`
    )
      .bind(`aud_${crypto.randomUUID()}`, session.sub, session.role, bucketId, JSON.stringify(body))
      .run();

    return c.json(okEnvelope({ updated: true, bucketId }, c.get('requestId')));
  });

  app.post('/admin/storage/reservations/cleanup', async (c) => {
    const session = c.get('session');
    if (!session || session.role !== 'super_admin') {
      throw new AppError('Super Admin required.', 403, 'FORBIDDEN');
    }
    const router = createStorageRouter(c.env);
    const released = await router.cleanupExpiredReservations();
    return c.json(okEnvelope({ released }, c.get('requestId')));
  });

  return app;
}
