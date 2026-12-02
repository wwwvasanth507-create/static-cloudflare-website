# VKSHOP Backup & Disaster Recovery

## Backup Flow
- `POST /api/v1/admin/backups/export` exports shard tables into canonical JSON, computes SHA-256 checksum, writes the snapshot to R2 (`backups/<shard>/<id>.json`), and records metadata in `backup_records`.
- Production scheduled backups can also use Cloudflare D1 Time Travel (`wrangler d1 time-travel info/restore`) alongside R2 object replication.

## Restore Verification Policy
A backup is **never** considered verified until `verifyAndRestoreSnapshot()` validates the SHA-256 checksum and replays the snapshot into an isolated D1/SQLite target without constraint errors (covered automatically by `tests/integration/database-orders.test.ts`).

## R2 Outage Recovery
If an account's R2 bucket becomes degraded or unreachable, `R2StorageRouter` automatically marks that bucket `degraded`, records a `BUCKET_DEGRADED_ALERT` audit entry, releases the failed reservation, and routes subsequent uploads to the next healthy bucket. Existing objects are never reported as failed-over unless an explicit replica exists.
