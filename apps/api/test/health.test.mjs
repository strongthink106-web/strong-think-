import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

const silentLogger = { info() {}, warn() {}, error() {} };

async function withServer(run, options = {}) {
  const server = createApp({
    config: loadConfig({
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
    /SESSION_SECRET must be configured/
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
      ALLOWED_ORIGINS: "http://store.example.test"
    }),
    /must use HTTPS/
  );
});
