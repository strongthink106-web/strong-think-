# Phase 9 — Backup, Data Retention & Deletion

Status: VIRTUAL CODE CHECKS PASSED; PHASE 9 DESIGN CONFORMANCE BLOCKED. The implementation currently uses a custom tenant-partitioned logical archive, while PHASE9-DESIGN.md explicitly requires MongoDB Atlas-managed backups and prohibits a home-grown dump pipeline. No architecture change is authorized by this audit. Live Atlas/R2 backup, restore, provider deletion and operational recovery also remain NOT RUN / NOT VERIFIED under the owner's Virtual-only instruction.

## Owner-approved verification mode

- Do not request or create MongoDB Atlas, Cloudflare R2, email-provider or other external credentials for this phase's current automated pass.
- Routine CI must run syntax, unit, in-memory/mock-provider adapter, policy, dependency-audit and container checks without requiring GitHub Secrets.
- The Atlas acceptance test is explicitly skipped with a visible reason when `MONGODB_TEST_URI` is absent. The real Atlas restore drill runs only when that secret is intentionally configured later.
- A skipped external test is NOT a pass. Live Atlas/R2 backup and restore, provider deletion, and production restore remain deferred operational checks.
- Phase 9 must still fail its code-level acceptance if repository review finds a data-isolation, deletion-safety, legal-hold, restore-reconciliation or destructive-operation defect. Skipping external credentials does not waive those code-level requirements.

## Scope lock

This phase covers only the approved Phase 9 requirements:
- MongoDB backup strategy and backup manifest lifecycle.
- Backup verification and isolated restore verification.
- Tenant suspension/retention lifecycle.
- Legal holds and renewal cancellation.
- Resumable, idempotent, tenant-scoped permanent deletion.
- Backup expiry and restore reconciliation.
- Customer data retention/export boundaries and deletion audit evidence.

Phase 10 media upload, compression, quota enforcement and general media management are not being started here. Phase 9 defines and enforces the deletion adapter contract for media objects so a tenant cannot be marked deleted while media binaries remain.

## Approved time policy

- Subscription expiry is followed by the approved 7-day grace period.
- Store suspension occurs when the grace period ends.
- The following 30 days are the post-suspension retention period.
- Permanent deletion becomes eligible after that 30-day period.
- When deletion actually completes, the tenant tombstone records a backup-data expiry deadline of 30 days after the actual deletion timestamp.
- Backup archives containing the tenant's pre-deletion data must have a maximum retention of 30 days from their creation. This ensures a backup created shortly before the deletion deadline expires no later than 30 days after the source data is deleted.
- The former 44-day statement is inconsistent with 7 + 30 = 37 days after subscription expiry and is not implemented as a separate timer.

All persisted lifecycle timestamps are UTC instants. A delayed deletion job does not shorten the post-deletion backup expiry window: the deadline is based on actual deletion completion, not the originally scheduled retention deadline.


## Additional hardening and acceptance coverage — 2026-12-10

- Fixed the missing `ObjectId` import in `apps/api/src/backup/service.js`; backup manifest registration previously referenced an undefined identifier at runtime.
- Hardened `mongodump`/`mongorestore` authentication: MongoDB URIs are now written to a temporary YAML config with mode `0600`, rather than passed in process arguments where other local processes could potentially inspect credentials. The config is removed with the temporary workspace, including failure paths. CI unit checks assert the URI is absent from argv and the config permissions are restrictive.
- Added `RETENTION_PURGE_ENABLED`, defaulting to `false`. The destructive purge worker cannot start unless the owner explicitly sets it to `true`, all R2 credentials are configured, and the server's backup-readiness gate is verified. That backup gate is intentionally still false because write quiescence and backup scheduling are not yet wired; therefore purge remains disabled in the current release. Tombstone reconciliation remains a separate startup safety operation.
- Added `apps/api/test/phase9-atlas-acceptance.test.mjs`. It creates a fresh, random, disposable Atlas database and runs real MongoDB transactions against the retention and backup-manifest services. It covers grace and retention boundaries, duplicate lifecycle creation, legal-hold blocking/release, renewal cancellation, bounded batch purge, object deletion acknowledgement, tenant-A purge versus tenant-B preservation, minimal legal/accounting payment sanitization, restore-tombstone reconciliation, backup registration/checksum/restore evidence/expiry/provider deletion and idempotent repeated deletion.
- Added the Atlas acceptance test to the syntax-check gate. The real Atlas acceptance test is conditional on `MONGODB_TEST_URI`; without that secret it is explicitly reported as skipped with a reason. Routine CI runs the mocked/unit suite without external credentials. The skip is not counted as a Phase 9 acceptance pass.
- Post-review corrections now serialize all MongoDB transaction operations; no parallel collection counts run on one transaction session.
- External deletion side effects are no longer performed inside MongoDB transactions. Media deletion first commits a bounded, idempotent pending intent; R2 deletion runs after commit; a second transaction removes metadata and clears the intent. Failed calls retain the intent for safe retry. Legal-hold placement is rejected while that specific irreversible media deletion is pending.
- Tenant deletion now uses a committed `finalizing` state. The R2 tombstone is written only after the MongoDB finalization intent commits; a second transaction marks the tenant deleted only after tombstone confirmation and a sequential re-check of all purge collections. Retries preserve the original backup-expiry deadline.
- Restore reconciliation never clears a legal hold, restores held tenants to suspended state, and excludes only platform retention events/jobs from the remaining-data check so completion evidence does not create an endless purge loop.
- Legal holds and releases are also recorded as durable R2 markers outside MongoDB backups. Restore reconciliation re-applies active markers and applies release markers; a marker conflict with in-flight/finished irreversible backup or media deletion blocks readiness rather than silently losing the hold. Released markers are intentionally retained as minimal control-plane ordering evidence; safe garbage collection requires versioned marker keys/conditional deletion and is not enabled.
- Backup expiry now uses a transactional `deletion_in_progress` claim with a five-minute lease and a stable provider idempotency key. Legal-hold placement updates the same backup manifest documents inside its transaction; this serializes hold placement against deletion claims. Once a provider deletion claim has started, a new hold request for a tenant covered by that backup is explicitly rejected until provider deletion is confirmed or the claim is safely retried. An ambiguous provider failure leaves the manifest in `deletion_in_progress` until lease-based retry confirms deletion; it is not reopened for hold placement.
- Backup expiry additionally checks the external R2 legal-hold marker ledger before marking expiry eligible, before claiming deletion, and again after the deletion lease is committed. Retention purge batches check the same marker ledger before destructive work, and scheduled sweeps reconcile markers before scheduling jobs.
- Backup manifests now require non-empty tenant coverage, matching collection counts, index names and per-collection canonical Extended JSON SHA-256 content digests. Restore verification compares document content digests as well as counts and index names.
- Tombstones are eligible for cleanup only after their 30-day post-deletion deadline, the tenant and retention case are both confirmed deleted, all backup manifests covering that tenant are confirmed deleted, and no legal hold remains. Cleanup is idempotent and runs during runtime reconciliation and scheduled retention sweeps.
- Completed/terminal retention worker records are sanitized so they no longer carry tenant IDs or lifecycle payloads; tenant-scoped retention outbox events and terminal job rows are removed only after the backup-retention deadline and confirmed backup deletion. Tombstones remain while any tenant retention job is still queued/running.
- Released legal-hold markers are retained as minimal control-plane ordering evidence. Automatic deletion of these markers is deliberately disabled because deleting an old release marker can expose an older active marker or race a new hold; a versioned/conditional marker-GC protocol is still needed before claiming complete metadata minimization.
- These are code changes and test additions only. They do not constitute a real R2 round-trip, production write-quiescence proof, tenant-partitioned archive proof, or completed CI run.

- The current Atlas cluster is FREE and the existing shared test database was not used or modified by this work. The acceptance test uses a newly generated database name and drops only that exact database in its `finally` cleanup.
- The real R2 provider, bucket credentials, multi-instance write-quiescence, production backup scheduling and tenant-partitioned backup archives remain unconfigured. A mocked provider test is not evidence of a real R2 round-trip or production-consistent backup.
- Phase 10 implementation is tracked separately; Phase 9 virtual acceptance does not authorize production deployment or live testing.

## Implemented code

### Retention service

Path: apps/api/src/retention/service.js

- Requires transactional MongoDB.
- Rejects suspension before grace end.
- Requires a subscription record, verifies the subscription expiry timestamp, rejects still-active subscriptions, and requires graceEndsAt to equal expiry plus exactly seven days.
- Uses unique tenant/lifecycle keys and transaction-backed state transitions.
- Suspends only an active tenant.
- Supports idempotent suspension-case creation.
- Supports legal holds with reason codes and audit events.
- Allows renewal cancellation only before the retention deadline, only when no legal hold exists, and only when the caller supplies a tenant-owned active renewal subscription whose expiry is still in the future and whose payment-approved `renewedAt` timestamp is not earlier than suspension.
- Purges in bounded batches with a persisted collection cursor.
- Every delete filter is tenant-scoped.
- Purges products, categories, inventory, stock movements, orders, customers, subscriptions, integrations, sync jobs, theme configuration, store settings, stores, memberships, media metadata, operational outbox events, non-retention background jobs and non-retention audit logs.
- Retains only payment records explicitly flagged for legal/accounting retention; retained records are replaced with a minimal allowlisted record and sensitive payer/customer fields are removed. Unflagged payment records are deleted.
- Preserves a minimal tenant tombstone and retention/legal-hold audit evidence.
- Does not mark a tenant deleted until all required tenant-scoped purge collections are verified empty (except the documented minimal legal/accounting records and retention-job/audit evidence).
- Sets the backup-data expiry deadline to 30 days after actual purge completion.
- Requires an idempotent media-object deletion adapter whenever media metadata exists. It commits a bounded deletion intent, performs the external object deletion outside the MongoDB transaction, and removes metadata only in a follow-up transaction after every original and derived object key is confirmed deleted. Failed deletion leaves a durable retry intent and blocks legal-hold placement for that in-flight batch. Without the adapter, purge fails closed and the tenant remains undeleted.

### Backup manifest service

Path: apps/api/src/backup/service.js

- Supports Atlas-managed backup references and logical archive references.
- Requires explicit tenant coverage on each backup manifest.
- Enforces a maximum 30-day backup retention window.
- Stores opaque provider reference, database, included tenant IDs, checksum and restore-verification evidence.
- Confirms backup creation only after a SHA-256 checksum is supplied.
- Requires an injected restore verifier to produce evidence bound to the exact source backup and isolated target database; a caller-supplied boolean is not accepted.
- Legal-hold checks are scoped only to tenants actually included in that backup. An unrelated tenant's legal hold does not block expiry.
- Serializes legal-hold placement and provider deletion claims through transactional updates to the same backup manifest documents and a durable `deletion_in_progress` lease state.
- Rejects new legal holds for tenants covered by a backup once its provider deletion claim is in progress; ambiguous provider failures retain the claim until an idempotent retry confirms whether the object is deleted.
- Requires an injected provider deletion adapter and provider confirmation before a manifest can become deleted.
- Repeated provider deletion is idempotent when the provider confirms the object is already absent.
- Persists collection counts, index-name manifests and canonical Extended JSON SHA-256 digests for each collection; the restore verifier compares the actual restored document content as well as collection counts and index names.

### R2 and retention runtime

Paths: apps/api/src/storage/r2-object-storage.js, apps/api/src/retention/r2-deletion-adapters.js, apps/api/src/retention/runtime.js

- Adds an AWS Signature V4 S3-compatible Cloudflare R2 client using Node's built-in crypto/fetch APIs; no extra SDK dependency.
- Adds durable R2 deletion tombstones with validated object-key identity, paginated listing and safe expiry removal, plus a bounded, idempotent media-object deletion adapter.
- Adds a scheduled retention sweep and per-tenant bounded purge-job chaining.
- On production startup, the retention worker loads external tombstones and reconciles restored tenant data before marking the retention readiness check healthy.
- Production readiness also includes a separate backup check. It intentionally remains unavailable until the logical backup runtime and write-quiescence adapter are configured and verified.

### Logical backup provider

Path: apps/api/src/backup/logical-archive-provider.js

- Replaced the database-wide dump with an Extended JSON Lines + gzip logical archive format.
- Creates one archive object per non-deleted tenant. Tenant partitions include only the tenant row and the explicit tenant-owned collection allowlist, filtered by that tenant's ObjectId.
- Creates a separate platform-only archive for global users, themes, owner MFA records, and platform-scoped audit/outbox/job records with no tenantId.
- Includes backup manifests in the platform-only archive; excludes sessions, email OTPs, owner sessions, rate limits and runtime locks.
- Each archive carries its partition identity, batch ID, collection inventory, collection validators/options, index definitions, document counts and canonical Extended JSON SHA-256 digests. The compressed object also has a SHA-256 checksum.
- The provider fails closed if any database collection is unclassified or any required schema collection is missing; a new collection cannot silently be omitted from backups.
- The provider verifies each object checksum and restores each partition into a unique isolated database, recreates indexes, compares counts/indexes/content digests, checks tenant scope, and drops the temporary database after verification. The restore verifier accepts an injectable MongoDB client factory so the complete archive-to-isolated-restore path can also be exercised with an in-memory virtual database without R2 or Atlas credentials.
- The scheduler registers and verifies every partition separately. A backup batch is considered ready only when every current non-deleted tenant has exactly one verified tenant partition and exactly one verified platform partition. Incomplete batches remain unavailable.
- Per-tenant manifests mean a legal hold on tenant A does not block expiry of tenant B's archive or the platform archive. Backup expiry remains subject to that tenant's 30-day retention deadline and legal-hold fence.
- The write gate is acquired for each partition and released before object upload. HTTP mutations, background job handlers and the outbox worker adapter support the shared MongoDB write gate.
- This implements the partitioning and integrity-verification code path. It does not itself provision an R2 bucket or credentials; production readiness remains unavailable until the configured R2 object store is reachable and a real isolated restore drill passes.

## Current infrastructure facts and blockers

The connected MongoDB Atlas project currently contains Cluster0, which is a FREE cluster in AWS AP_SOUTH_1, running MongoDB 8.0.40. The cluster also contains databases unrelated to Mastermind; the test process must not dump or alter those databases.

MongoDB's current Atlas backup documentation states:
- Free-cluster backups are an optional billed private preview and are not generally available to every M0 project.
- Flex provides fixed daily snapshots with short retention.
- Atlas Cloud Backup is the normal managed backup feature for Dedicated M10+ clusters.
- Continuous Cloud Backup/PIT recovery is an additional feature with additional cost on Atlas Core.

Therefore, no Atlas-managed production backup policy or production restore drill is claimed for the current FREE cluster. Do not upgrade the cluster, enable a paid/private-preview backup product, create a new paid cluster, or purchase external storage without the owner's explicit approval.

A database-scoped mongodump without --oplog is not a point-in-time consistent backup if writes continue during the dump. --oplog requires a full replica-set dump and cannot be combined with --db; dumping the current shared cluster would also include unrelated databases. Do not present a plain database dump as a production-consistent backup.

The R2 adapter and tenant-partitioned logical archive provider are implemented in code. The connected Atlas cluster has no R2 credentials or bucket configured for the API runtime. The provider uses the database-backed write gate; HTTP mutations and background job handlers acquire write leases, and backup partitions pause new writes and wait for active leases to drain. The gate is process-independent because its pause and write leases are stored in MongoDB. Outbox-worker paths must remain gated if they are enabled in a future deployment.

The former shared archive problem is addressed in the provider design: each tenant gets its own object and manifest, while platform-owned records are stored in a separate platform object. Legal-hold and retention checks operate on the manifest's exact tenant scope. The production backup readiness check correctly remains unavailable until R2 is configured, the application is deployed with that configuration, and an actual backup/restore round trip succeeds.

Latest Virtual-only Foundation CI run for commit `cf03cf47b2b16f08c61f95ca937db9e78d71cba2` (run `48977398732`) completed successfully. All workflow steps passed: dependency audit, syntax checks, automated tests, foundation policy checks, API container build/tool inspection and storefront verification. Test result: 172 total, 166 passed, 0 failed, 6 skipped. The six skipped checks require live MongoDB Atlas and are NOT counted as passed. The virtual isolated-restore test executed and passed. This proves only the custom logical-archive code path under virtual conditions; it does not satisfy the separate Atlas-managed-backup design requirement or prove a real R2/Atlas round trip.

Atlas offers an optional M0 backup subscription in private preview: one daily snapshot retaining the last four snapshots, billed at $0.10/day up to $3/month per Free cluster, with a payment method required. Availability is gradual and the option may not appear. It has no custom backup schedule. This is a possible temporary fallback, not an approved or enabled service.

R2 Standard currently includes 10 GB-month storage, 1 million Class A requests, 10 million Class B requests and free egress each month. Usage above those allowances is billed. R2 encrypts stored objects at rest automatically and uses TLS in transit. The R2 path is the preferred low-cost option if the archive stays within the free allowance, but it still requires owner-created bucket credentials, a write-quiescence gate and an approved backup schedule. No paid service has been enabled.

General media upload, compression and quota management remain Phase 10 and are not being implemented here.

RPO and RTO have not been approved. They must be recorded before production backup policy selection; no targets are invented in code.

## Test requirements

The Phase 9 integration suite must exercise:
- Real Atlas transactions and unique indexes in an isolated, uniquely named test database.
- Grace-period boundary and exact 30-day retention boundary.
- Duplicate lifecycle event and concurrent purge attempts.
- Legal hold before and during deletion.
- Renewal cancellation and rejection after the deadline.
- Bounded batch size and cursor recovery after partial progress.
- Full deletion of tenant business records and media metadata.
- Media deletion adapter idempotency and fail-closed behavior.
- Cross-tenant non-deletion.
- Minimal legal/accounting record retention and PII removal.
- Actual backup archive creation, checksum, restore to an isolated database, index/data integrity verification and cleanup.
- Tenant-scoped backup legal holds, 30-day expiry enforcement, provider deletion confirmation and retry behavior.
- Restore reconciliation so a deleted tenant from an older restore cannot become publicly active.

Tests that only mock a provider are code-level tests, not proof of a production backup or media deletion integration.

## Acceptance status

| Requirement | Status | Evidence / blocker |
|---|---|---|
| Retention timer and state transitions | Code implemented; latest virtual CI passed; live Atlas check deferred | Exact subscription-expiry + 7-day grace gate; actual deletion deadline and retry-stable backup expiry |
| Legal hold and renewal safety | Code implemented; latest virtual CI passed; live R2/Atlas checks deferred | Durable R2 active/released markers survive database restore; transactional hold fence and in-flight media/backup deletion conflicts fail closed; renewal requires payment-approved renewedAt |
| Resumable bounded tenant purge | Code hardening implemented; latest virtual CI passed; live Atlas check deferred | Sequential transaction operations, persisted cursor, idempotent completion and two-phase media deletion intent |
| Business record deletion | Code implemented; latest Virtual-only CI passed; live Atlas check deferred | Tenant-scoped collection allowlist; outbox/background retention evidence excluded from remaining-data checks |
| Minimal accounting retention | Code implemented; latest Virtual-only CI passed; live Atlas check deferred | Explicit legal-retention flag, unsanitized-record detection and minimal allowlisted replacement |
| Media binary deletion contract | Code hardening implemented; real R2 verification pending | Durable deletion intent and retry-safe external deletion; production bucket credentials and object test unavailable |
| Backup manifest and 30-day expiry | Partition-aware code implemented; latest virtual CI passed; live R2/Atlas checks deferred | One manifest/object per tenant plus a platform-only manifest; tenant-scoped expiry, deletion lease and legal-hold fence |
| Restore verifier | Partition-aware code implemented; automated CI pending | Isolated partition restore, index recreation, exact collection counts and per-collection SHA-256 content digests; virtual MongoDB restore test added, but execution is pending runner availability; production R2 restore remains pending |
| Provider backup deletion | Code hardening implemented; real provider verification pending | Transactional deletion claim, lease-based retry, external legal-hold marker checks before and after claim, and provider-confirmed completion |
| Tombstone expiry cleanup | Code implemented; latest virtual CI passed; live R2/Atlas checks deferred | Removes only after post-deletion deadline, tenant/case deletion and all covered backups confirmed deleted |
| Atlas-managed backup policy | Blocked | Current cluster is FREE; no backup policy is enabled/available |
| Production backup/restore drill | NOT VERIFIED | Requires an R2 bucket/credentials in the API runtime and a live provider round-trip; no R2 secrets are currently configured |
| Legal-hold backup isolation | Code implemented; automated CI pending | Separate per-tenant objects and manifests isolate legal holds; live R2 expiry verification remains pending |
| RPO/RTO | Blocked on owner decision | No approved targets |
| Backup restore reconciliation | Code hardening implemented; external provider verification pending | Tombstones reconcile restored tenant rows; real R2 marker/restore verification remains pending |
| Phase 9 Virtual Code Test Gate | PASSED | Latest Virtual-only CI: 172 tests, 166 passed, 0 failed, 6 intentionally skipped; virtual isolated restore passed. |

## Safety rules

- Do not run destructive tests against fashion_house_mastermind, sti_ai, sample_mflix, or the existing shared strong_think_mastermind_test database.
- New destructive Atlas tests must use a fresh, unique test database name and drop only that exact database in finally.
- Do not alter live cluster tier, backup settings, IP access list, users or credentials without owner approval.
- Do not merge PR #1, change main, or deploy production as part of this phase.
- Phase 10 remains PENDING until the owner accepts the Phase 9 evidence and explicitly authorizes the next phase.


## Adversarial audit — 2026-12-12

- Fixed the legal-hold race at the finalizing state: legal holds can now be placed/released while a deletion case is finalizing, and final purge remains blocked while the hold is active. Added a virtual regression test.
- Full Foundation CI run `48977398732` passed on commit `cf03cf47b2b16f08c61f95ca937db9e78d71cba2`: 172 tests, 166 passed, 0 failed, 6 skipped; dependency audit reported 0 vulnerabilities.
- **Architecture decision still required:** `PHASE9-DESIGN.md` requires Atlas-managed backup/snapshot capabilities and expressly says not to run a home-grown MongoDB dump pipeline inside the API. The current runtime uses `logical-archive-provider.js` and R2. The virtual tests prove that implementation's code path, not compliance with the approved design. Do not call Phase 9 fully accepted until the owner resolves this conflict and the selected backup architecture is verified.
- Real Atlas, R2, production write-quiescence and restore drills remain not run by instruction.


## Owner decision update — dual backup layers A + B (2026-12-12)

The owner explicitly approved both independent database-backup layers:
- **A: MongoDB Atlas managed backups** for cluster snapshots/PITR, configured and restored through the Atlas control plane.
- **B: a separate Cloudflare R2 bucket dedicated to MongoDB recovery archives**, independent from the media bucket, with separate bucket-scoped credentials and automatic 30-day expiry. Legal holds override expiry.

The environment contract separates media storage (R2_*) from database-backup storage (BACKUP_R2_*). Configuration rejects using the same bucket for both roles, and destructive retention requires both storage roles. Media uploads continue to use only the media bucket. Backup archive objects must never be stored beside product images/videos.

**Implementation boundary:** this architecture decision and configuration do not prove that the current backup runtime has been moved out of the API process, nor do they enable Atlas-managed backups on the current FREE cluster. The existing R2 logical-archive provider still needs an independent worker deployment and encrypted-at-rest application-level archive design review before production acceptance. Atlas tier/policy availability, real R2 round-trip, and restore drills remain blocked by the Virtual-only test instruction. Phase 9 is therefore not production-accepted.

Virtual CI acceptance must prove bucket separation, fail-closed configuration, backup expiry/legal-hold logic, and preserve all Phase 10 media tests. Live Atlas/R2 and real restore tests remain skipped by instruction.
