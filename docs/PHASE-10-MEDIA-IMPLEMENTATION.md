# Phase 10 — Media Storage & Quota Management

## Scope and safety

Phase 10 virtual implementation and code-level CI acceptance are complete on `production-foundation-audit`. This phase does not merge to `main`, deploy production, or run live Atlas, R2, email, payment, or customer-data tests. The approved Virtual-only testing policy remains in force.

## Implemented

- Tenant-scoped media service with strict ObjectId validation and server-generated object keys under `tenants/{tenantId}/media/{assetId}/`.
- Cloudflare R2 S3-compatible private object adapter reused with a dedicated tenant media key namespace; no public object URLs are generated.
- MIME allowlist and binary-signature validation for JPEG, PNG, WebP, MP4 and WebM.
- File size caps: images 20 MiB, videos 256 MiB; HTTP upload cap is separately bounded to 256 MiB.
- Real image processing using pinned Sharp 0.35.6: orientation normalization, resize within 2048×2048, WebP conversion/compression, and a 480×480 WebP thumbnail.
- Video duration inspection for MP4 movie headers and WebM Segment Info; videos over 120 seconds are rejected.
- Standard/Premium byte and file-count quotas, atomic reservation under concurrent uploads, and transactionally committed metadata plus quota accounting.
- Image thumbnails are counted in byte storage quota; one source image still counts as one image.
- Tenant-scoped authenticated API routes: list, usage, binary upload, download and delete.
- Tenant access is derived from the verified server session and active tenant membership. Subscription plan is read from the server-side subscription record; browser-provided plan values are never accepted.
- Private downloads use no-store, nosniff and attachment disposition headers.
- Failed multi-object uploads clean up already-uploaded objects and release reservations; media deletion is retryable and does not double-release quota.
- Usage API reports 50/80/90/100% states. Threshold transitions enqueue deduplicated `media.quota.threshold` outbox events for downstream dashboard/email notification delivery.
- Media metadata and usage schema validation/index definitions are included in the database schema.
- Media usage records are included in the existing tenant backup/retention collection scope.

## API contract

All endpoints require the normal authenticated session cookie and a tenant membership with the relevant media permission. The tenant path is an untrusted selector only; server-side membership and tenant status checks establish access. The server derives the plan from the tenant subscription record.

- `GET /media/{tenantId}` — paginated media list.
- `GET /media/{tenantId}?view=usage` — byte/file usage, limits, percentage and threshold state.
- `POST /media/{tenantId}` — raw binary request body; set `Content-Type` to the actual media MIME type and `X-Media-File-Name` to the filename.
- `GET /media/{tenantId}/{assetId}` — private binary download.
- `DELETE /media/{tenantId}/{assetId}` — tenant-scoped deletion.

Cookie-authenticated upload/delete requests require an exact allowed Origin. Media uploads have their own bounded body-size limit and do not use JSON/base64 or accept client object keys.

## Virtual verification coverage

- Service tests cover signature rejection, upload metadata, byte and count quotas, concurrent quota races, MP4/WebM duration checks, unsafe processor output, tenant isolation, derived image accounting, deletion retries, partial upload cleanup, download isolation and threshold event transitions.
- Processor tests exercise Sharp output as WebP, thumbnail creation, corrupt image rejection, MP4 duration parsing and WebM duration parsing.
- Route tests cover authentication, membership denial, server-resolved plan, upload body limit, usage, private download headers, and exact-Origin deletion.
- R2 adapter tests use mocked fetch/object storage only. They do not contact Cloudflare.
- Routine CI no longer receives `MONGODB_TEST_URI`; all live Atlas acceptance tests remain deferred by the owner’s Virtual-only instruction.

## External/operational verification intentionally deferred

- No R2 credentials or media bucket have been configured/verified in this work. Live R2 upload/download roundtrip remains untested by design.
- No real Atlas schema migration or live database transaction has been run by design.
- Subscription Engine (Phase 13) has not yet been implemented. Media APIs fail closed unless an active/trial Standard or Premium subscription record with a future `expiresAt` exists.
- Outbox threshold events are persisted, but customer-facing dashboard notification UI and email delivery handler are part of the later notification/UI integration work; no email is sent by Phase 10.
- Browser E2E, real upload from a customer browser, production bandwidth/performance and production R2 security checks are deferred until the explicit launch-testing phase.

## Acceptance status

**Phase 10 virtual implementation and CI acceptance: PASS.** Latest full Foundation CI run `48977398732`, commit `cf03cf47b2b16f08c61f95ca937db9e78d71cba2`: 172 tests, 166 passed, 0 failed, 6 skipped. Dependency audit reported 0 vulnerabilities. Syntax checks, foundation policy checks, production API container build/inspection, and marketing/storefront verification all passed.

The six skipped tests are real-MongoDB integration checks, intentionally skipped because `MONGODB_TEST_URI` is not supplied to routine CI under the owner's Virtual-only rule.

This confirms the code and mocked/virtual test acceptance gate. It does **not** claim production/real-infrastructure acceptance: R2 credentials and bucket, real Atlas transaction/schema verification, subscription-engine integration (Phase 13), customer-facing notification delivery/UI, browser E2E and production performance/security checks remain deferred operational gates. This deliberate boundary preserves the no-live-testing rule.

## Safety

- No production deployment or main-branch merge.
- No production/customer database or object storage intentionally modified.
- No live R2, Atlas, email or payment tests performed in the current implementation.
- A previous earlier workflow did attempt Atlas acceptance because a test secret was available; the cleanup log reported zero disposable databases scanned/removed. The secret binding has since been removed from routine CI.


## Adversarial audit hardening — 2026-12-12

- MP4 validation now checks both movie-header and video-track media-header durations, requires media data and a video track, and rejects a long video track even when the movie header advertises a shorter duration.
- WebM validation now requires a video track and video blocks, checks observed cluster timestamps and BlockDuration, and rejects ambiguous unknown-size clusters.
- Quota threshold state is no longer marked delivered before the outbox enqueue succeeds. A failed enqueue remains retryable, and notification failure cannot turn an already committed media upload into a client-visible upload failure.
- Regression tests cover the forged MP4/WebM duration cases and quota-event retry.
- These are virtual parser/service tests. They do not replace a full media decoder/ffprobe validation or real R2 acceptance. Browser media-management UI and customer notification delivery remain later integration work.
