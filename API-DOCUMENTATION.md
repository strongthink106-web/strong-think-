# API Documentation — Current API Foundation

Local base URL: http://localhost:3000

The API now includes database readiness, email OTP registration/session endpoints and the initial tenant registry. It is not yet the completed Mastermind Core API or production customer experience.

## GET /healthz

Returns HTTP 200 if the Node process can accept and answer an HTTP request.

Example response:

    {
      "status": "ok",
      "service": "strong-think-mastermind-api",
      "requestId": "generated-per-request"
    }

This endpoint does not prove database, queue, email or object-storage availability.

## GET /readyz

Returns HTTP 200 only when MongoDB ping and schema initialization are ready; otherwise returns HTTP 503.

Example response before database configuration:

    {
      "status": "not_ready",
      "service": "strong-think-mastermind-api",
      "checks": { "database": "not_configured" },
      "requestId": "generated-per-request"
    }

## Common response headers

- x-request-id: request correlation identifier.
- x-content-type-options: nosniff.
- x-frame-options: DENY.
- cache-control: no-store.
- Restrictive content-security-policy and permissions-policy headers.

## Error response

Unknown paths return HTTP 404 with a stable machine-readable error field and a request ID. Internal errors must not expose stack traces or secrets to clients.

## Email authentication

- POST /auth/register — starts signup for a new email address. Accepts email and optional language ("bn" or "en"). Existing accounts receive the same generic accepted response but no registration OTP is sent.
- POST /auth/verify — verifies a signup OTP, creates the account, consumes the OTP once and sets the `__Host-stm_session` Secure, HttpOnly, SameSite=Lax cookie.
- POST /auth/login — requests a login OTP for an existing active account. Unknown addresses receive the same generic accepted response but no email is sent.
- POST /auth/login/verify — verifies a login-purpose OTP for an existing active account and creates a new browser session. Signup-purpose codes cannot be used for login and vice versa.
- OTP lifetime is 10 minutes, resend cooldown is 60 seconds, and verification is limited to five attempts. Requests are limited to 5 per email/hour, 10 per email/day, 40 platform-wide/hour and 250 platform-wide/day using atomic MongoDB counters with hashed bucket keys and TTL cleanup.
- GET /auth/me — returns the authenticated account from the server-side session cookie.
- POST /auth/logout — revokes the current session and clears the cookie.
- Sessions expire after 30 days. They are browser-cookie sessions, not indefinite sessions.
- Configure exactly one email provider: Resend, or SMTP. For Gmail SMTP use SMTP_HOST=smtp.gmail.com, SMTP_PORT=465, SMTP_SECURE=true, SMTP_USER, SMTP_APP_PASSWORD, EMAIL_FROM (must match SMTP_USER), OTP_PEPPER and SESSION_SECRET. SESSION_SECRET and OTP_PEPPER must be different random secrets of at least 32 characters. Use a Google App Password, never a Gmail sign-in password. Keep all credentials in hosting secrets. SMTP success is accepted only when the provider confirms the recipient.

## Tenant registry and store ownership

- GET /tenants — lists only tenants for the authenticated account.
- POST /tenants — creates a tenant and its primary store. JSON fields: name, slug and category. Allowed categories: fashion, cosmetics, electronics, restaurant, grocery, jewellery, footwear, home, perfume, general.
- GET /tenants/{tenantId} — returns a tenant only when the authenticated account has an active membership.
- Tenant creation writes tenant, owner membership, primary store, default store settings and a tenant-created audit event in one MongoDB transaction.
- Customer subdomains are derived server-side as {slug}.{PLATFORM_BASE_DOMAIN}. Configure one platform-owned shared base hostname; customers do not provide or purchase a domain for each store.
- The owner user ID is derived from the authenticated server-side session. Any ownerUserId or tenantId in a request body is not accepted as proof of authority.
- The initial tenant role is owner. Only explicit owner permissions are granted; unknown roles and permissions are denied. Suspended tenants are readable for status display but cannot perform write actions.
- Tenant-scoped query filters must be created with a server-resolved tenant ID; client-supplied tenant scope cannot override the filter.

## Planned API areas (not implemented)

- /auth/* — registration, OTP, login and sessions.
- /stores/* — store provisioning, hostname and settings.
- /themes/* — theme catalog and versioned editor configurations.
- /products/*, /inventory/*, /cart/*, /checkout/*, /orders/* — commerce.
- /integrations/google/* — OAuth, spreadsheet copy and sync status.
- /subscriptions/* — plan state and entitlements.
- /admin/* — platform owner controls with explicit platform authorization.

Every tenant-facing endpoint will derive tenant scope from trusted server-side context and enforce membership/role checks. The remaining planned route list is not evidence those routes exist today. Real external Gmail delivery still requires deployment secrets and an independent recipient-inbox test before customer registration is enabled.

## Tenant authorization and scoped data access

Tenant authority is derived from the authenticated server-side session user plus an active membership and non-deleted tenant. The browser does not establish authority by supplying tenantId.

The access service issues a server-minted context for one explicit permission. Tenant-owned collections are accessed through `collectionForAccess(context, collectionName)`; the adapter scopes reads, counts, aggregations, inserts, updates and deletes to the authorized tenant, prepends a tenant match to aggregation pipelines, blocks cross-collection join/union and write-out stages, and maps each resource collection to its allowed permissions. Do not call raw tenant-owned collections from request handlers.

Read permissions and data-export permission cannot mutate. Suspended tenants retain only tenant-status read and customer data export during retention. Denied membership, role/permission and suspended-tenant access attempts create a `tenant.access.denied` audit record. Audit-write failure never changes the authorization denial; centralized durable audit is provided by Phase 8. Live alert delivery is not enabled in this phase. Platform Owner Super Admin permissions are separate and are not granted by tenant membership. Future resource APIs must use the scoped adapter; product, order, customer and media routes are not yet implemented.


## Owner Super Admin security foundation (Phase 7)

Owner security endpoints are disabled (HTTP 503) unless the server is configured with both `OWNER_EMAILS` and `OWNER_MFA_ENCRYPTION_KEY`. Owner eligibility is determined by the exact server-side email allowlist and an active verified user account; tenant roles and browser-supplied owner fields are ignored.

All POST requests under `/owner/` require an exact configured Origin. Owner setup and owner-session issuance also require the normal verified account session cookie.

### GET /owner/mfa/status

Returns MFA status for an allowlisted owner account. Requires the normal `__Host-stm_session` cookie.

### POST /owner/mfa/enroll

Creates a pending TOTP enrollment and returns the secret and `otpauth://` URI once. The secret is stored only as AES-256-GCM ciphertext. Enrollment expires after 10 minutes. Requires the normal account session and an allowlisted owner email.

### POST /owner/mfa/confirm

JSON body: `{"code":"123456"}`

Confirms the pending TOTP enrollment. The six-digit RFC 6238 code is accepted only once; replayed codes are rejected. Requires the normal account session and exact Origin.

### POST /owner/session

JSON body: `{"code":"123456"}`

Requires a normal verified account session plus a valid TOTP code. Issues a separate owner session cookie named `__Host-stm_owner_session`. It is Secure, HttpOnly, SameSite=Strict, Path=/, and has a fixed eight-hour server-enforced expiry. Owner tokens are stored only as HMAC hashes.

### GET /owner/me

Validates the independent owner session and returns the owner identity. Does not accept a customer session as a substitute.

### POST /owner/logout

Revokes the current owner session and clears the owner cookie. Requires exact Origin but does not depend on the customer session remaining active.

### Required hosting configuration

- `OWNER_EMAILS`: the single exact verified platform-owner account email address.
- `OWNER_MFA_ENCRYPTION_KEY`: canonical Base64 encoding of exactly 32 random bytes; independent from all other secrets.
- `SESSION_SECRET`: existing independent 32+ character session secret.

Generate and store these only in the hosting secret manager. Never paste the values into chat, source control, or logs. Do not configure the owner allowlist until the correct owner account has been verified.

These endpoints are a security foundation, not the Owner Panel business API. Tenant management, payment approval, subscription operations, emergency controls and the Owner UI remain later work.


## Audit, outbox and background job foundation (Phase 8)

There are no public HTTP endpoints for arbitrary job creation or audit retrieval in this phase. Server-side services create audit records, transactional outbox events and scheduled background jobs.

- Audit metadata and outbox/job payloads are bounded machine-safe scalar fields. Do not put customer PII, free-form text, URLs, credentials, OTPs, tokens or full customer records in these records.
- Outbox delivery is at-least-once. Registered handlers must be idempotent and use provider idempotency/reconciliation for external side effects.
- Background job handlers are registered in server code; job payloads cannot specify executable code or select an unregistered handler.
- Retry and terminal dead-letter transitions are audited. Successful background-job completion is also audited and emits an outbox event.
- Worker processes are not enabled in production by Phase 8. No live email, WhatsApp, SMS or alert delivery is claimed.
