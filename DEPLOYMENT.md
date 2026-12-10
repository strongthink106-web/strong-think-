# Deployment Guide

Status: API foundation through tenant/RBAC groundwork is implemented on the development branch. Production deployment and live customer traffic are not configured.

## Runtime

- Target Node.js 26 LTS; .nvmrc and .node-version are both set to 26.
- Use npm 10 or newer.
- Use npm ci with the committed lockfile when dependencies are introduced.

## Local development

1. Install Node.js 26 LTS and npm 10+.
2. Copy .env.example to .env.
3. Run npm run dev:api.
4. Visit http://localhost:3000/healthz.
5. Configure a development MongoDB URI and database name before expecting /readyz to return 200.\n6. For OTP, configure either Resend or Gmail SMTP and the required secrets.

## CI

GitHub Actions runs on pushes and pull requests targeting main. It installs with npm ci, performs syntax checks, runs automated tests and checks repository security/configuration invariants using Node.js 26.

## Production infrastructure (future; owner approval required)

The target design may use:
- A persistent Node.js host for API and worker.
- MongoDB Atlas for authoritative data.
- Cloudflare DNS/TLS for the main domain and wildcard subdomains.
- Cloudflare R2 or another reviewed object store for media.
- Gmail SMTP with a Google App Password for early testing, or a verified transactional email provider for production OTP and notifications.
- Google OAuth, Drive API and Sheets API for client-owned spreadsheet copies.

These are proposed components, not active services. Compare pricing, limits, data region, backups and free-tier restrictions before selecting providers. Do not enable a paid service or buy a domain without explicit owner approval.

## Production environment (future)

Current API configuration:
- MONGODB_URI and MONGODB_DB_NAME — authoritative database connection and explicit database name.
- SESSION_SECRET and OTP_PEPPER — independent random secrets, at least 32 characters.
- Exactly one email provider: RESEND_API_KEY + EMAIL_FROM, or SMTP_HOST, SMTP_PORT=465, SMTP_SECURE=true, SMTP_USER, SMTP_APP_PASSWORD and EMAIL_FROM. For Gmail, EMAIL_FROM must match SMTP_USER. Use a Google App Password created after enabling 2-Step Verification; never use or share the Gmail sign-in password.
- ALLOWED_ORIGINS — exact HTTPS origins.
- PLATFORM_BASE_DOMAIN — one platform-owned base hostname for tenant subdomains. It must be configured before tenant creation. A wildcard DNS record and matching wildcard TLS/host routing must be provisioned before public stores can resolve. Customers do not need to purchase a separate domain for each store.
- Keep all values in the host's secret/environment settings; never commit actual values.

The current tenant API records the canonical host but does not yet serve public storefront traffic on that hostname. Storefront host routing is a later phase.

## Launch gates

- Deploy from a reviewed commit.
- Confirm health/readiness against real dependencies.\n- Send OTP to an independent external inbox and complete registration/verify/logout in a real browser before enabling customer registration.
- Configure least-privilege DB access and backups.
- Configure main/wildcard DNS and valid TLS certificates.
- Verify tenant host routing and cross-tenant authorization.
- Run checkout, provider failure/retry and backup restore tests.
- Configure logs, metrics, alerts and incident contact.
