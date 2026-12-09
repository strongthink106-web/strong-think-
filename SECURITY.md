# Security Baseline

Status: Phase 1 API bootstrap and Phase 2 static website have a limited security baseline. This is not a production security certification. A full threat model, implementation review and security test cycle are mandatory before any customer-facing commerce launch.

## Current scope and important limits

- The current API is a liveness-only bootstrap. It has no authentication, sessions, database access, tenant APIs, payment handling or customer order processing.
- The marketing site and ten storefront previews are static client-side demos. They do not call the API, persist customer data, submit orders or collect payments.
- Demo checkout fields are handled only by the browser form simulation and are not sent to a server. Do not enter real personal/customer data in the demo.
- There is no production domain, hosting environment, database, object storage, OAuth integration or payment gateway configured.
- Security controls listed as planned below must not be represented as already implemented.

## Secret handling

- Commit only .env.example with blank placeholders.
- Keep .env, access/refresh tokens, API keys, passwords, signing keys and database URIs out of Git.
- Store production secrets only in the hosting provider's secret manager.
- Rotate exposed credentials immediately; deleting a secret from the latest commit does not remove it from Git history.
- Never print secrets in logs, error responses or client-side bundles.
- Keep GitHub Actions permissions least-privileged; current CI requests contents: read only.

## Identity and sessions (planned; not implemented)

- Hash passwords with a modern password-hashing algorithm, unique salts and suitable work factors.
- Hash OTPs and session tokens at rest; enforce expiry, attempt limits, resend cooldown and single-use verification.
- Use Secure, HttpOnly, SameSite cookies over HTTPS; implement CSRF protection where required.
- Rate-limit authentication and public write endpoints; monitor abuse and provide safe account recovery.
- Add session revocation, device/session visibility and safe logout behavior.

## Tenant authorization (critical; not implemented)

- Resolve tenant from a verified hostname and server-side store registry.
- Verify user membership and role for every protected request.
- Never trust a tenant ID supplied in URL, body, query, header or local storage as authorization.
- Scope database queries, object paths, cache keys, job payloads and provider mappings to the authorized tenant.
- Platform owner actions require explicit platform permissions and immutable audit records.
- Add negative tests proving tenant A cannot read, change, delete, export or infer tenant B data.

## Input, output and files

- Validate request bodies and query parameters against explicit schemas.
- Recalculate prices, charges and inventory on the server.
- Use safe output encoding and a restrictive content security policy appropriate to each application surface.
- Validate uploads by size, allowed MIME type and file signature; generate object keys server-side.
- Never execute customer-provided HTML or JavaScript in the theme editor.
- Treat product names, descriptions, customer details, theme configuration and imported spreadsheet content as untrusted input.
- Do not interpolate untrusted values into innerHTML, CSS, URLs, script contexts or log formats.

## Static website and demo safeguards

- Keep the preview catalog as fixed sample data; query-string theme selection must resolve only to known theme keys.
- Do not connect the demo checkout to a live order, email, messaging or payment endpoint.
- If demo behavior changes, test that entered name, phone and address values are neither transmitted nor persisted.
- Review all external assets/providers and apply an appropriate Content Security Policy at the hosting edge when deployment is configured.
- Recheck accessibility and keyboard/focus behavior for dialogs, cart and checkout overlays in a real browser.

## Data protection and operations (future)

- Encrypt network traffic; restrict database network access and use least-privilege database users.
- Encrypt integration tokens at rest and request only necessary OAuth scopes.
- Maintain security audit logs without secrets or unnecessary personal data.
- Define backups, retention, deletion and export policies; test restores.
- Monitor dependencies and apply security updates through reviewed changes.
- Add abuse monitoring, alerting, incident response and credential rotation procedures.

## Phase 1 controls implemented

- .env is ignored by Git while .env.example is allowed.
- Configuration validates environment and port before binding.
- Bootstrap responses include anti-sniffing, framing, referrer and permissions headers.
- /readyz does not claim readiness before a real database check exists.
- GitHub Actions workflow uses read-only contents permission for its CI job.

These controls are appropriate only for the current minimal bootstrap and static demo. They do not make a future authenticated, multi-tenant commerce application production-secure.
