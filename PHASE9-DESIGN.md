# Phase 9 — Backup, Data Retention & Deletion System

Status: IN PROGRESS — retention and backup-manifest services implemented; automated Atlas-managed backup scheduling and production restore verification remain gated on Atlas service-account credentials and an isolated restore target.

## Safety invariants
1. MongoDB remains the primary source of truth. Backups are recovery copies, never an alternate write authority.
2. No tenant is suspended or deleted merely because a browser, worker payload, or client-supplied timestamp says it is expired. Eligibility must be derived from trusted server-side subscription state in a later integration phase.
3. The approved lifecycle is: subscription expiry → 7-day grace → suspension → 30-day tenant retention → eligible deletion. Backup copies associated with the tenant remain protected for a further 30 days, then become eligible for expiry.
4. Active tenants are never deleted. A legal hold blocks deletion and backup expiry. Financial/legal records designated for retention are excluded from tenant-content purge.
5. Deletion is staged, idempotent, auditable and resumable. A partial failure must never be reported as completed.
6. Never automatically delete customer media binaries until the object-storage inventory and deletion adapter are implemented and verified in Phase 10.
7. Never claim a backup is restorable merely because a manifest exists. A restore is verified only after an isolated restore drill and data-integrity checks.
8. Backups and manifests must not contain secrets in logs or audit metadata. Backup references are opaque identifiers, not credentials or signed URLs.

## Backup architecture — owner-approved dual independent recovery layers (A + B)
- **A — MongoDB Atlas managed backups:** Atlas-managed snapshots/PITR are the first recovery layer for cluster-level failure, accidental changes and point-in-time recovery. They are configured and retained in the Atlas control plane, not by application code. Production must not launch until the chosen Atlas tier supports the required backup policy, the policy is enabled, and an isolated restore drill passes.
- **B — separate Cloudflare R2 database-backup bucket:** maintain an independent application-data recovery copy in a dedicated private R2 bucket. This bucket is distinct from the Phase 10 media bucket, uses separate bucket-scoped credentials, and contains only database backup objects, manifests and recovery metadata — never product photos/videos. Keep each completed backup for 30 days, then expire it automatically unless a legal hold applies. It must remain independently discoverable and restorable if the Atlas cluster or its instance becomes unavailable.
- The two layers must not share a single storage failure domain: Atlas-managed snapshots remain under Atlas control; the R2 copy is stored in a separate Cloudflare bucket with separate credentials and retention policy. R2 must not be the only backup, and Atlas must not be the only backup.
- The R2 copy must not reuse R2_BUCKET; it uses BACKUP_R2_BUCKET and BACKUP_R2_* secrets. Media continues to use R2_BUCKET and R2_*.
- The R2 backup worker must ultimately run independently of the public API request lifecycle. It must use a database write-quiescence/snapshot-consistency mechanism, explicit collection scope, compression, encryption before upload, SHA-256 integrity metadata, isolated restore verification, and retry-safe 30-day expiry. Never expose backup objects publicly.
- Atlas backup policy scheduling/retention and R2 backup scheduling/retention are separate controls. Neither may silently disable the other. Production readiness requires fresh success from both layers; destructive tenant purge remains disabled if either layer is unavailable.
- The CI restore drill may use mongodump/mongorestore only against synthetic, uniquely named disposable databases. This is test evidence, not the production Atlas backup provider.
- Store only a minimal application-side backup manifest: opaque provider reference, database identity, creation time, retention deadline, checksum/verification metadata where the provider supports it, and lifecycle state.
- A manifest state of registered or provider-confirmed is not equivalent to restore-verified.
- Restore drills must target an isolated non-production database. Never restore over the protected production database during routine tests.
- Production backup frequency, point-in-time recovery window, region, encryption/key ownership, cost, Atlas service-account roles and isolated restore target remain explicit owner/operations decisions before production launch. The API must remain not-ready for destructive purge until both backup layers and isolated restore are verified.
- The CI restore drill may use mongodump/mongorestore only against synthetic, uniquely named disposable databases. This is test evidence, not the production backup provider.
- Store only a minimal application-side backup manifest: opaque provider reference, database identity, creation time, retention deadline, checksum/verification metadata where the provider supports it, and lifecycle state.
- A manifest state of registered or provider-confirmed is not equivalent to restore-verified.
- Restore drills must target an isolated non-production database. Never restore over the protected production database during routine tests.
- Production backup frequency, point-in-time recovery window, region, encryption/key ownership, cost, Atlas service-account roles and isolated restore target remain explicit owner/operations decisions before production launch. The API must remain not-ready for destructive purge until Atlas snapshots and an isolated restore are verified.

## Tenant retention lifecycle
- The authoritative subscription engine (Phase 13) must calculate the 7-day grace period and provide trusted expiry/eligibility facts.
- At the end of grace, a server-authorized lifecycle operation may suspend the tenant and set suspendedAt, retentionEndsAt = suspendedAt + 30 days, and backupRetentionEndsAt = retentionEndsAt + 30 days.
- During tenant retention, customer data is preserved and export/renewal recovery remains possible.
- Renewal before deletion eligibility must cancel the pending deletion and reactivate only through the subscription authority.
- At the end of tenant retention, deletion may begin only if the tenant is still suspended, the lifecycle case is current, and no legal hold exists.
- Purge tenant-owned application data in bounded, resumable batches. Keep the tenant tombstone and audit evidence. Exclude legally required financial records and legal-hold material.
- Backup copies remain protected until the additional 30-day backup-retention deadline. Backup expiry must be separately authorized and auditable; deleting application rows does not prove backup copies have expired.

## Additional concurrency and recovery safeguards

- External Legal Hold markers are authoritative safety barriers for backup expiry and tenant deletion. R2 writes must use atomic conditional headers (`If-None-Match: *` for first creation and `If-Match: <current ETag>` for transitions); unconditional overwrites are prohibited.
- Before changing a persisted Legal Hold marker, validate its JSON shape, tenant identity, lifecycle identity, timestamps and active/released state. A stale release must never overwrite a newer placement; a stale placement must never overwrite a newer release.
- Reconciliation must repair a stale active R2 marker when MongoDB records a later release timestamp. It must never silently remove an active hold when the MongoDB state is ambiguous.
- A duplicate purge delivery must verify both the retention case and tenant state. If a supposedly deleted tenant has been restored to active/suspended state or tenant-owned records have reappeared, stop and require restore reconciliation rather than returning a successful duplicate.
- Audit/outbox metadata must omit opaque lifecycle identifiers; correlate events using tenant-scoped case records and deduplication keys without placing long numeric-looking identifiers into generic metadata fields.

## Additional automated acceptance cases

- R2 conditional create/update conflicts and signed conditional headers.
- Concurrent Legal Hold placement versus release, stale marker replay, invalid persisted marker rejection and restore reconciliation of a released marker.
- Duplicate purge after tenant restoration must fail closed until reconciliation completes.
- Scheduler helper exposure must not register a non-job helper as a background worker handler.
- Runtime tombstone cleanup must safely handle an empty backup-manifest collection in tests.
- CI must use a unique disposable Atlas database for each integration run and must not silently skip the Atlas suite.

## Deletion safeguards
- Use explicit collection allowlists; never enumerate and delete every MongoDB collection dynamically.
- Keep audit_logs as evidence. Retain legally required payment/financial records according to the approved retention schedule.
- Do not delete shared platform records, themes, users, or other tenants' records.
- Every query must include the server-resolved tenant ObjectId.
- Use bounded batches, idempotency keys and durable state so workers can resume after crashes.
- Legal holds must be checked immediately before each destructive batch, not only when a deletion case is first created.
- Record only machine-safe metadata in audit events; no email, phone, address, order contents, credentials or raw customer records.
- Destructive deletion must have a dry-run/report mode and an explicit operational enablement gate. No production purge is enabled by this phase.

## Implementation sequence
1. Add retention-case and backup-manifest schema, validators and indexes with explicit migrations/drift checks.
2. Add server-only services for lifecycle registration, backup manifest tracking, legal holds, deletion eligibility and bounded purge orchestration.
3. Connect lifecycle transitions to the existing audit, outbox and background-job foundation; no arbitrary public deletion endpoint.
4. Add unit and real Atlas tests for tenant isolation, active-tenant protection, grace/retention deadlines, renewal cancellation, legal holds, financial-record exclusion, batch limits, retry/resume and audit/outbox atomicity.
5. Configure Atlas managed backups in the Atlas control plane and verify an isolated restore.
6. Configure the separate BACKUP_R2 bucket and credentials; run the independent backup worker, restore from R2 to an isolated database, verify integrity, and enforce 30-day expiry with legal-hold protection.
7. Update CI and workboard with exact results. Production Atlas/R2 credentials, backup schedules, isolated restore targets, legal schedule approval and live retention operations remain manual gates.

## Explicit non-goals in Phase 9
- Media object deletion and R2 lifecycle automation (Phase 10).
- Subscription/payment policy calculation or manual payment approval (Phase 13).
- Customer export UI and Owner Panel controls (Phase 15).
- Production Atlas backup policy configuration or a production restore drill.
- Automatic deletion of legal/financial records.