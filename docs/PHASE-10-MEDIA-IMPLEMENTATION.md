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

- Image processing implementation (compression, resizing, thumbnails) is not yet wired to a concrete processor.
- Video metadata inspection/transcoding/thumbnail generation is not yet wired to a concrete processor.
- HTTP upload/download endpoints and authenticated media delivery are not yet connected to the service.
- R2 credentials and a real bucket are not configured; no live R2 upload/download roundtrip has been performed.
- Upload/download size limits, storage thresholds and email/dashboard notices still need end-to-end integration.
- Automated tests cannot currently be verified through GitHub Actions because runner provisioning fails before jobs start. Latest observed run at the time of this update: CI execution remains unavailable because runner provisioning fails before jobs are allocated; check the branch's latest workflow run for current state. A test that has not executed is not marked passed.

## Current status

| Area | Status |
|---|---|
| Tenant-scoped media service foundation | Implemented |
| Plan quota model and atomic reservations | Implemented; virtual test source added, execution pending |
| MIME/signature and video-duration gates | Implemented; processor adapter required |
| MongoDB media usage schema/index | Implemented in code; live Atlas migration not run |
| Backup/retention classification for quota records | Implemented in code; restore/purge acceptance pending |
| Actual image/video processing | Not implemented |
| Authenticated HTTP media APIs | Not implemented |
| Real R2 roundtrip | Deferred — credentials/bucket not configured; virtual adapter test source added |
| Phase 10 acceptance | Not passed |

## Safety guarantees

- No customer data or existing database was modified during this increment.
- No production deployment or main-branch merge was performed.
- No media upload is enabled until a real processor and authenticated API integration are wired.
