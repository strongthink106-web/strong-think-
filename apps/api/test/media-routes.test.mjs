import test from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import { createServer } from "node:http";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

const tenantId = new ObjectId().toHexString();
const assetId = new ObjectId().toHexString();
const userId = new ObjectId().toHexString();
const png = Buffer.from([137,80,78,71,13,10,26,10,0,0,0,0]);

async function withMediaServer(run, { session = true, authorize, methods = {} } = {}) {
  const calls = [];
  const app = createApp({
    config: {
      ...loadConfig({ APP_ENV: "test", HOST: "127.0.0.1", PORT: "3000", ALLOWED_ORIGINS: "https://dashboard.example.test" }),
      maxMediaUploadBytes: 1024
    },
    log: { info() {}, warn() {}, error() {} },
    auth: { findActiveSession: async (token) => session && token === "valid-session" ? { userId, email: "owner@example.test" } : null },
    mediaAccess: async (args) => {
      calls.push({ type: "authorize", ...args });
      if (authorize) return authorize(args);
      return { tenantId: args.tenantId, plan: "standard" };
    },
    media: {
      upload: async (args) => { calls.push({ type: "upload", ...args }); return { id: assetId, bytes: args.body.length }; },
      list: async (args) => { calls.push({ type: "list", ...args }); return { items: [], nextCursor: null }; },
      usage: async (args) => { calls.push({ type: "usage", ...args }); return { percent: 80, alertLevel: "warning" }; },
      get: async (args) => { calls.push({ type: "get", ...args }); return { body: Buffer.from("private-media"), fileName: "catalog image.webp", contentType: "image/webp", contentLength: 13 }; },
      remove: async (args) => { calls.push({ type: "remove", ...args }); return { deleted: true, id: args.assetId }; },
      ...methods
    }
  });
  await new Promise((resolve, reject) => { app.once("error", reject); app.listen(0, "127.0.0.1", resolve); });
  try { await run("http://127.0.0.1:" + app.address().port, calls); }
  finally { await new Promise((resolve, reject) => app.close((error) => error ? reject(error) : resolve())); }
}

const headers = { cookie: "__Host-stm_session=valid-session" };

test("media upload derives tenant authority and plan from the server entitlement resolver", async () => {
  await withMediaServer(async (base, calls) => {
    const response = await fetch(base + "/media/" + tenantId, {
      method: "POST",
      headers: { ...headers, origin: "https://dashboard.example.test", "content-type": "image/png", "x-media-file-name": "catalog.png" },
      body: png
    });
    assert.equal(response.status, 201);
    const authorization = calls.find((call) => call.type === "authorize");
    const upload = calls.find((call) => call.type === "upload");
    assert.equal(authorization.permission, "media:manage");
    assert.equal(authorization.userId, userId);
    assert.equal(upload.tenantId, tenantId);
    assert.equal(upload.plan, "standard");
    assert.deepEqual(upload.body, png);
  });
});

test("media endpoints reject unauthenticated requests before tenant resolution", async () => {
  await withMediaServer(async (base, calls) => {
    const response = await fetch(base + "/media/" + tenantId);
    assert.equal(response.status, 401);
    assert.equal(calls.length, 0);
  }, { session: false });
});

test("media tenant authorization failure prevents list access", async () => {
  await withMediaServer(async (base, calls) => {
    const response = await fetch(base + "/media/" + tenantId, { headers });
    assert.equal(response.status, 404);
    assert.equal(calls.some((call) => call.type === "list"), false);
  }, { authorize: async () => { const error = new Error("tenant_not_found"); error.code = "tenant_not_found"; error.statusCode = 404; throw error; } });
});

test("media usage endpoint returns server-calculated quota state", async () => {
  await withMediaServer(async (base, calls) => {
    const response = await fetch(base + "/media/" + tenantId + "?view=usage", { headers });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).usage.alertLevel, "warning");
    assert.equal(calls.find((call) => call.type === "usage").plan, "standard");
  });
});

test("media download is private and sets a safe content disposition", async () => {
  await withMediaServer(async (base, calls) => {
    const response = await fetch(base + "/media/" + tenantId + "/" + assetId, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("content-disposition"), "attachment; filename*=UTF-8''catalog%20image.webp");
    assert.equal(await response.text(), "private-media");
    assert.equal(calls.find((call) => call.type === "get").tenantId, tenantId);
  });
});

test("media deletion requires exact Origin and tenant-scoped authorization", async () => {
  await withMediaServer(async (base, calls) => {
    const blocked = await fetch(base + "/media/" + tenantId + "/" + assetId, { method: "DELETE", headers });
    assert.equal(blocked.status, 403);
    const allowed = await fetch(base + "/media/" + tenantId + "/" + assetId, {
      method: "DELETE",
      headers: { ...headers, origin: "https://dashboard.example.test" }
    });
    assert.equal(allowed.status, 200);
    assert.equal(calls.find((call) => call.type === "remove").tenantId, tenantId);
  });
});

test("media upload enforces the separate bounded media body limit", async () => {
  await withMediaServer(async (base) => {
    const response = await fetch(base + "/media/" + tenantId, {
      method: "POST",
      headers: { ...headers, origin: "https://dashboard.example.test", "content-type": "image/png", "x-media-file-name": "large.png" },
      body: Buffer.alloc(1025)
    });
    assert.equal(response.status, 413);
  });
});

test("media endpoints fail closed when private object storage is not configured", async () => {
  await withMediaServer(async (base) => {
    const response = await fetch(base + "/media/" + tenantId, { headers });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error, "media_service_unavailable");
  }, { methods: { isAvailable: () => false } });
});
