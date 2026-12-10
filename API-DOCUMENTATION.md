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

Read permissions and data-export permission cannot mutate. Suspended tenants retain only tenant-status read and customer data export during retention. Denied membership, role/permission and suspended-tenant access attempts create a `tenant.access.denied` audit record. Audit-write failure never changes the authorization denial; centralized durable audit and alerting are Phase 8. Platform Owner Super Admin permissions are separate and are not granted by tenant membership. Future resource APIs must use the scoped adapter; product, order, customer and media routes are not yet implemented.
