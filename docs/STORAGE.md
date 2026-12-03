# VKSHOP Multi-Account R2 Storage Router

`packages/storage` implements `R2StorageRouter` with WebCrypto AWS Signature Version 4 (`signS3Request`, `presignS3Url`).

## Routing & Integrity Lifecycle
1. Authenticate requester and enforce RBAC (`catalog:*` for store/product media).
2. Validate file size (`<= 500 MB`) and actual binary magic bytes (`validateMagicBytes`).
3. Compute SHA-256 checksum.
4. Load healthy, enabled `storage_buckets` ordered by `priority ASC` and available headroom.
5. Atomically increment `reserved_bytes` and insert `storage_reservations` (`RESERVED`).
6. Issue short-lived presigned PUT URL (or perform direct server-mediated upload with automatic bucket failover).
7. Verify uploaded size and SHA-256 checksum before marking `storage_objects.status = 'ACTIVE'` and releasing the reservation.

## Strict Multi-Account $0 R2 Policy
- **1 Bucket Per Cloudflare Account**: `POST /api/v1/admin/storage/buckets` enforces strictly `1` shared R2 bucket per registered Cloudflare account (`ACCOUNT_ONE_BUCKET_ONLY`).
- **9.5 GB Max Per Bucket / Account**: Bucket capacity is strictly capped at `9.5 GB` (`10,200,547,328` bytes = `9,728 MB`) in Zod validation and Storage/Guardrail enforcement so each account stays within Cloudflare's 10 GB/month free allowance.
- **N-Account Pooling**: Super Admin can attach `N` Cloudflare accounts anytime (`Accounts, D1 & R2 (9.5 GB)` tab) to scale pooled free storage linearly (`N × 9.5 GB`) across one unified website.

## Large Files & Video
- S3-compatible Multipart Uploads (`initiateMultipartUpload`, `presignMultipartPart`, `completeMultipartUpload`, `abortMultipartUpload`).
- Supports HLS manifest keys (`hls_manifest_key`) for externally transcoded video segments (R2 stores manifests/segments without claiming automatic transcoding).
