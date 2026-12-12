# Phase 10 — Media Storage & Quota Management

## Scope and safety

This work starts Phase 10 on `production-foundation-audit`. It does not merge to `main`, deploy production, change MongoDB data, or enable destructive retention. Phase 9 acceptance remains separately blocked by the GitHub Actions runner-startup issue and the unavailable real R2 restore drill.

## Implemented in this increment

- Added a tenant-scoped media service with strict tenant ObjectId validation.
- Added server-generated tenant-prefixed object keys; client-supplied object keys are never accepted.
- Added MIME allowlisting and binary-signature checks for JPEG, PNG, WebP, MP4, and WebM.
- Added Standard and Premium media byte/image/video limits from the approved specification.
- Added atomic per-tenant quota reservations in MongoDB to prevent concurrent uploads exceeding quota.
- Added processor adapter contract: image processing must return a processed image and derived variants; video inspection must return a duration no greater than 120 seconds. Processing fails closed if the adapter is unavailable or returns invalid output.
- Added upload cleanup on partial object-storage failure, tenant-scoped media listing/deletion, usage reporting and usage counter updates.
- Added the `media_usage` MongoDB collection with a unique tenant index.
- Added `media_usage` to tenant-partitioned backup and tenant retention purge scope so quota records follow their tenant's data lifecycle.
- Added virtual unit tests for binary-signature validation, tenant-prefixed uploads, quota accounting, image-count enforcement, concurrent quota races, video-duration enforcement, unsafe processor output rejection, cross-tenant list/delete isolation, transactional deletion accounting, deletion retry after object-storage failure, and cleanup after partial multi-object upload failure.

## Virtual test coverage added (execution status is separate)

The test suite now includes 10 media-service tests using deterministic in-memory MongoDB/Object Storage doubles, plus a virtual R2 adapter test for streamed downloads and idempotent deletes. These are virtual tests only: they do not contact Atlas, R2, email, or production infrastructure. The test source has been added to the repository's normal Node test discovery and syntax-check script. Because GitHub Actions runner provisioning is currently failing before jobs are allocated, these tests have not yet been executed by CI and are not marked passed.

## Not yet implemented / blocked

- Image compression, resizing and thumbnail generation are not wired to a concrete processor.
- Video metadata inspection is still an injected processor contract; no concrete parser is wired.
- Authenticated HTTP upload/download endpoints and server-side subscription entitlement resolution are not connected. The media service is not exposed to customers yet.
- R2 media credentials/bucket are not configured, and live R2 roundtrip is prohibited until explicit owner authorization.
- Quota usage now exposes 50/80/90/100% threshold state, but email/dashboard notification delivery is not integrated.
- A tenant-scoped object retrieval method has been added to the service; API delivery remains pending.

## Current status

| Area | Status |
|---|---|
| Tenant-scoped media service, atomic quota reservations | Implemented |
| File signature validation and two-minute video gate | Implemented; concrete video inspector pending |
| Tenant-scoped object retrieval and deletion | Implemented at service layer; API delivery pending |
| Quota warning levels at 50/80/90/100% | Implemented as service status; notifications pending |
| Media usage schema and indexes | Implemented in code; live Atlas migration not run |
| Image compression/resizing/thumbnails | Not implemented |
| Authenticated HTTP upload/download APIs | Not implemented |
| Subscription-backed plan resolver | Blocked by Subscription Engine (Phase 13); must fail closed until connected |
| R2 live upload/download | Deferred — credentials/bucket not configured and live tests not authorized |
| Phase 10 acceptance | Not passed |

## Virtual verification

- The previous virtual-only CI run (48972321120) executed 146 tests: 138 passed, 2 failed, 6 skipped. The 10 media service tests all passed. The two failures were in Phase 9 virtual backup-restore fixtures; those fixtures and validation ordering have now been corrected.
- Two additional media tests now cover tenant-scoped object retrieval and quota warning levels. Their execution is pending the next CI run.
- The normal CI workflow no longer receives `MONGODB_TEST_URI`; Atlas acceptance is deferred until explicit owner authorization.

## Safety guarantees

- No production deployment or main-branch merge was performed.
- No production/customer database or object storage was intentionally modified during this virtual-only work.
- The earlier workflow run did attempt Atlas acceptance because a test secret was available to it. Its cleanup step reported zero disposable databases scanned/removed. The current routine workflow has that secret binding removed.
