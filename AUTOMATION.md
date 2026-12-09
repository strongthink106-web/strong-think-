# Automation — Target Operations

Status: Planned workflows only. No external automation is active in Phase 1.

## Rules

- Mastermind Core owns workflow state and business rules.
- Use durable jobs, not in-memory timers, for work that must survive restarts.
- Each job has an ID, tenant scope where relevant, idempotency key, attempt count, next-run time, result state and sanitized error.
- Retry transient errors with bounded exponential backoff and jitter; do not retry permanent validation/authorization failures indefinitely.
- Separate user-visible order success from non-critical provider synchronization.
- Use an outbox pattern so a saved order cannot silently lose its downstream notification/sync event.
- Audit owner-initiated and permission-sensitive automation.

## Planned workflows

| Workflow | Trigger | Safeguards |
|---|---|---|
| Email verification | Registration/resend | Short-lived OTP, hash at rest, expiry and resend limits |
| Store provisioning | Verified setup | Unique slug/host, idempotent creation and publish checks |
| Order processing | COD checkout | Server-side price/stock checks, durable order and unique ID |
| Order notification | Persisted order event | Retry, deduplicate and protect customer data |
| Sheets synchronization | Persisted outbox event | Tenant-specific sheet, idempotency, retry and manual resync |
| Trial expiry | Scheduled due date | Time-zone-safe date math, grace policy and owner override audit |
| Renewal reminder | Before billing date | Deduped reminder and current subscription state check |
| Subscription expiry | Past due plus grace policy | Storefront, checkout and admin controls remain independent |
| Media processing | Successful upload | MIME/signature/size validation, optimization and quota tracking |
| Backups/monitoring | Schedule or alert | Retention, encryption, restore drills and failure alerts |

## Order and Sheets flow

checkout -> validate -> persist order plus outbox -> return confirmation -> worker sends notifications -> worker syncs Sheets -> mark job status

MongoDB remains authoritative. A Sheets or notification outage must not fail checkout after the order has been persisted.

## Operational visibility

Client status shows pending/synced/failed and last successful sync. Owner operations show queue depth, retry counts, last error category, oldest pending job and retry/pause controls. Never show secrets or raw OAuth tokens in logs or UI.
