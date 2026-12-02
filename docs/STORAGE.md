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

## Large Files & Video
- S3-compatible Multipart Uploads (`initiateMultipartUpload`, `presignMultipartPart`, `completeMultipartUpload`, `abortMultipartUpload`).
- Supports HLS manifest keys (`hls_manifest_key`) for externally transcoded video segments (R2 stores manifests/segments without claiming automatic transcoding).
