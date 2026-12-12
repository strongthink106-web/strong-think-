import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

const config = loadConfig({
  APP_ENV: "test",
  HOST: "127.0.0.1",
  PORT: "3000",
  ALLOWED_ORIGINS: "https://app.example.test"
});
const logger = { info() {}, warn() {}, error() {} };

async function withAuthServer(auth, run, tenants, ownerSecurity, writeGate) {
  const server = createApp({ config, log: logger, auth, tenants, ownerSecurity, writeGate });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  try {
    await run("http://127.0.0.1:" + address.port);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  }
}

test("registration route sends a generic verification response", async () => {
  let received;
  const auth = {
    requestRegistrationOtp: async (...args) => { received = args; return { accepted: true, expiresInSeconds: 600 }; }
  };
  await withAuthServer(auth, async (base) => {
    const response = await fetch(base + "/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "User@example.test", language: "bn" })
    });
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json().then(({ status, expiresInSeconds }) => ({ status, expiresInSeconds })), {
      status: "verification_sent",
      expiresInSeconds: 600
    });
    assert.deepEqual(received, ["User@example.test", "bn"]);
  });
});

test("verification creates a secure HttpOnly cookie without returning the session token", async () => {
  const auth = {
    verifyRegistrationOtp: async ({ email, otp }) => ({
      user: { id: "user-1", email },
      sessionToken: "s".repeat(43),
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
    })
  };
  await withAuthServer(auth, async (base) => {
    const response = await fetch(base + "/auth/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "user@example.test", otp: "123456" })
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.deepEqual(payload.user, { id: "user-1", email: "user@example.test" });
    const cookie = response.headers.get("set-cookie");
    assert.match(cookie, /__Host-stm_session=/);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /SameSite=Lax/);
    const maxAge = Number(cookie.match(/Max-Age=(\d+)/)?.[1]);
    assert.ok(maxAge > 29 * 24 * 60 * 60 && maxAge <= 30 * 24 * 60 * 60);
    assert.equal(JSON.stringify(payload).includes("sessionToken"), false);
  });
});

test("session endpoint reads HttpOnly cookie and logout revokes it", async () => {
  let revoked;
  const auth = {
    findActiveSession: async (token) => token === "s".repeat(43)
      ? { userId: "user-2", email: "user2@example.test", expiresAt: new Date(Date.now() + 60_000) }
      : null,
    revokeSession: async (token) => { revoked = token; return true; }
  };
  await withAuthServer(auth, async (base) => {
    const me = await fetch(base + "/auth/me", { headers: { cookie: "__Host-stm_session=" + "s".repeat(43) } });
    assert.equal(me.status, 200);
    assert.deepEqual((await me.json()).user, { id: "user-2", email: "user2@example.test" });

    const logout = await fetch(base + "/auth/logout", {
      method: "POST",
      headers: { cookie: "__Host-stm_session=" + "s".repeat(43), origin: "https://app.example.test" }
    });
    assert.equal(logout.status, 200);
    assert.equal(revoked, "s".repeat(43));
    assert.match(logout.headers.get("set-cookie"), /Max-Age=0/);
  });
});

test("cookie-authenticated mutations reject missing or untrusted Origin", async () => {
  let revoked = false;
  const auth = {
    revokeSession: async () => { revoked = true; return true; }
  };
  await withAuthServer(auth, async (base) => {
    const cookie = "__Host-stm_session=" + "s".repeat(43);
    const missingOrigin = await fetch(base + "/auth/logout", {
      method: "POST",
      headers: { cookie }
    });
    assert.equal(missingOrigin.status, 403);
    assert.equal(revoked, false);

    const trustedOrigin = await fetch(base + "/auth/logout", {
      method: "POST",
      headers: { cookie, origin: "https://app.example.test" }
    });
    assert.equal(trustedOrigin.status, 200);
    assert.equal(revoked, true);
  });
});

test("invalid JSON is rejected on authentication endpoints", async () => {
  await withAuthServer({ requestRegistrationOtp: async () => assert.fail("must not run") }, async (base) => {
    const response = await fetch(base + "/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{bad json"
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, "invalid_json");
  });
});


test("tenant listing is derived from the authenticated session, not a browser user id", async () => {
  let requestedUserId;
  const auth = { findActiveSession: async (token) => token === "s".repeat(43) ? { userId: "user-server-1" } : null };
  const tenants = {
    listTenantsForUser: async (userId) => {
      requestedUserId = userId;
      return [{ id: "tenant-1", slug: "shop-one" }];
    }
  };
  await withAuthServer(auth, async (base) => {
    const unauthenticated = await fetch(base + "/tenants");
    assert.equal(unauthenticated.status, 401);
    const response = await fetch(base + "/tenants?userId=attacker", {
      headers: { cookie: "__Host-stm_session=" + "s".repeat(43) }
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).items, [{ id: "tenant-1", slug: "shop-one" }]);
    assert.equal(requestedUserId, "user-server-1");
  }, tenants);
});

test("tenant creation ignores owner ids supplied by the browser", async () => {
  let input;
  const auth = { findActiveSession: async () => ({ userId: "verified-owner-id" }) };
  const tenants = {
    createTenant: async (value) => { input = value; return { id: "tenant-2", slug: value.slug }; }
  };
  await withAuthServer(auth, async (base) => {
    const response = await fetch(base + "/tenants", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "__Host-stm_session=" + "s".repeat(43), origin: "https://app.example.test" },
      body: JSON.stringify({
        ownerUserId: "attacker-id",
        name: "My Fashion Shop",
        slug: "my-fashion-shop",
        category: "fashion"
      })
    });
    assert.equal(response.status, 201);
    assert.equal(input.ownerUserId, "verified-owner-id");
    assert.equal(input.slug, "my-fashion-shop");
  }, tenants);
});

test("tenant detail endpoint returns not found for non-members", async () => {
  const auth = { findActiveSession: async () => ({ userId: "other-user" }) };
  const tenants = { getTenantForUser: async () => null };
  await withAuthServer(auth, async (base) => {
    const response = await fetch(base + "/tenants/0123456789abcdef01234567", {
      headers: { cookie: "__Host-stm_session=" + "s".repeat(43) }
    });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error, "tenant_not_found");
  }, tenants);
});


test("malformed session cookie is treated as unauthenticated instead of a server error", async () => {
  let receivedToken;
  const auth = {
    findActiveSession: async (token) => { receivedToken = token; return null; }
  };
  await withAuthServer(auth, async (base) => {
    const response = await fetch(base + "/auth/me", {
      headers: { cookie: "__Host-stm_session=%E0%A4%A" }
    });
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error, "unauthenticated");
    assert.equal(receivedToken, "");
  });
});

test("OTP delivery failures return a safe 503 response without provider details", async () => {
  const auth = {
    requestRegistrationOtp: async () => {
      const error = new Error("SMTP password leaked");
      error.code = "verification_email_unavailable";
      error.statusCode = 503;
      throw error;
    }
  };
  await withAuthServer(auth, async (base) => {
    const response = await fetch(base + "/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "user@example.test" })
    });
    const payload = await response.json();
    assert.equal(response.status, 503);
    assert.equal(payload.error, "verification_email_unavailable");
    assert.equal(JSON.stringify(payload).includes("SMTP password"), false);
  });
});


test("login OTP request and verification create the same secure browser session", async () => {
  let requested;
  const auth = {
    requestLoginOtp: async (email, language) => {
      requested = { email, language };
      return { accepted: true, expiresInSeconds: 600 };
    },
    verifyLoginOtp: async ({ email, otp }) => ({
      user: { id: "existing-user-1", email },
      sessionToken: "l".repeat(43),
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
    })
  };
  await withAuthServer(auth, async (base) => {
    const request = await fetch(base + "/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "existing@example.test", language: "bn" })
    });
    assert.equal(request.status, 202);
    assert.equal((await request.json()).status, "verification_sent");
    assert.deepEqual(requested, { email: "existing@example.test", language: "bn" });

    const verify = await fetch(base + "/auth/login/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "existing@example.test", otp: "123456" })
    });
    assert.equal(verify.status, 200);
    assert.deepEqual((await verify.json()).user, { id: "existing-user-1", email: "existing@example.test" });
    assert.match(verify.headers.get("set-cookie"), /__Host-stm_session=/);
    assert.match(verify.headers.get("set-cookie"), /HttpOnly/);
    assert.match(verify.headers.get("set-cookie"), /Secure/);
  });
});

test("tenant creation rejects missing and untrusted browser origins", async () => {
  let sessionLookups = 0;
  let tenantCreates = 0;
  const auth = { findActiveSession: async () => { sessionLookups += 1; return { userId: "verified-owner-id" }; } };
  const tenants = { createTenant: async () => { tenantCreates += 1; return { id: "tenant-1" }; } };
  await withAuthServer(auth, async (base) => {
    const cookie = "__Host-stm_session=" + "s".repeat(43);
    for (const origin of [null, "https://attacker.example.test"]) {
      const headers = { "content-type": "application/json", cookie };
      if (origin) headers.origin = origin;
      const response = await fetch(base + "/tenants", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "Blocked Shop", slug: "blocked-shop", category: "general" })
      });
      assert.equal(response.status, 403);
      assert.equal((await response.json()).error, "origin_not_allowed");
    }
    assert.equal(sessionLookups, 0);
    assert.equal(tenantCreates, 0);
  }, tenants);
});


test("owner MFA enrollment requires an authenticated allowlisted account and exact Origin", async () => {
  let enrollments = 0;
  const auth = { findActiveSession: async (token) => token === "s".repeat(43) ? { userId: "0123456789abcdef01234567", email: "owner@example.test" } : null };
  const ownerSecurity = {
    beginMfaEnrollment: async (input) => { enrollments += 1; assert.equal(input.email, "owner@example.test"); return { secret: "BASE32SECRET", otpauthUrl: "otpauth://totp/test", expiresInSeconds: 600 }; }
  };
  await withAuthServer(auth, async (base) => {
    const cookie = "__Host-stm_session=" + "s".repeat(43);
    const noOrigin = await fetch(base + "/owner/mfa/enroll", { method: "POST", headers: { cookie }, body: "{}" });
    assert.equal(noOrigin.status, 403);
    const response = await fetch(base + "/owner/mfa/enroll", {
      method: "POST",
      headers: { cookie, origin: "https://app.example.test", "content-type": "application/json" },
      body: "{}"
    });
    assert.equal(response.status, 201);
    assert.equal((await response.json()).enrollment.secret, "BASE32SECRET");
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(enrollments, 1);
  }, undefined, ownerSecurity);
});

test("owner session is separately issued with a Strict, HttpOnly, Secure cookie and can be read without customer cookie", async () => {
  let received;
  const auth = { findActiveSession: async (token) => token === "s".repeat(43) ? { userId: "0123456789abcdef01234567", email: "owner@example.test" } : null };
  const ownerSecurity = {
    createOwnerSession: async (input) => {
      received = input;
      return { token: "o".repeat(43), expiresAt: new Date(Date.now() + 8 * 60 * 60 * 1000), owner: { id: input.userId, email: input.email } };
    },
    findOwnerSession: async (token) => token === "o".repeat(43) ? { userId: "0123456789abcdef01234567", email: "owner@example.test" } : null
  };
  await withAuthServer(auth, async (base) => {
    const login = await fetch(base + "/owner/session", {
      method: "POST",
      headers: {
        cookie: "__Host-stm_session=" + "s".repeat(43),
        origin: "https://app.example.test",
        "content-type": "application/json"
      },
      body: JSON.stringify({ code: "123456", role: "owner", userId: "attacker-id" })
    });
    assert.equal(login.status, 200);
    assert.deepEqual(received, { userId: "0123456789abcdef01234567", email: "owner@example.test", code: "123456" });
    const cookie = login.headers.get("set-cookie");
    assert.match(cookie, /__Host-stm_owner_session=/);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /SameSite=Strict/);
    assert.doesNotMatch(cookie, /Domain=/);

    const me = await fetch(base + "/owner/me", { headers: { cookie: "__Host-stm_owner_session=" + "o".repeat(43) } });
    assert.equal(me.status, 200);
    assert.equal((await me.json()).owner.email, "owner@example.test");
  }, undefined, ownerSecurity);
});

test("owner logout revokes the separate owner session without requiring customer session", async () => {
  let revoked;
  const auth = { findActiveSession: async () => { throw new Error("customer session must not be required for owner logout"); } };
  const ownerSecurity = { revokeOwnerSession: async (token) => { revoked = token; return true; } };
  await withAuthServer(auth, async (base) => {
    const response = await fetch(base + "/owner/logout", {
      method: "POST",
      headers: { cookie: "__Host-stm_owner_session=" + "o".repeat(43), origin: "https://app.example.test" },
      body: "{}"
    });
    assert.equal(response.status, 200);
    assert.equal(revoked, "o".repeat(43));
    assert.match(response.headers.get("set-cookie"), /Max-Age=0/);
    assert.match(response.headers.get("set-cookie"), /SameSite=Strict/);
  }, undefined, ownerSecurity);
});

test("owner APIs fail closed when owner security is not configured", async () => {
  await withAuthServer({}, async (base) => {
    const response = await fetch(base + "/owner/me");
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error, "owner_security_unavailable");
  });
});


test("customer session cannot substitute for the separate Owner Super Admin session", async () => {
  let ownerToken;
  const auth = { findActiveSession: async (token) => token === "s".repeat(43) ? { userId: "0123456789abcdef01234567", email: "customer@example.test" } : null };
  const ownerSecurity = { findOwnerSession: async (token) => { ownerToken = token; return null; } };
  await withAuthServer(auth, async (base) => {
    const response = await fetch(base + "/owner/me", {
      headers: { cookie: "__Host-stm_session=" + "s".repeat(43) }
    });
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error, "owner_unauthenticated");
    assert.equal(ownerToken, "");
  }, undefined, ownerSecurity);
});

test("write-gate lease remains held until async request work finishes after client disconnect", async () => {
  let beginWork;
  let finishWork;
  let releases = 0;
  const workStarted = new Promise((resolve) => { beginWork = resolve; });
  const auth = {
    requestRegistrationOtp: async () => {
      beginWork();
      return await new Promise((resolve) => { finishWork = () => resolve({ accepted: true, expiresInSeconds: 600 }); });
    }
  };
  const writeGate = {
    enterWrite: async () => async () => { releases += 1; }
  };
  await withAuthServer(auth, async (base) => {
    const controller = new AbortController();
    const pending = fetch(base + "/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "disconnect@example.test" }),
      signal: controller.signal
    });
    await workStarted;
    controller.abort();
    await assert.rejects(pending);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(releases, 0, "client disconnect must not release a lease while the handler is still doing work");
    finishWork();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(releases, 1, "lease must be released when the request handler exits");
  }, undefined, undefined, writeGate);
});
