import test from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

const silentLogger = { info() {}, warn() {}, error() {} };

async function withServer(run, options = {}) {
  const server = createApp({
    config: options.config ?? loadConfig({
      APP_ENV: "test",
      HOST: "127.0.0.1",
      PORT: "3000",
      ALLOWED_ORIGINS: "https://store.example.test"
    }),
    log: silentLogger,
    ...options
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

test("GET /healthz returns liveness and security headers", async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/healthz`);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.status, "ok");
    assert.equal(body.service, "strong-think-mastermind-api");
    assert.ok(body.requestId);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("x-frame-options"), "DENY");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("cross-origin-resource-policy"), "same-origin");
  });
});

test("readiness remains unavailable until a real dependency check is injected", async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/readyz`);
    const body = await response.json();
    assert.equal(response.status, 503);
    assert.equal(body.status, "not_ready");
    assert.equal(body.checks.database, "not_configured");
  });
});

test("readiness returns ready only when every dependency check is ok", async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/readyz`);
    assert.equal(response.status, 200);
  }, { readiness: async () => ({ database: "ok" }) });
});

test("unapproved origins are rejected and never reflected", async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/healthz`, {
      headers: { origin: "https://attacker.invalid" }
    });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("access-control-allow-origin"), null);
  });
});

test("approved origins receive explicit CORS response", async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/healthz`, {
      headers: { origin: "https://store.example.test" }
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), "https://store.example.test");
    assert.equal(response.headers.get("access-control-allow-credentials"), "true");
  });
});

test("unknown routes return structured 404", async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/not-a-route`);
    const body = await response.json();
    assert.equal(response.status, 404);
    assert.equal(body.error, "not_found");
    assert.ok(body.requestId);
  });
});

test("invalid port values are rejected", () => {
  assert.throws(
    () => loadConfig({ APP_ENV: "test", HOST: "127.0.0.1", PORT: "70000" }),
    /PORT must be an integer/
  );
});

test("production refuses to start without MongoDB and a strong session secret", () => {
  assert.throws(
    () => loadConfig({ APP_ENV: "production", PORT: "3000" }),
    /SESSION_SECRET must contain at least 32 characters/
  );
  assert.throws(
    () => loadConfig({ APP_ENV: "production", PORT: "3000", SESSION_SECRET: "x".repeat(40) }),
    /MONGODB_URI is required/
  );
});

test("production rejects insecure CORS origins", () => {
  assert.throws(
    () => loadConfig({
      APP_ENV: "production",
      SESSION_SECRET: "x".repeat(40),
      MONGODB_URI: "mongodb://localhost/test",
      MONGODB_DB_NAME: "strong_think_mastermind_test",
      ALLOWED_ORIGINS: "http://store.example.test"
    }),
    /must use HTTPS/
  );
});


test("declared oversized request bodies are rejected before route handling", async () => {
  const baseConfig = loadConfig({ APP_ENV: "test", HOST: "127.0.0.1", PORT: "3000" });
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/unknown`, {
      method: "POST",
      headers: { "content-type": "text/plain", "content-length": "9" },
      body: "123456789"
    });
    assert.equal(response.status, 413);
    assert.equal((await response.json()).error, "payload_too_large");
  }, { config: { ...baseConfig, maxRequestBytes: 8 } });
});

test("chunked request bodies are counted and rejected when they exceed the limit", async () => {
  const baseConfig = loadConfig({ APP_ENV: "test", HOST: "127.0.0.1", PORT: "3000" });
  await withServer(async (baseUrl) => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("12345"));
        controller.enqueue(new TextEncoder().encode("67890"));
        controller.close();
      }
    });
    const response = await fetch(`${baseUrl}/unknown`, {
      method: "POST",
      body,
      duplex: "half"
    });
    assert.equal(response.status, 413);
    assert.equal((await response.json()).error, "payload_too_large");
  }, { config: { ...baseConfig, maxRequestBytes: 8 } });
});

test("unsupported HTTP methods return 405 and an Allow header", async () => {
  await withServer(async (baseUrl) => {
    const response = await new Promise((resolve, reject) => {
      const request = httpRequest(`${baseUrl}/healthz`, { method: "TRACE" }, (incoming) => {
        let body = "";
        incoming.setEncoding("utf8");
        incoming.on("data", (chunk) => { body += chunk; });
        incoming.on("end", () => resolve({ status: incoming.statusCode, headers: incoming.headers, body: JSON.parse(body) }));
      });
      request.on("error", reject);
      request.end();
    });
    assert.equal(response.status, 405);
    assert.equal(response.body.error, "method_not_allowed");
    assert.match(response.headers.allow, /GET/);
    assert.ok(response.body.requestId);
  });
});

test("OPTIONS preflight returns allowed methods without route execution", async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/healthz`, {
      method: "OPTIONS",
      headers: { origin: "https://store.example.test", "access-control-request-method": "POST" }
    });
    assert.equal(response.status, 204);
    assert.match(response.headers.get("access-control-allow-methods"), /POST/);
  });
});

test("bounded request bodies are consumed before unknown routes return 404", async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/unknown`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "small payload"
    });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error, "not_found");
  });
});


test("OPTIONS requests are also subject to the configured body limit", async () => {
  const baseConfig = loadConfig({ APP_ENV: "test", HOST: "127.0.0.1", PORT: "3000" });
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/healthz`, {
      method: "OPTIONS",
      body: "123456789"
    });
    assert.equal(response.status, 413);
    assert.equal((await response.json()).error, "payload_too_large");
  }, { config: { ...baseConfig, maxRequestBytes: 8 } });
});


test("readiness dependency failures return 503 without exposing exception details", async () => {
  let warningLogged = false;
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/readyz`);
    const body = await response.json();
    assert.equal(response.status, 503);
    assert.equal(body.status, "not_ready");
    assert.deepEqual(body.checks, { dependency: "unavailable" });
    assert.equal(JSON.stringify(body).includes("private database detail"), false);
  }, {
    readiness: async () => { throw new Error("private database detail"); },
    log: { info() {}, warn() { warningLogged = true; }, error() {} }
  });
  assert.equal(warningLogged, true);
});


test("Resend configuration requires a key and sender together", () => {
  assert.throws(
    () => loadConfig({ APP_ENV: "test", RESEND_API_KEY: "re_test" }),
    /RESEND_API_KEY and EMAIL_FROM must be configured together/
  );
  assert.throws(
    () => loadConfig({ APP_ENV: "test", SESSION_SECRET: "test-session-secret-with-at-least-32-characters", RESEND_API_KEY: "re_test", EMAIL_FROM: "verify@example.test" }),
    /OTP_PEPPER must contain at least 32 characters/
  );
  const configured = loadConfig({
    APP_ENV: "test",
    SESSION_SECRET: "test-session-secret-with-at-least-32-characters",
    RESEND_API_KEY: "re_test",
    EMAIL_FROM: "verify@example.test",
    OTP_PEPPER: "test-otp-pepper-with-at-least-32-characters"
  });
  assert.equal(configured.emailConfigured, true);
  assert.equal(configured.emailFrom, "verify@example.test");
});


test("Gmail SMTP configuration requires all credentials and a strong OTP pepper", () => {
  assert.throws(
    () => loadConfig({ APP_ENV: "test", SMTP_HOST: "smtp.gmail.com", SMTP_USER: "sender@gmail.com" }),
    /SMTP_HOST, SMTP_USER, SMTP_APP_PASSWORD and EMAIL_FROM/
  );
  assert.throws(
    () => loadConfig({
      APP_ENV: "test", SESSION_SECRET: "test-session-secret-with-at-least-32-characters",
      SMTP_HOST: "smtp.gmail.com", SMTP_USER: "sender@gmail.com",
      SMTP_APP_PASSWORD: "app-password", EMAIL_FROM: "sender@gmail.com"
    }),
    /OTP_PEPPER must contain at least 32 characters/
  );
  const configured = loadConfig({
    APP_ENV: "test",
    SESSION_SECRET: "test-session-secret-with-at-least-32-characters",
    SMTP_HOST: "smtp.gmail.com",
    SMTP_PORT: "465",
    SMTP_SECURE: "true",
    SMTP_USER: "sender@gmail.com",
    SMTP_APP_PASSWORD: "app-password",
    EMAIL_FROM: "sender@gmail.com",
    OTP_PEPPER: "test-otp-pepper-with-at-least-32-characters"
  });
  assert.equal(configured.emailConfigured, true);
  assert.equal(configured.emailProvider, "smtp");
  assert.equal(configured.smtpHost, "smtp.gmail.com");
  assert.equal(configured.smtpPort, 465);
  assert.equal(configured.smtpSecure, true);
});

test("email configuration rejects insecure SMTP and simultaneous providers", () => {
  const base = {
    APP_ENV: "test",
    SESSION_SECRET: "test-session-secret-with-at-least-32-characters",
    SMTP_HOST: "smtp.gmail.com",
    SMTP_USER: "sender@gmail.com",
    SMTP_APP_PASSWORD: "app-password",
    EMAIL_FROM: "sender@gmail.com",
    OTP_PEPPER: "test-otp-pepper-with-at-least-32-characters"
  };
  assert.throws(() => loadConfig({ ...base, SMTP_SECURE: "false" }), /SMTP_SECURE must be true/);
  assert.throws(() => loadConfig({ ...base, RESEND_API_KEY: "re_test" }), /only one email provider/);
  assert.throws(() => loadConfig({ ...base, EMAIL_FROM: "spoofed@example.com" }), /EMAIL_FROM must match SMTP_USER/);
});


test("platform base domain accepts only a hostname", () => {
  const config = loadConfig({ APP_ENV: "test", PLATFORM_BASE_DOMAIN: "Store.Example.test" });
  assert.equal(config.platformBaseDomain, "store.example.test");
  assert.throws(
    () => loadConfig({ APP_ENV: "test", PLATFORM_BASE_DOMAIN: "https://store.example.test/path" }),
    /must be a hostname only/
  );
});


test("configured email providers require a strong session secret in every environment", () => {
  assert.throws(() => loadConfig({
    APP_ENV: "development",
    RESEND_API_KEY: "re_test",
    EMAIL_FROM: "verify@example.test",
    OTP_PEPPER: "test-otp-pepper-with-at-least-32-characters"
  }), /SESSION_SECRET must contain at least 32 characters/);
});

test("Gmail app-password spaces are normalized and Gmail TLS uses port 465", () => {
  const configured = loadConfig({
    APP_ENV: "test",
    SESSION_SECRET: "test-session-secret-with-at-least-32-characters",
    SMTP_HOST: "smtp.gmail.com",
    SMTP_PORT: "465",
    SMTP_SECURE: "true",
    SMTP_USER: "sender@gmail.com",
    SMTP_APP_PASSWORD: "abcd efgh ijkl mnop",
    EMAIL_FROM: "sender@gmail.com",
    OTP_PEPPER: "test-otp-pepper-with-at-least-32-characters"
  });
  assert.equal(configured.smtpAppPassword, "abcdefghijklmnop");
  assert.throws(() => loadConfig({
    APP_ENV: "test",
    SESSION_SECRET: "test-session-secret-with-at-least-32-characters",
    SMTP_HOST: "smtp.gmail.com",
    SMTP_PORT: "587",
    SMTP_SECURE: "true",
    SMTP_USER: "sender@gmail.com",
    SMTP_APP_PASSWORD: "abcdefghijklmnop",
    EMAIL_FROM: "sender@gmail.com",
    OTP_PEPPER: "test-otp-pepper-with-at-least-32-characters"
  }), /Gmail SMTP with implicit TLS must use port 465/);
});


test("email provider configuration rejects malformed sender identities", () => {
  assert.throws(() => loadConfig({
    APP_ENV: "test",
    SESSION_SECRET: "test-session-secret-with-at-least-32-characters",
    RESEND_API_KEY: "re_test",
    EMAIL_FROM: "not-an-email",
    OTP_PEPPER: "test-otp-pepper-with-at-least-32-characters"
  }), /EMAIL_FROM must be a valid sender email address/);
});


test("email authentication rejects reuse of the same secret for sessions and OTP hashes", () => {
  const shared = "shared-secret-value-with-more-than-32-characters";
  assert.throws(() => loadConfig({
    APP_ENV: "test",
    SESSION_SECRET: shared,
    OTP_PEPPER: shared,
    RESEND_API_KEY: "re_test",
    EMAIL_FROM: "verify@example.test"
  }), /must be different secrets/);
});


test("Owner Super Admin allowlist requires a canonical independent 32-byte MFA encryption key", () => {
  const session = "owner-session-secret-with-more-than-32-characters";
  const key = Buffer.alloc(32, 23).toString("base64");
  const configured = loadConfig({
    APP_ENV: "test",
    SESSION_SECRET: session,
    OWNER_EMAILS: " Owner@Example.test ",
    OWNER_MFA_ENCRYPTION_KEY: key
  });
  assert.deepEqual(configured.ownerEmails, ["owner@example.test"]);
  assert.equal(configured.ownerMfaEncryptionKey.length, 32);
  assert.throws(() => loadConfig({ APP_ENV: "test", OWNER_EMAILS: "not-an-email", OWNER_MFA_ENCRYPTION_KEY: key, SESSION_SECRET: session }), /valid comma-separated email addresses/);
  assert.throws(() => loadConfig({ APP_ENV: "test", OWNER_EMAILS: "owner@example.test,second@example.test", OWNER_MFA_ENCRYPTION_KEY: key, SESSION_SECRET: session }), /single platform-owner account/);
  assert.throws(() => loadConfig({ APP_ENV: "test", OWNER_EMAILS: "owner@example.test,OWNER@example.test", OWNER_MFA_ENCRYPTION_KEY: key, SESSION_SECRET: session }), /single platform-owner account/);
  assert.throws(() => loadConfig({ APP_ENV: "test", OWNER_EMAILS: "owner@example.test", SESSION_SECRET: session }), /Base64-encoded 32-byte key/);
  assert.throws(() => loadConfig({ APP_ENV: "test", OWNER_EMAILS: "owner@example.test", OWNER_MFA_ENCRYPTION_KEY: key }), /SESSION_SECRET must contain at least 32 characters/);
  assert.throws(() => loadConfig({ APP_ENV: "test", OWNER_MFA_ENCRYPTION_KEY: key }), /cannot be configured without OWNER_EMAILS/);
  assert.throws(() => loadConfig({ APP_ENV: "test", OWNER_EMAILS: "owner@example.test", OWNER_MFA_ENCRYPTION_KEY: session, SESSION_SECRET: session }), /Base64-encoded 32-byte key/);
});


test("destructive tenant purge is disabled by default and requires explicit complete R2 configuration", () => {
  const defaults = loadConfig({ APP_ENV: "test" });
  assert.equal(defaults.retentionPurgeEnabled, false);
  assert.throws(
    () => loadConfig({ APP_ENV: "test", RETENTION_PURGE_ENABLED: "yes" }),
    /must be exactly true or false/
  );
  assert.throws(
    () => loadConfig({ APP_ENV: "test", RETENTION_PURGE_ENABLED: "true" }),
    /requires complete R2 configuration/
  );
  const enabled = loadConfig({
    APP_ENV: "test",
    RETENTION_PURGE_ENABLED: "true",
    R2_ACCOUNT_ID: "a".repeat(32),
    R2_BUCKET: "mastermind-media",
    R2_ACCESS_KEY_ID: "TESTMEDIAACCESS123",
    R2_SECRET_ACCESS_KEY: "test-media-secret-key-that-is-long-enough",
    BACKUP_R2_ACCOUNT_ID: "a".repeat(32),
    BACKUP_R2_BUCKET: "mastermind-db-backups",
    BACKUP_R2_ACCESS_KEY_ID: "TESTBACKUPACCESS123",
    BACKUP_R2_SECRET_ACCESS_KEY: "test-backup-secret-key-that-is-long-enough"
  });
  assert.equal(enabled.retentionPurgeEnabled, true);
  assert.equal(enabled.r2Configured, true);
  assert.equal(enabled.backupR2Configured, true);
  assert.notEqual(enabled.r2.bucket, enabled.backupR2.bucket);
});


test("state-changing HTTP requests fail closed while the platform write gate is paused", async () => {
  let entered = 0;
  await withServer(async (baseUrl) => {
    const response = await fetch(baseUrl + "/unknown", { method: "POST", body: "{}" });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error, "platform_maintenance");
    assert.equal(response.headers.get("retry-after"), "30");
    assert.equal(entered, 1);
  }, { writeGate: { enterWrite: async () => { entered += 1; return null; } } });
});
