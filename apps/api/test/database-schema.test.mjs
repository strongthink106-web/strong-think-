import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { MongoClient, ObjectId } from "mongodb";
import { createDatabase } from "../src/database/client.js";
import { collectionNames, ensureDatabaseSchema, indexDefinitions } from "../src/database/schema.js";
import { createAuthService, AuthError } from "../src/auth/service.js";
import { createTenantService, TenantError } from "../src/tenants/service.js";
import { createAuditService } from "../src/audit/service.js";
import { createOutboxWorker } from "../src/audit/outbox-worker.js";
import { createJobQueue, JobLeaseError } from "../src/jobs/queue.js";
import { createJobWorker } from "../src/jobs/worker.js";
import { createRetentionService } from "../src/retention/service.js";
import { createBackupService } from "../src/backup/service.js";
import { createDatabaseWriteGate } from "../src/backup/write-gate.js";

const DAY_MS = 24 * 60 * 60 * 1000;


function totpForTest(secret, at) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0, value = 0;
  const bytes = [];
  for (const character of secret) {
    value = (value << 5) | alphabet.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 255);
      value &= (1 << bits) - 1;
    }
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at.getTime() / 30_000)));
  const digest = createHmac("sha1", Buffer.from(bytes)).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  const binary = ((digest[offset] & 127) << 24) | ((digest[offset + 1] & 255) << 16) | ((digest[offset + 2] & 255) << 8) | (digest[offset + 3] & 255);
  return String(binary % 1_000_000).padStart(6, "0");
}

const uri = process.env.MONGODB_TEST_URI;
const testDatabaseName = "st_" + randomUUID().replaceAll("-", "").slice(0, 32);
after(async () => {
  if (!uri) return;
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5_000 });
  try {
    await client.connect();
    const testDb = client.db(testDatabaseName);
    const collections = await testDb.listCollections({}, { nameOnly: true }).toArray();
    for (const { name } of collections) await testDb.collection(name).drop();
  } finally {
    await client.close().catch(() => {});
  }
});
const skipReason = uri ? false : "MONGODB_TEST_URI is not configured; real MongoDB integration test not run";

function databaseWithInsertFailure(db, failingCollection, capturedTenantIds) {
  return {
    client: db.client,
    collection(name) {
      const collection = db.collection(name);
      return new Proxy(collection, {
        get(target, property) {
          if (property === "insertOne") {
            return async (document, options) => {
              if (name === "tenants") capturedTenantIds.push(document._id);
              if (name === failingCollection) throw new Error("injected transaction failure");
              return target.insertOne(document, options);
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
      });
    }
  };
}

test("real MongoDB schema, indexes, validation and unique constraints", { skip: skipReason }, async () => {
  const databaseName = testDatabaseName;
  const database = createDatabase({
    uri,
    databaseName,
    log: { info() {}, warn() {}, error() {} }
  });

  try {
    const db = await database.connect();

    // Start from a clean state in this dedicated test-only database.
    const previousCollections = await db.listCollections({}, { nameOnly: true }).toArray();
    for (const { name } of previousCollections) await db.collection(name).drop();

    const setup = await ensureDatabaseSchema(db);
    const writeGate = createDatabaseWriteGate({ db, pollIntervalMs: 10, quiesceTimeoutMs: 5_000 });
    await writeGate.initialize();
    const activeWriteRelease = await writeGate.enterWrite();
    const quiescence = writeGate.quiesceWrites();
    for (let i = 0; i < 100 && (await writeGate.status()).state !== "paused"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal((await writeGate.status()).state, "paused");
    assert.equal(await writeGate.enterWrite(), null);
    await activeWriteRelease();
    const releaseGate = await quiescence;
    assert.equal((await writeGate.status()).ready, false);
    await releaseGate();
    assert.equal((await writeGate.status()).ready, true);
    database.markSchemaReady();
    assert.deepEqual(await database.readiness(), { database: "ok" });
    assert.equal(setup.collections, collectionNames.length);
    assert.equal((await db.listCollections({}, { nameOnly: true }).toArray()).length, collectionNames.length);

    const names = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((item) => item.name));
    for (const name of collectionNames) assert.ok(names.has(name), `missing collection: ${name}`);

    const tenantService = createTenantService({ db, platformBaseDomain: "platform.example.test" });
    const ownerA = new ObjectId();
    const ownerB = new ObjectId();
    await assert.rejects(
      tenantService.createTenant({ ownerUserId: String(ownerA), name: "Bad Slug", slug: "admin", category: "fashion" }),
      (error) => error instanceof TenantError && error.code === "invalid_or_reserved_store_slug"
    );
    const ownedTenant = await tenantService.createTenant({
      ownerUserId: String(ownerA),
      name: "Owner A Fashion",
      slug: "owner-a-fashion",
      category: "fashion"
    });
    assert.equal(ownedTenant.store.host, "owner-a-fashion.platform.example.test");
    assert.equal(ownedTenant.status, "active");
    const otherTenant = await tenantService.createTenant({
      ownerUserId: String(ownerB),
      name: "Owner B Restaurant",
      slug: "owner-b-restaurant",
      category: "restaurant"
    });
    assert.equal((await tenantService.listTenantsForUser(String(ownerA))).length, 1);
    assert.equal((await tenantService.listTenantsForUser(String(ownerA)))[0].id, ownedTenant.id);
    await db.collection("memberships").updateOne(
      { tenantId: new ObjectId(ownedTenant.id), userId: ownerA },
      { $set: { role: "unknown_role" } }
    );
    assert.equal((await tenantService.listTenantsForUser(String(ownerA))).length, 0);
    await db.collection("memberships").updateOne(
      { tenantId: new ObjectId(ownedTenant.id), userId: ownerA },
      { $set: { role: "owner" } }
    );
    await assert.rejects(
      tenantService.getTenantForUser({ ownerUserId: String(ownerA), tenantId: otherTenant.id }),
      (error) => error?.code === "tenant_not_found" && error?.statusCode === 404
    );
    assert.equal(await db.collection("audit_logs").countDocuments({
      tenantId: new ObjectId(otherTenant.id),
      actorId: ownerA,
      action: "tenant.access.denied",
      "metadata.reason": "active_membership_required"
    }), 1);
    assert.equal((await tenantService.getTenantForUser({ ownerUserId: String(ownerA), tenantId: ownedTenant.id })).id, ownedTenant.id);
    assert.equal(await db.collection("memberships").countDocuments({ tenantId: new ObjectId(ownedTenant.id), userId: ownerA, role: "owner", status: "active" }), 1);
    assert.equal(await db.collection("stores").countDocuments({ tenantId: new ObjectId(ownedTenant.id), canonicalHost: "owner-a-fashion.platform.example.test" }), 1);
    assert.equal(await db.collection("store_settings").countDocuments({ tenantId: new ObjectId(ownedTenant.id) }), 1);
    assert.equal(await db.collection("audit_logs").countDocuments({ tenantId: new ObjectId(ownedTenant.id), action: "tenant.created" }), 1);
    await db.collection("memberships").updateOne(
      { tenantId: new ObjectId(ownedTenant.id), userId: ownerA },
      { $set: { status: "revoked" } }
    );
    assert.equal((await tenantService.listTenantsForUser(String(ownerA))).length, 0);
    await assert.rejects(
      tenantService.getTenantForUser({ ownerUserId: String(ownerA), tenantId: ownedTenant.id }),
      (error) => error?.code === "tenant_not_found" && error?.statusCode === 404
    );

    // A provisioning store is not publicly resolvable until its store is active.
    const resolverOwner = new ObjectId();
    const resolverTenant = await tenantService.createTenant({
      ownerUserId: String(resolverOwner),
      name: "Resolver Test Store",
      slug: "resolver-test-store",
      category: "general"
    });
    assert.equal(await tenantService.resolveActiveStoreByHostname("resolver-test-store.platform.example.test"), null);
    await db.collection("stores").updateOne(
      { _id: new ObjectId(resolverTenant.store.id), tenantId: new ObjectId(resolverTenant.id) },
      { $set: { status: "active" } }
    );
    const resolvedStore = await tenantService.resolveActiveStoreByHostname("RESOLVER-TEST-STORE.platform.example.test.");
    assert.equal(resolvedStore.id, resolverTenant.id);
    assert.equal(resolvedStore.store.host, "resolver-test-store.platform.example.test");
    assert.equal(await tenantService.resolveActiveStoreByHostname("resolver-test-store.platform.example.test:443"), null);
    assert.equal(await tenantService.resolveActiveStoreByHostname("resolver-test-store.platform.example.test.attacker.test"), null);
    assert.equal(await tenantService.resolveActiveStoreByHostname("unknown.platform.example.test"), null);
    await db.collection("tenants").updateOne(
      { _id: new ObjectId(resolverTenant.id) },
      { $set: { status: "suspended" } }
    );
    assert.equal(await tenantService.resolveActiveStoreByHostname("resolver-test-store.platform.example.test"), null);

    // Unique indexes must arbitrate concurrent attempts to claim the same global slug.
    const concurrentOwner = new ObjectId();
    const concurrentCreates = await Promise.allSettled(
      Array.from({ length: 8 }, (_, index) => tenantService.createTenant({
        ownerUserId: String(concurrentOwner),
        name: "Concurrent Store " + index,
        slug: "concurrent-unique-store",
        category: "general"
      }))
    );
    assert.equal(concurrentCreates.filter((result) => result.status === "fulfilled").length, 1);
    const concurrentFailures = concurrentCreates.filter((result) => result.status === "rejected");
    assert.equal(concurrentFailures.length, 7);
    for (const result of concurrentFailures) {
      assert.ok(result.reason instanceof TenantError);
      assert.equal(result.reason.code, "store_slug_unavailable");
      assert.equal(result.reason.statusCode, 409);
    }
    assert.equal(await db.collection("tenants").countDocuments({ slug: "concurrent-unique-store" }), 1);
    assert.equal(await db.collection("stores").countDocuments({ canonicalHost: "concurrent-unique-store.platform.example.test" }), 1);
    assert.equal(await db.collection("memberships").countDocuments({ userId: concurrentOwner, status: "active" }), 1);

    // Inject failures after earlier writes, using real MongoDB transactions, and
    // verify every tenant-owned row is rolled back (including an audit failure).
    for (const failingCollection of ["store_settings", "audit_logs", "outbox_events"]) {
      const failureOwner = new ObjectId();
      const capturedTenantIds = [];
      const failureDb = databaseWithInsertFailure(db, failingCollection, capturedTenantIds);
      const failureService = createTenantService({ db: failureDb, platformBaseDomain: "platform.example.test" });
      await assert.rejects(
        failureService.createTenant({
          ownerUserId: String(failureOwner),
          name: "Rollback Test Store",
          slug: "rollback-" + failingCollection.replace("_", "-"),
          category: "general"
        }),
        /injected transaction failure/
      );
      assert.equal(capturedTenantIds.length, 1);
      const failedTenantId = capturedTenantIds[0];
      assert.equal(await db.collection("tenants").countDocuments({ _id: failedTenantId }), 0);
      assert.equal(await db.collection("memberships").countDocuments({ tenantId: failedTenantId }), 0);
      assert.equal(await db.collection("stores").countDocuments({ tenantId: failedTenantId }), 0);
      assert.equal(await db.collection("store_settings").countDocuments({ tenantId: failedTenantId }), 0);
      assert.equal(await db.collection("audit_logs").countDocuments({ tenantId: failedTenantId }), 0);
      assert.equal(await db.collection("outbox_events").countDocuments({ tenantId: failedTenantId }), 0);
    }

    const tenants = db.collection("tenants");
    const tenant = { slug: "integration-tenant", status: "active", createdAt: new Date(), updatedAt: new Date(), schemaVersion: 1 };
    await tenants.insertOne(tenant);
    await assert.rejects(
      tenants.insertOne({ ...tenant, _id: undefined }),
      (error) => error?.code === 11000
    );

    await assert.rejects(
      tenants.insertOne({ slug: 123, status: "active", createdAt: new Date(), updatedAt: new Date(), schemaVersion: 1 }),
      (error) => error?.code === 121
    );

    for (const [collectionName, specs] of Object.entries(indexDefinitions)) {
      const actual = new Set((await db.collection(collectionName).listIndexes().toArray()).map((index) => index.name));
      for (const spec of specs) assert.ok(actual.has(spec.name), `missing index ${collectionName}.${spec.name}`);
    }

    const tenantA = new ObjectId();
    const tenantB = new ObjectId();
    const products = db.collection("products");
    const product = { tenantId: tenantA, productKey: "same-sku", title: "Test", createdAt: new Date(), updatedAt: new Date(), schemaVersion: 1 };
    await products.insertOne(product);
    await assert.rejects(products.insertOne({ ...product, _id: undefined }), (error) => error?.code === 11000);
    await products.insertOne({ ...product, _id: undefined, tenantId: tenantB });

    let deliveredOtp;
    let clock = new Date();
    const auth = createAuthService({
      db,
      mailer: { sendVerification: async ({ otp }) => { deliveredOtp = otp; } },
      otpPepper: "integration-otp-pepper-with-more-than-32-characters",
      sessionSecret: "integration-session-secret-with-more-than-32-characters",
      now: () => new Date(clock)
    });
    await assert.rejects(auth.requestRegistrationOtp("not-an-email"), (error) => error instanceof AuthError && error.code === "invalid_email");
    await auth.requestRegistrationOtp("Phase4.User@Example.test", "en");
    await assert.rejects(
      auth.verifyRegistrationOtp({ email: "phase4.user@example.test", otp: "bad" }),
      (error) => error instanceof AuthError && error.code === "invalid_or_expired_otp"
    );
    assert.match(deliveredOtp, /^\d{6}$/);
    const otpRecord = await db.collection("email_otps").findOne({ emailNormalized: "phase4.user@example.test" });
    assert.ok(otpRecord);
    assert.notEqual(otpRecord.otpHash, deliveredOtp);
    await assert.rejects(
      auth.requestRegistrationOtp("phase4.user@example.test"),
      (error) => error instanceof AuthError && error.code === "otp_resend_cooldown"
    );
    await assert.rejects(
      auth.verifyRegistrationOtp({ email: "phase4.user@example.test", otp: deliveredOtp === "000000" ? "000001" : "000000" }),
      (error) => error instanceof AuthError && error.code === "invalid_or_expired_otp"
    );
    const verified = await auth.verifyRegistrationOtp({ email: "phase4.user@example.test", otp: deliveredOtp });
    assert.equal(verified.user.email, "phase4.user@example.test");
    const verifiedUserRecord = await db.collection("users").findOne({ emailNormalized: "phase4.user@example.test" });
    assert.ok(verifiedUserRecord.emailVerifiedAt instanceof Date);
    assert.equal(Object.hasOwn(verifiedUserRecord, "passwordHash"), false);
    assert.ok(verified.sessionToken);
    assert.equal(verified.expiresAt.getTime() - clock.getTime(), 30 * 24 * 60 * 60 * 1000);
    assert.equal(await auth.findActiveSession(verified.sessionToken) !== null, true);
    const storedSession = await db.collection("sessions").findOne({ userId: new ObjectId(verified.user.id) });
    assert.ok(storedSession);
    assert.notEqual(storedSession.tokenHash, verified.sessionToken);
    await assert.rejects(
      auth.verifyRegistrationOtp({ email: "phase4.user@example.test", otp: deliveredOtp }),
      (error) => error instanceof AuthError && error.code === "invalid_or_expired_otp"
    );
    assert.equal(await auth.revokeSession(verified.sessionToken), true);
    assert.equal(await auth.revokeSession(verified.sessionToken), false);
    assert.equal(await auth.findActiveSession(verified.sessionToken), null);

    // Existing accounts must use the login-purpose OTP; registration must not resend a signup code.
    const otpBeforeExistingRegistration = deliveredOtp;
    const existingRegistration = await auth.requestRegistrationOtp("phase4.user@example.test");
    assert.equal(existingRegistration.accepted, true);
    assert.equal(deliveredOtp, otpBeforeExistingRegistration);

    await auth.requestLoginOtp("phase4.user@example.test", "en");
    const loginOtp = deliveredOtp;
    assert.match(loginOtp, /^\d{6}$/);
    await assert.rejects(
      auth.verifyRegistrationOtp({ email: "phase4.user@example.test", otp: loginOtp }),
      (error) => error instanceof AuthError && error.code === "invalid_or_expired_otp"
    );
    const loginVerified = await auth.verifyLoginOtp({ email: "phase4.user@example.test", otp: loginOtp });
    assert.equal(loginVerified.user.id, verified.user.id);
    assert.ok(await auth.findActiveSession(loginVerified.sessionToken));

    // Signup requests for an existing address must not consume its login OTP quota.
    const purposeQuotaAuth = createAuthService({
      db,
      mailer: { sendVerification: async ({ otp }) => { deliveredOtp = otp; } },
      otpPepper: "integration-otp-pepper-with-more-than-32-characters",
      sessionSecret: "integration-session-secret-with-more-than-32-characters",
      now: () => new Date("2027-01-09T00:00:00.000Z"),
      maxOtpRequestsPerEmailPerHour: 1,
      maxOtpRequestsPerEmailPerDay: 1,
      maxOtpRequestsPerHour: 100,
      maxOtpRequestsPerDay: 100
    });
    await purposeQuotaAuth.requestRegistrationOtp("phase4.user@example.test");
    await purposeQuotaAuth.requestLoginOtp("phase4.user@example.test");
    assert.match(deliveredOtp, /^\d{6}$/);

    // Unknown login addresses receive the same accepted response but no email is sent.
    const lastDeliveredOtp = deliveredOtp;
    const unknownLogin = await auth.requestLoginOtp("unknown.account@example.test");
    assert.equal(unknownLogin.accepted, true);
    assert.equal(deliveredOtp, lastDeliveredOtp);
    await assert.rejects(
      auth.verifyLoginOtp({ email: "unknown.account@example.test", otp: lastDeliveredOtp }),
      (error) => error instanceof AuthError && error.code === "invalid_or_expired_otp"
    );

    const limitedAuth = createAuthService({
      db,
      mailer: { sendVerification: async ({ otp }) => { deliveredOtp = otp; } },
      otpPepper: "integration-otp-pepper-with-more-than-32-characters",
      sessionSecret: "integration-session-secret-with-more-than-32-characters",
      now: () => new Date(clock),
      maxOtpAttempts: 5
    });
    await limitedAuth.requestRegistrationOtp("attempt.limit@example.test");
    const limitedOtp = deliveredOtp;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await assert.rejects(
        limitedAuth.verifyRegistrationOtp({ email: "attempt.limit@example.test", otp: limitedOtp === "000000" ? "000001" : "000000" }),
        (error) => error instanceof AuthError && error.code === "invalid_or_expired_otp"
      );
    }
    await assert.rejects(
      limitedAuth.verifyRegistrationOtp({ email: "attempt.limit@example.test", otp: limitedOtp }),
      (error) => error instanceof AuthError && error.code === "invalid_or_expired_otp"
    );

    // Concurrent invalid guesses must never exceed the atomic five-attempt ceiling.
    const concurrentAttemptAuth = createAuthService({
      db,
      mailer: { sendVerification: async ({ otp }) => { deliveredOtp = otp; } },
      otpPepper: "integration-otp-pepper-with-more-than-32-characters",
      sessionSecret: "integration-session-secret-with-more-than-32-characters",
      now: () => new Date("2027-01-06T00:00:00.000Z"),
      maxOtpAttempts: 5
    });
    await concurrentAttemptAuth.requestRegistrationOtp("concurrent.attempt@example.test");
    const concurrentGoodOtp = deliveredOtp;
    const concurrentWrongOtp = concurrentGoodOtp === "000000" ? "000001" : "000000";
    const concurrentGuesses = await Promise.allSettled(
      Array.from({ length: 30 }, () => concurrentAttemptAuth.verifyRegistrationOtp({
        email: "concurrent.attempt@example.test",
        otp: concurrentWrongOtp
      }))
    );
    assert.equal(concurrentGuesses.filter((result) => result.status === "fulfilled").length, 0);
    const lockedRecord = await db.collection("email_otps").findOne({
      emailNormalized: "concurrent.attempt@example.test",
      purpose: "registration"
    });
    assert.equal(lockedRecord.attempts, 5);
    assert.ok(lockedRecord.consumedAt);
    await assert.rejects(
      concurrentAttemptAuth.verifyRegistrationOtp({ email: "concurrent.attempt@example.test", otp: concurrentGoodOtp }),
      (error) => error instanceof AuthError && error.code === "invalid_or_expired_otp"
    );

    const expiringAuth = createAuthService({
      db,
      mailer: { sendVerification: async ({ otp }) => { deliveredOtp = otp; } },
      otpPepper: "integration-otp-pepper-with-more-than-32-characters",
      sessionSecret: "integration-session-secret-with-more-than-32-characters",
      now: () => new Date(clock)
    });
    await expiringAuth.requestRegistrationOtp("expired.phase4@example.test");
    const expiredOtp = deliveredOtp;
    clock = new Date(clock.getTime() + 11 * 60 * 1000);
    await assert.rejects(
      expiringAuth.verifyRegistrationOtp({ email: "expired.phase4@example.test", otp: expiredOtp }),
      (error) => error instanceof AuthError && error.code === "invalid_or_expired_otp"
    );

    // A stale failed verification must not increment attempts on a newly issued OTP.
    let staleClock = new Date("2027-01-07T00:00:00.000Z");
    let staleOtp;
    let releaseStaleRead;
    let notifyStaleRead;
    const staleReadReady = new Promise((resolve) => { notifyStaleRead = resolve; });
    const staleReadGate = new Promise((resolve) => { releaseStaleRead = resolve; });
    let pauseNextOtpRead = true;
    const staleOtpDb = {
      collection(name) {
        const collection = db.collection(name);
        if (name !== "email_otps") return collection;
        return new Proxy(collection, {
          get(target, property) {
            if (property === "findOne") {
              return async (...args) => {
                const result = await target.findOne(...args);
                if (pauseNextOtpRead && args[0]?.emailNormalized === "stale.verify@example.test") {
                  pauseNextOtpRead = false;
                  notifyStaleRead();
                  await staleReadGate;
                }
                return result;
              };
            }
            const value = Reflect.get(target, property);
            return typeof value === "function" ? value.bind(target) : value;
          }
        });
      }
    };
    const staleOtpAuth = createAuthService({
      db: staleOtpDb,
      mailer: { sendVerification: async ({ otp }) => { staleOtp = otp; } },
      otpPepper: "integration-otp-pepper-with-more-than-32-characters",
      sessionSecret: "integration-session-secret-with-more-than-32-characters",
      now: () => new Date(staleClock)
    });
    await staleOtpAuth.requestRegistrationOtp("stale.verify@example.test");
    const oldStaleOtpHash = (await db.collection("email_otps").findOne({ emailNormalized: "stale.verify@example.test" })).otpHash;
    const staleVerification = staleOtpAuth.verifyRegistrationOtp({
      email: "stale.verify@example.test",
      otp: staleOtp === "000000" ? "000001" : "000000"
    });
    await staleReadReady;
    staleClock = new Date(staleClock.getTime() + 61_000);
    await staleOtpAuth.requestRegistrationOtp("stale.verify@example.test");
    releaseStaleRead();
    await assert.rejects(staleVerification, (error) => error instanceof AuthError && error.code === "invalid_or_expired_otp");
    const freshOtpRecord = await db.collection("email_otps").findOne({ emailNormalized: "stale.verify@example.test" });
    assert.equal(freshOtpRecord.attempts, 0);
    assert.notEqual(freshOtpRecord.otpHash, oldStaleOtpHash);

    // Phase 4 abuse controls: per-email and platform-wide hourly request ceilings.
    let rateClock = new Date("2027-01-01T00:00:00.000Z");
    const rateMailer = { sendVerification: async ({ otp }) => { deliveredOtp = otp; } };
    const rateLimitedAuth = createAuthService({
      db,
      mailer: rateMailer,
      otpPepper: "integration-otp-pepper-with-more-than-32-characters",
      sessionSecret: "integration-session-secret-with-more-than-32-characters",
      now: () => new Date(rateClock),
      maxOtpRequestsPerEmailPerHour: 2,
      maxOtpRequestsPerHour: 10
    });
    await rateLimitedAuth.requestRegistrationOtp("rate.limit@example.test");
    rateClock = new Date(rateClock.getTime() + 61_000);
    await rateLimitedAuth.requestRegistrationOtp("rate.limit@example.test");
    rateClock = new Date(rateClock.getTime() + 61_000);
    await assert.rejects(
      rateLimitedAuth.requestRegistrationOtp("rate.limit@example.test"),
      (error) => error instanceof AuthError && error.code === "otp_rate_limited" && error.statusCode === 429
    );

    const burstAuth = createAuthService({
      db,
      mailer: rateMailer,
      otpPepper: "integration-otp-pepper-with-more-than-32-characters",
      sessionSecret: "integration-session-secret-with-more-than-32-characters",
      now: () => new Date("2027-01-08T00:00:00.000Z"),
      maxOtpRequestsPerEmailPerHour: 10,
      maxOtpRequestsPerEmailPerDay: 10,
      maxOtpRequestsPerHour: 5,
      maxOtpRequestsPerDay: 10
    });
    const burstResults = await Promise.allSettled(
      Array.from({ length: 20 }, (_, index) =>
        burstAuth.requestRegistrationOtp("burst." + index + "@example.test")
      )
    );
    assert.equal(burstResults.filter((result) => result.status === "fulfilled").length, 5);
    assert.equal(burstResults.filter((result) => result.status === "rejected" && result.reason?.code === "otp_service_rate_limited").length, 15);

    let emailDailyClock = new Date("2027-01-01T00:00:00.000Z");
    const emailDailyLimitedAuth = createAuthService({
      db,
      mailer: rateMailer,
      otpPepper: "integration-otp-pepper-with-more-than-32-characters",
      sessionSecret: "integration-session-secret-with-more-than-32-characters",
      now: () => new Date(emailDailyClock),
      maxOtpRequestsPerEmailPerHour: 10,
      maxOtpRequestsPerEmailPerDay: 2,
      maxOtpRequestsPerHour: 10,
      maxOtpRequestsPerDay: 10
    });
    await emailDailyLimitedAuth.requestRegistrationOtp("email.daily@example.test");
    emailDailyClock = new Date(emailDailyClock.getTime() + 61_000);
    await emailDailyLimitedAuth.requestRegistrationOtp("email.daily@example.test");
    emailDailyClock = new Date(emailDailyClock.getTime() + 61_000);
    await assert.rejects(
      emailDailyLimitedAuth.requestRegistrationOtp("email.daily@example.test"),
      (error) => error instanceof AuthError && error.code === "otp_daily_rate_limited" && error.statusCode === 429
    );

    let globalClock = new Date("2027-01-02T00:00:00.000Z");
    const globalLimitedAuth = createAuthService({
      db,
      mailer: rateMailer,
      otpPepper: "integration-otp-pepper-with-more-than-32-characters",
      sessionSecret: "integration-session-secret-with-more-than-32-characters",
      now: () => new Date(globalClock),
      maxOtpRequestsPerEmailPerHour: 10,
      maxOtpRequestsPerHour: 2
    });
    await globalLimitedAuth.requestRegistrationOtp("global.one@example.test");
    await globalLimitedAuth.requestRegistrationOtp("global.two@example.test");
    await assert.rejects(
      globalLimitedAuth.requestRegistrationOtp("global.three@example.test"),
      (error) => error instanceof AuthError && error.code === "otp_service_rate_limited" && error.statusCode === 429
    );

    // Exhausting anonymous signup capacity must not block an existing customer login.
    await db.collection("users").insertOne({
      emailNormalized: "quota.login@example.test",
      status: "active",
      emailVerifiedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      schemaVersion: 1
    });
    await globalLimitedAuth.requestLoginOtp("quota.login@example.test");
    assert.match(deliveredOtp, /^\d{6}$/);

    let dailyClock = new Date("2027-01-10T00:00:00.000Z");
    const dailyLimitedAuth = createAuthService({
      db,
      mailer: rateMailer,
      otpPepper: "integration-otp-pepper-with-more-than-32-characters",
      sessionSecret: "integration-session-secret-with-more-than-32-characters",
      now: () => new Date(dailyClock),
      maxOtpRequestsPerEmailPerHour: 10,
      maxOtpRequestsPerEmailPerDay: 10,
      maxOtpRequestsPerHour: 10,
      maxOtpRequestsPerDay: 2
    });
    await dailyLimitedAuth.requestRegistrationOtp("daily.one@example.test");
    await dailyLimitedAuth.requestRegistrationOtp("daily.two@example.test");
    await assert.rejects(
      dailyLimitedAuth.requestRegistrationOtp("daily.three@example.test"),
      (error) => error instanceof AuthError && error.code === "otp_service_daily_rate_limited" && error.statusCode === 429
    );

    // Failed provider delivery must invalidate the issued OTP immediately.
    const failedDeliveryAuth = createAuthService({
      db,
      mailer: { sendVerification: async () => { throw new Error("private SMTP credential detail"); } },
      otpPepper: "integration-otp-pepper-with-more-than-32-characters",
      sessionSecret: "integration-session-secret-with-more-than-32-characters",
      now: () => new Date("2027-01-03T00:00:00.000Z")
    });
    await assert.rejects(
      failedDeliveryAuth.requestRegistrationOtp("delivery.failure@example.test"),
      (error) => error instanceof AuthError && error.code === "verification_email_unavailable" && error.statusCode === 503
    );
    const failedDeliveryOtp = await db.collection("email_otps").findOne({ emailNormalized: "delivery.failure@example.test" });
    assert.ok(failedDeliveryOtp.consumedAt instanceof Date);
    await assert.rejects(
      failedDeliveryAuth.verifyRegistrationOtp({ email: "delivery.failure@example.test", otp: "123456" }),
      (error) => error instanceof AuthError && error.code === "invalid_or_expired_otp"
    );

    // Concurrent verification requests may create exactly one session.
    let raceOtp;
    const raceAuth = createAuthService({
      db,
      mailer: { sendVerification: async ({ otp }) => { raceOtp = otp; } },
      otpPepper: "integration-otp-pepper-with-more-than-32-characters",
      sessionSecret: "integration-session-secret-with-more-than-32-characters",
      now: () => new Date("2027-01-04T00:00:00.000Z")
    });
    await raceAuth.requestRegistrationOtp("concurrent.verify@example.test");
    const raceResults = await Promise.allSettled([
      raceAuth.verifyRegistrationOtp({ email: "concurrent.verify@example.test", otp: raceOtp }),
      raceAuth.verifyRegistrationOtp({ email: "concurrent.verify@example.test", otp: raceOtp })
    ]);
    assert.equal(raceResults.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(raceResults.filter((result) => result.status === "rejected").length, 1);
    const raceUser = await db.collection("users").findOne({ emailNormalized: "concurrent.verify@example.test" });
    assert.equal(await db.collection("sessions").countDocuments({ userId: raceUser._id }), 1);

    // Server-side session expiry is enforced even before the TTL monitor deletes the record.
    let shortSessionClock = new Date("2027-01-05T00:00:00.000Z");
    let shortSessionOtp;
    const shortSessionAuth = createAuthService({
      db,
      mailer: { sendVerification: async ({ otp }) => { shortSessionOtp = otp; } },
      otpPepper: "integration-otp-pepper-with-more-than-32-characters",
      sessionSecret: "integration-session-secret-with-more-than-32-characters",
      now: () => new Date(shortSessionClock),
      sessionTtlMs: 1_000
    });
    await shortSessionAuth.requestRegistrationOtp("session.expiry@example.test");
    const shortSession = await shortSessionAuth.verifyRegistrationOtp({ email: "session.expiry@example.test", otp: shortSessionOtp });
    assert.ok(await shortSessionAuth.findActiveSession(shortSession.sessionToken));
    shortSessionClock = new Date(shortSessionClock.getTime() + 1_001);
    assert.equal(await shortSessionAuth.findActiveSession(shortSession.sessionToken), null);

    const repeated = await ensureDatabaseSchema(db);
    assert.equal(repeated.collections, collectionNames.length);
    assert.equal(repeated.createdCollections, 0);
    assert.equal(repeated.createdIndexes, 0);

    // Clean the isolated test database before closing the client.
    const collections = await db.listCollections({}, { nameOnly: true }).toArray();
    for (const { name } of collections) await db.collection(name).drop();

    // Simulate the database becoming unavailable after a successful real connection.
    await database.close();
    assert.deepEqual(await database.readiness(), { database: "unavailable" });
  } finally {
    // Also clean up if an assertion fails before the normal cleanup above.
    const testDb = database.getDb();
    if (testDb) {
      const collections = await testDb.listCollections({}, { nameOnly: true }).toArray();
      for (const { name } of collections) await testDb.collection(name).drop();
    }
    await database.close();
  }
});

test("database client reports unavailable when no URI is configured", async () => {
  const database = createDatabase({ uri: "", databaseName: "unused", log: { info() {}, warn() {}, error() {} } });
  assert.deepEqual(await database.readiness(), { database: "unavailable" });
  await assert.rejects(database.connect(), /MONGODB_URI is not configured/);
});


test("real MongoDB tenant-scoped CRUD blocks cross-tenant access", { skip: skipReason }, async () => {
  const database = createDatabase({ uri, databaseName: testDatabaseName, log: { info() {}, warn() {}, error() {} } });
  try {
    const db = await database.connect();
    await ensureDatabaseSchema(db);
    const { createTenantAccessService } = await import("../src/authorization/tenant-access.js");
    const tenantA = new ObjectId(), tenantB = new ObjectId(), userA = new ObjectId(), userB = new ObjectId();
    const now = new Date();
    await db.collection("tenants").insertMany([
      { _id: tenantA, slug: "isolation-a-" + tenantA.toHexString(), status: "active", createdAt: now, updatedAt: now, schemaVersion: 1 },
      { _id: tenantB, slug: "isolation-b-" + tenantB.toHexString(), status: "active", createdAt: now, updatedAt: now, schemaVersion: 1 }
    ]);
    await db.collection("memberships").insertMany([
      { tenantId: tenantA, userId: userA, role: "owner", status: "active", createdAt: now, updatedAt: now, schemaVersion: 1 },
      { tenantId: tenantB, userId: userB, role: "owner", status: "active", createdAt: now, updatedAt: now, schemaVersion: 1 }
    ]);
    await db.collection("products").insertMany([
      { tenantId: tenantA, productKey: "shared-sku", title: "A private product", createdAt: now, updatedAt: now, schemaVersion: 1 },
      { tenantId: tenantB, productKey: "shared-sku", title: "B private product", createdAt: now, updatedAt: now, schemaVersion: 1 }
    ]);
    await db.collection("orders").insertMany([
      { tenantId: tenantA, orderNumber: "A-ORDER-1", status: "New", createdAt: now, updatedAt: now, schemaVersion: 1 },
      { tenantId: tenantB, orderNumber: "B-ORDER-1", status: "New", createdAt: now, updatedAt: now, schemaVersion: 1 }
    ]);
    await db.collection("customers").insertMany([
      { tenantId: tenantA, customerKey: "A-CUSTOMER-1", name: "A private customer", createdAt: now, updatedAt: now, schemaVersion: 1 },
      { tenantId: tenantB, customerKey: "B-CUSTOMER-1", name: "B private customer", createdAt: now, updatedAt: now, schemaVersion: 1 }
    ]);
    const access = createTenantAccessService({ db });
    const a = await access.authorizeTenantAccess({ userId: String(userA), tenantId: String(tenantA), permission: "catalog:write" });
    const b = await access.authorizeTenantAccess({ userId: String(userB), tenantId: String(tenantB), permission: "catalog:write" });
    const scopedA = access.collectionForAccess(a, "products");
    assert.equal(await scopedA.countDocuments({}), 1);
    assert.equal((await scopedA.findOne({ productKey: "shared-sku" })).title, "A private product");
    assert.equal(await scopedA.findOne({ title: "B private product" }), null);
    const aggregatedA = await scopedA.aggregate([{ $project: { title: 1 } }]).toArray();
    assert.equal(aggregatedA.length, 1);
    assert.equal(aggregatedA[0].title, "A private product");
    await scopedA.updateOne({ productKey: "shared-sku" }, { $set: { title: "A updated" } });
    assert.equal(await db.collection("products").findOne({ tenantId: tenantB, title: "B private product" }) !== null, true);
    assert.equal(await db.collection("products").findOne({ tenantId: tenantA, title: "A updated" }) !== null, true);
    await scopedA.deleteOne({ productKey: "shared-sku" });
    assert.equal(await db.collection("products").countDocuments({ tenantId: tenantA }), 0);
    assert.equal(await db.collection("products").countDocuments({ tenantId: tenantB }), 1);
    const scopedB = access.collectionForAccess(b, "products");
    assert.equal((await scopedB.findOne({ productKey: "shared-sku" })).title, "B private product");

    const ordersA = await access.authorizeTenantAccess({ userId: String(userA), tenantId: String(tenantA), permission: "orders:manage" });
    const scopedOrdersA = access.collectionForAccess(ordersA, "orders");
    assert.equal(await scopedOrdersA.countDocuments({}), 1);
    assert.equal(await scopedOrdersA.findOne({ orderNumber: "B-ORDER-1" }), null);
    await scopedOrdersA.updateOne({ orderNumber: "A-ORDER-1" }, { $set: { status: "Processing" } });
    assert.equal(await db.collection("orders").findOne({ tenantId: tenantB, orderNumber: "B-ORDER-1", status: "New" }) !== null, true);

    const customersA = await access.authorizeTenantAccess({ userId: String(userA), tenantId: String(tenantA), permission: "customers:manage" });
    const scopedCustomersA = access.collectionForAccess(customersA, "customers");
    assert.equal(await scopedCustomersA.countDocuments({}), 1);
    assert.equal(await scopedCustomersA.findOne({ customerKey: "B-CUSTOMER-1" }), null);
    await scopedCustomersA.updateOne({ customerKey: "A-CUSTOMER-1" }, { $set: { name: "A updated customer" } });
    assert.equal(await db.collection("customers").findOne({ tenantId: tenantB, customerKey: "B-CUSTOMER-1", name: "B private customer" }) !== null, true);

    assert.throws(() => scopedA.updateMany({}, { $set: { tenantId: tenantB } }), /server-controlled/);
    assert.throws(() => scopedA.deleteMany({ tenantId: tenantB }), /server-controlled/);
  } finally {
    await database.close();
  }
});


test("real MongoDB owner MFA, isolated sessions, replay protection and audit events", { skip: skipReason }, async () => {
  const database = createDatabase({ uri, databaseName: testDatabaseName, log: { info() {}, warn() {}, error() {} } });
  let userId;
  let secondaryUserId;
  try {
    const db = await database.connect();
    await ensureDatabaseSchema(db);
    const { createOwnerSecurityService } = await import("../src/owner/security.js");
    const ownerEmail = "phase7.owner." + new ObjectId().toHexString() + "@example.test";
    const user = {
      _id: new ObjectId(),
      emailNormalized: ownerEmail,
      status: "active",
      emailVerifiedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      schemaVersion: 1
    };
    userId = user._id;
    await db.collection("users").insertOne(user);
    const encryptionKey = Buffer.alloc(32, 31);
    const sessionSecret = "phase-seven-owner-session-secret-is-independent-and-long";
    let clock = new Date(Date.now() + 60_000);
    const owner = createOwnerSecurityService({
      db,
      ownerEmails: [ownerEmail],
      encryptionKey,
      sessionSecret,
      now: () => new Date(clock)
    });

    const enrollment = await owner.beginMfaEnrollment({ userId: String(userId), email: ownerEmail });
    assert.match(enrollment.secret, /^[A-Z2-7]{32}$/);
    assert.match(enrollment.otpauthUrl, /^otpauth:\/\/totp\//);
    const pending = await db.collection("owner_mfa").findOne({ userId });
    assert.equal(pending.state, "pending");
    assert.equal(pending.encryptedSecret.algorithm, "aes-256-gcm");
    assert.equal(pending.secret, undefined);
    assert.notEqual(pending.encryptedSecret.ciphertext, Buffer.from(enrollment.secret).toString("base64"));

    await assert.rejects(
      owner.getMfaStatus({ userId: String(userId), email: "not-owner@example.test" }),
      (error) => error.code === "owner_access_denied" && error.statusCode === 403
    );
    const firstCode = totpForTest(enrollment.secret, clock);
    const invalidEnrollmentCode = firstCode === "999999" ? "000000" : String(Number(firstCode) + 1).padStart(6, "0");
    await assert.rejects(
      owner.confirmMfaEnrollment({ userId: String(userId), email: ownerEmail, code: invalidEnrollmentCode }),
      (error) => error.code === "owner_mfa_invalid_code" && error.statusCode === 401
    );
    assert.deepEqual(await owner.confirmMfaEnrollment({ userId: String(userId), email: ownerEmail, code: firstCode }), { enabled: true });
    assert.equal((await owner.getMfaStatus({ userId: String(userId), email: ownerEmail })).enabled, true);

    await assert.rejects(
      owner.createOwnerSession({ userId: String(userId), email: ownerEmail, code: firstCode }),
      (error) => error.code === "owner_mfa_code_replayed" && error.statusCode === 409
    );
    clock = new Date(clock.getTime() + 30_000);
    const secondCode = totpForTest(enrollment.secret, clock);
    const ownerSession = await owner.createOwnerSession({ userId: String(userId), email: ownerEmail, code: secondCode });
    assert.equal(ownerSession.owner.email, ownerEmail);
    assert.equal(ownerSession.token.length, 43);
    const storedOwnerSession = await db.collection("owner_sessions").findOne({ userId });
    assert.ok(storedOwnerSession.tokenHash);
    assert.equal(storedOwnerSession.tokenHash.includes(ownerSession.token), false);
    assert.deepEqual(
      await owner.findOwnerSession(ownerSession.token),
      { userId: String(userId), email: ownerEmail, expiresAt: ownerSession.expiresAt }
    );
    assert.equal(await owner.findOwnerSession("invalid-owner-token"), null);
    assert.equal(await owner.revokeOwnerSession(ownerSession.token), true);
    assert.equal(await owner.findOwnerSession(ownerSession.token), null);
    assert.equal(await owner.revokeOwnerSession(ownerSession.token), false);

    clock = new Date(clock.getTime() + 30_000);
    const thirdCode = totpForTest(enrollment.secret, clock);
    const expiringSession = await owner.createOwnerSession({ userId: String(userId), email: ownerEmail, code: thirdCode });
    clock = new Date(expiringSession.expiresAt.getTime() + 1);
    assert.equal(await owner.findOwnerSession(expiringSession.token), null);

    assert.equal(await db.collection("audit_logs").countDocuments({ actorId: userId, action: "owner.mfa.enrollment_started" }), 1);
    assert.equal(await db.collection("audit_logs").countDocuments({ actorId: userId, action: "owner.mfa.enabled" }), 1);
    assert.equal(await db.collection("audit_logs").countDocuments({ actorId: userId, action: "owner.session.issued" }), 2);
    assert.equal(await db.collection("audit_logs").countDocuments({ actorId: userId, action: "owner.session.revoked" }), 1);
    const issuedAudit = await db.collection("audit_logs").findOne({ actorId: userId, action: "owner.session.issued", "metadata.targetId": String(storedOwnerSession._id) });
    assert.deepEqual(issuedAudit.metadata, {
      targetType: "owner_session",
      targetId: String(storedOwnerSession._id),
      reason: "owner_verified_totp_login"
    });
    const enabledAudit = await db.collection("audit_logs").findOne({ actorId: userId, action: "owner.mfa.enabled" });
    assert.deepEqual(enabledAudit.metadata, {
      targetType: "owner_account",
      targetId: String(userId),
      reason: "owner_verified_totp_factor"
    });

    const secondaryEmail = "phase7.rate." + new ObjectId().toHexString() + "@example.test";
    const secondaryUser = {
      _id: new ObjectId(),
      emailNormalized: secondaryEmail,
      status: "active",
      emailVerifiedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      schemaVersion: 1
    };
    secondaryUserId = secondaryUser._id;
    await db.collection("users").insertOne(secondaryUser);
    const rateLimitedOwner = createOwnerSecurityService({
      db,
      ownerEmails: [secondaryEmail],
      encryptionKey,
      sessionSecret,
      now: () => new Date(clock)
    });
    const rateEnrollment = await rateLimitedOwner.beginMfaEnrollment({ userId: String(secondaryUserId), email: secondaryEmail });
    const validRateCode = totpForTest(rateEnrollment.secret, clock);
    const invalidRateCode = validRateCode === "000000" ? "000001" : "000000";
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await assert.rejects(
        rateLimitedOwner.confirmMfaEnrollment({ userId: String(secondaryUserId), email: secondaryEmail, code: invalidRateCode }),
        (error) => error.code === "owner_mfa_invalid_code" && error.statusCode === 401
      );
    }
    await assert.rejects(
      rateLimitedOwner.confirmMfaEnrollment({ userId: String(secondaryUserId), email: secondaryEmail, code: validRateCode }),
      (error) => error.code === "owner_mfa_rate_limited" && error.statusCode === 429
    );
    assert.equal(await db.collection("auth_rate_limits").countDocuments({ scope: "owner-mfa" }), 2);

  } finally {
    const db = database.getDb();
    if (db && userId) {
      await db.collection("owner_mfa").deleteMany({ userId });
      await db.collection("owner_sessions").deleteMany({ userId });
      await db.collection("audit_logs").deleteMany({ actorId: userId });
      await db.collection("outbox_events").deleteMany({ actorId: userId });
      await db.collection("users").deleteOne({ _id: userId });
    }
    if (db && secondaryUserId) {
      await db.collection("owner_mfa").deleteMany({ userId: secondaryUserId });
      await db.collection("owner_sessions").deleteMany({ userId: secondaryUserId });
      await db.collection("audit_logs").deleteMany({ actorId: secondaryUserId });
      await db.collection("outbox_events").deleteMany({ actorId: secondaryUserId });
      await db.collection("users").deleteOne({ _id: secondaryUserId });
    }
    await database.close();
  }
});


test("real MongoDB audit, outbox, job leases, idempotency and worker retries", { skip: skipReason }, async () => {
  const database = createDatabase({ uri, databaseName: testDatabaseName, log: { info() {}, warn() {}, error() {} } });
  const actorId = new ObjectId();
  const tenantId = new ObjectId();
  const clock = { value: new Date("2026-12-10T12:00:00.000Z") };
  const now = () => new Date(clock.value);
  try {
    const db = await database.connect();
    await ensureDatabaseSchema(db);

    // Simulate the earlier platform-global indexes and prove the initializer
    // migrates only those known shapes to tenant-scoped unique indexes.
    await db.collection("outbox_events").dropIndex("uq_outbox_tenant_dedupe_key");
    await db.collection("outbox_events").createIndex(
      { dedupeKey: 1 },
      { name: "uq_outbox_dedupe_key", unique: true, partialFilterExpression: { dedupeKey: { $type: "string" } } }
    );
    await db.collection("background_jobs").dropIndex("uq_background_jobs_tenant_type_idempotency");
    await db.collection("background_jobs").createIndex(
      { jobType: 1, idempotencyKey: 1 },
      { name: "uq_background_jobs_type_idempotency", unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } } }
    );
    await ensureDatabaseSchema(db);
    const outboxIndexNames = (await db.collection("outbox_events").listIndexes().toArray()).map((index) => index.name);
    const jobIndexNames = (await db.collection("background_jobs").listIndexes().toArray()).map((index) => index.name);
    assert.ok(outboxIndexNames.includes("uq_outbox_tenant_dedupe_key"));
    assert.ok(!outboxIndexNames.includes("uq_outbox_dedupe_key"));
    assert.ok(jobIndexNames.includes("uq_background_jobs_tenant_type_idempotency"));
    assert.ok(!jobIndexNames.includes("uq_background_jobs_type_idempotency"));

    const audit = createAuditService({ db, now });
    const queue = createJobQueue({ db, now, leaseMs: 5_000 });

    await audit.append({
      actorType: "user",
      actorId,
      tenantId,
      action: "tenant.audit_test",
      metadata: { source: "integration", count: 1 }
    });
    const storedAudit = await db.collection("audit_logs").findOne({ actorId, action: "tenant.audit_test" });
    assert.equal(storedAudit.actorType, "user");
    assert.equal(storedAudit.metadata.source, "integration");
    await assert.rejects(
      audit.append({ actorType: "user", actorId, action: "auth.audit_test", metadata: { email: "private@example.test" } }),
      /prohibited field/
    );

    const eventKey = "phase8-event-shared-key";
    const event = await audit.recordEvent({
      eventType: "tenant.audit_test",
      tenantId,
      actorId,
      payload: { source: "integration" },
      dedupeKey: eventKey
    });
    const duplicateEvent = await audit.recordEvent({
      eventType: "tenant.audit_test",
      tenantId,
      actorId,
      payload: { source: "integration" },
      dedupeKey: eventKey
    });
    const otherTenantEvent = await audit.recordEvent({
      eventType: "tenant.audit_test",
      tenantId: new ObjectId(),
      actorId,
      payload: { source: "other-tenant" },
      dedupeKey: eventKey,
      availableAt: new Date(clock.value.getTime() + 60_000)
    });
    assert.equal(event.duplicate, false);
    assert.equal(duplicateEvent.duplicate, true);
    assert.equal(otherTenantEvent.duplicate, false);
    assert.notEqual(otherTenantEvent.eventId, event.eventId);
    assert.equal(await db.collection("outbox_events").countDocuments({ dedupeKey: eventKey }), 2);
    let delivered = 0;
    const outboxWorker = createOutboxWorker({
      db,
      workerId: "phase8-outbox-worker",
      handlers: { "tenant.audit_test": async (payload) => { assert.equal(payload.source, "integration"); delivered += 1; } },
      log: { info() {}, warn() {} },
      now,
      leaseMs: 5_000
    });
    assert.equal(await outboxWorker.runOne(), true);
    assert.equal(delivered, 1);
    assert.equal((await db.collection("outbox_events").findOne({ eventId: event.eventId })).state, "delivered");

    let deliveryAttempts = 0;
    const retryEvent = await audit.recordEvent({
      eventType: "tenant.audit_retry",
      payload: { source: "retry-test" },
      dedupeKey: "phase8-outbox-retry-" + tenantId.toHexString()
    });
    const retryWorker = createOutboxWorker({
      db,
      workerId: "phase8-outbox-retry-worker",
      handlers: { "tenant.audit_retry": async () => {
        deliveryAttempts += 1;
        if (deliveryAttempts === 1) throw Object.assign(new Error("transient"), { code: "temporary_delivery_failure" });
      } },
      log: { info() {}, warn() {} },
      now,
      leaseMs: 5_000
    });
    assert.equal(await retryWorker.runOne(), true);
    const pendingRetry = await db.collection("outbox_events").findOne({ eventId: retryEvent.eventId });
    assert.equal(pendingRetry.state, "pending");
    assert.equal(await db.collection("audit_logs").countDocuments({
      tenantId: { $exists: false }, action: "outbox_event.retry_scheduled", "metadata.eventType": "tenant.audit_retry"
    }), 1);
    clock.value = new Date(pendingRetry.availableAt.getTime() + 1);
    assert.equal(await retryWorker.runOne(), true);
    assert.equal(deliveryAttempts, 2);
    assert.equal((await db.collection("outbox_events").findOne({ eventId: retryEvent.eventId })).state, "delivered");

    const exhaustedOutbox = await audit.recordEvent({
      eventType: "tenant.audit_lease_exhausted",
      payload: { source: "lease-test" },
      dedupeKey: "phase8-outbox-exhausted-" + tenantId.toHexString()
    });
    await db.collection("outbox_events").updateOne(
      { eventId: exhaustedOutbox.eventId },
      {
        $set: {
          state: "processing",
          attempts: 1,
          maxAttempts: 1,
          leaseOwner: "phase8-crashed-outbox-worker",
          leaseToken: "expired-test-lease",
          leaseUntil: new Date(clock.value.getTime() - 1)
        }
      }
    );
    const leaseReaper = createOutboxWorker({
      db,
      workerId: "phase8-outbox-lease-reaper",
      handlers: { "tenant.audit_lease_exhausted": async () => { throw new Error("must not run"); } },
      log: { info() {}, warn() {} },
      now,
      leaseMs: 5_000
    });
    assert.equal(await leaseReaper.runOne(), false);
    assert.equal((await db.collection("outbox_events").findOne({ eventId: exhaustedOutbox.eventId })).state, "dead");
    assert.equal(await db.collection("audit_logs").countDocuments({
      tenantId: { $exists: false }, action: "outbox_event.dead", "metadata.errorCode": "outbox_lease_exhausted"
    }), 1);

    const key = "phase8-job-" + tenantId.toHexString();
    const enqueued = await queue.enqueue({
      jobType: "test.integration",
      tenantId,
      payload: { source: "integration", sequence: 1 },
      idempotencyKey: key
    });
    const duplicateJob = await queue.enqueue({
      jobType: "test.integration",
      tenantId,
      payload: { source: "integration", sequence: 1 },
      idempotencyKey: key
    });
    const otherTenantJob = await queue.enqueue({
      jobType: "test.integration",
      tenantId: new ObjectId(),
      payload: { source: "other-tenant", sequence: 1 },
      idempotencyKey: key,
      runAt: new Date(clock.value.getTime() + 60_000)
    });
    assert.equal(enqueued.duplicate, false);
    assert.equal(duplicateJob.duplicate, true);
    assert.equal(otherTenantJob.duplicate, false);
    assert.notEqual(otherTenantJob.id, enqueued.id);

    const [claimA, claimB] = await Promise.all([
      queue.claimNext({ workerId: "phase8-worker-a" }),
      queue.claimNext({ workerId: "phase8-worker-b" })
    ]);
    const firstClaim = claimA ?? claimB;
    assert.ok(firstClaim);
    assert.equal(Boolean(claimA) && Boolean(claimB), false);
    assert.equal(await queue.heartbeat({ jobId: firstClaim._id, leaseToken: firstClaim.leaseToken }), true);
    await assert.rejects(
      queue.complete({ jobId: firstClaim._id, leaseToken: "wrong-lease-token" }),
      (error) => error instanceof JobLeaseError
    );
    const retry = await queue.fail({
      jobId: firstClaim._id,
      leaseToken: firstClaim.leaseToken,
      error: { code: "temporary_provider_failure" },
      retryable: true
    });
    assert.equal(retry.state, "queued");
    clock.value = new Date(retry.retryAt.getTime() + 1);
    const secondClaim = await queue.claimNext({ workerId: "phase8-worker-c" });
    assert.equal(String(secondClaim._id), String(firstClaim._id));
    assert.equal(secondClaim.attempts, 2);
    const terminal = await queue.fail({
      jobId: secondClaim._id,
      leaseToken: secondClaim.leaseToken,
      error: { code: "permanent_provider_failure" },
      retryable: false
    });
    assert.equal(terminal.state, "dead");
    assert.equal(await queue.claimNext({ workerId: "phase8-worker-d" }), null);
    assert.equal(await db.collection("audit_logs").countDocuments({
      tenantId, action: "background_job.retry_scheduled"
    }), 1);
    assert.equal(await db.collection("audit_logs").countDocuments({
      tenantId, action: "background_job.dead"
    }), 1);
    assert.equal(await db.collection("outbox_events").countDocuments({
      tenantId, eventType: "background_job.retry_scheduled"
    }), 1);
    assert.equal(await db.collection("outbox_events").countDocuments({
      tenantId, eventType: "background_job.dead"
    }), 1);

    const leaseJob = await queue.enqueue({
      jobType: "test.lease",
      payload: { source: "lease-test" },
      idempotencyKey: "phase8-lease-" + tenantId.toHexString()
    });
    const expiredLease = await queue.claimNext({ workerId: "phase8-worker-old" });
    assert.equal(String(expiredLease._id), leaseJob.id);
    clock.value = new Date(clock.value.getTime() + 5_001);
    const reclaimed = await queue.claimNext({ workerId: "phase8-worker-new" });
    assert.equal(String(reclaimed._id), leaseJob.id);
    await assert.rejects(
      queue.complete({ jobId: reclaimed._id, leaseToken: expiredLease.leaseToken }),
      (error) => error instanceof JobLeaseError
    );
    await queue.complete({ jobId: reclaimed._id, leaseToken: reclaimed.leaseToken });

    // A worker crash on the final allowed attempt must become an observable,
    // transactionally audited dead-letter transition when its lease expires.
    const exhaustedJob = await queue.enqueue({
      jobType: "test.exhausted",
      tenantId,
      payload: { source: "lease-exhaustion-test" },
      idempotencyKey: "phase8-exhausted-" + tenantId.toHexString(),
      maxAttempts: 1
    });
    const finalAttempt = await queue.claimNext({ workerId: "phase8-worker-crashed" });
    assert.equal(String(finalAttempt._id), exhaustedJob.id);
    clock.value = new Date(clock.value.getTime() + 5_001);
    assert.equal(await queue.claimNext({ workerId: "phase8-worker-reaper" }), null);
    const exhaustedRecord = await db.collection("background_jobs").findOne({ _id: new ObjectId(exhaustedJob.id) });
    assert.equal(exhaustedRecord.state, "dead");
    assert.equal(exhaustedRecord.lastErrorCode, "job_lease_exhausted");
    assert.equal(await db.collection("audit_logs").countDocuments({
      tenantId, action: "background_job.dead", "metadata.errorCode": "job_lease_exhausted"
    }), 1);
    assert.equal(await db.collection("outbox_events").countDocuments({
      tenantId, eventType: "background_job.dead", "payload.errorCode": "job_lease_exhausted"
    }), 1);

    let handled = 0;
    await queue.enqueue({
      jobType: "test.worker",
      payload: { source: "worker-test" },
      idempotencyKey: "phase8-worker-" + tenantId.toHexString()
    });
    const worker = createJobWorker({
      queue,
      workerId: "phase8-worker-test",
      handlers: { "test.worker": async (payload) => { assert.equal(payload.source, "worker-test"); handled += 1; } },
      log: { info() {}, warn() {}, error() {} }
    });
    assert.equal(await worker.runOne(), true);
    assert.equal(handled, 1);
    assert.equal(await db.collection("background_jobs").countDocuments({ jobType: "test.worker", state: "succeeded" }), 1);
    assert.equal(await db.collection("audit_logs").countDocuments({
      tenantId: { $exists: false }, action: "background_job.succeeded", "metadata.jobType": "test.worker"
    }), 1);
    assert.equal(await db.collection("outbox_events").countDocuments({
      tenantId: { $exists: false }, eventType: "background_job.succeeded", "payload.jobType": "test.worker"
    }), 1);
    assert.equal(await db.collection("background_jobs").countDocuments({ _id: new ObjectId(enqueued.id), state: "dead" }), 1);
  } finally {
    const db = database.getDb();
    if (db) {
      await db.collection("audit_logs").deleteMany({ actorId });
      await db.collection("audit_logs").deleteMany({ tenantId, action: /^background_job\./ });
      await db.collection("audit_logs").deleteMany({ "metadata.jobType": { $regex: "^test\\." } });
      await db.collection("audit_logs").deleteMany({ "metadata.eventType": { $in: ["tenant.audit_retry", "tenant.audit_lease_exhausted"] } });
      await db.collection("outbox_events").deleteMany({ actorId });
      await db.collection("outbox_events").deleteMany({ dedupeKey: { $regex: "^phase8-" } });
      await db.collection("background_jobs").deleteMany({ tenantId });
      await db.collection("background_jobs").deleteMany({ idempotencyKey: { $regex: "^phase8-" } });
    }
    await database.close();
  }
});


test("real MongoDB retention lifecycle, legal holds, resumable purge and backup verification", { skip: skipReason }, async () => {
  const database = createDatabase({ uri, databaseName: testDatabaseName, log: { info() {}, warn() {}, error() {} } });
  const tenantId = new ObjectId();
  const renewalTenantId = new ObjectId();
  let blockedTenantId;
  const lifecycleKey = "phase9-lifecycle-" + tenantId.toHexString();
  const renewalKey = "phase9-renewal-" + renewalTenantId.toHexString();
  const backupRef = "phase9-backup-" + tenantId.toHexString();
  const at = new Date("2026-12-10T12:00:00.000Z");
  let db;
  try {
    db = await database.connect();
    await ensureDatabaseSchema(db);
    const now = () => new Date(at);
    await db.collection("tenants").insertMany([
      { _id: tenantId, slug: "phase9-retention-" + tenantId.toHexString(), status: "active", createdAt: at, updatedAt: at, schemaVersion: 1 },
      { _id: renewalTenantId, slug: "phase9-renewal-" + renewalTenantId.toHexString(), status: "active", createdAt: at, updatedAt: at, schemaVersion: 1 }
    ]);
    const deletionTombstones = new Map();
    const legalHoldMarkers = new Map();
    const tombstoneStore = {
      write: async (entry) => {
        deletionTombstones.set(entry.tenantId + ":" + entry.lifecycleKey, entry);
        return { recorded: true };
      },
      list: async () => [...deletionTombstones.values()],
      listLegalHolds: async () => [...legalHoldMarkers.values()].filter((entry) => entry.state === "active"),
      listLegalHoldMarkers: async () => [...legalHoldMarkers.values()],
      writeLegalHold: async (entry) => {
        legalHoldMarkers.set(entry.tenantId, { ...entry, state: "active" });
        return { recorded: true };
      },
      removeLegalHold: async ({ tenantId, lifecycleKey, releasedAt = new Date() }) => {
        const existing = legalHoldMarkers.get(tenantId);
        if (!existing || existing.lifecycleKey !== lifecycleKey) return { alreadyAbsent: true };
        legalHoldMarkers.set(tenantId, { ...existing, state: "released", releasedAt });
        return { released: true };
      }
    };
    const retention = createRetentionService({
      db, now, batchSize: 1,
      deleteMediaObjects: async ({ objectKeys }) => ({ deletedObjectKeys: objectKeys }),
      tombstoneStore
    });
    const graceEndsAt = new Date(at.getTime() - 1);
    const subscriptionExpiresAt = new Date(graceEndsAt.getTime() - 7 * 24 * 60 * 60 * 1000);
    await db.collection("subscriptions").insertMany([
      { tenantId, status: "expired", expiresAt: subscriptionExpiresAt, createdAt: at, updatedAt: at, schemaVersion: 1 },
      { tenantId: renewalTenantId, status: "expired", expiresAt: subscriptionExpiresAt, createdAt: at, updatedAt: at, schemaVersion: 1 }
    ]);
    await assert.rejects(
      retention.createSuspensionCase({ tenantId: String(tenantId), lifecycleKey, graceEndsAt: new Date(at.getTime() + 1), at }),
      /tenant_grace_period_not_finished/
    );
    await assert.rejects(
      retention.createSuspensionCase({ tenantId: String(tenantId), lifecycleKey, graceEndsAt: new Date(graceEndsAt.getTime() + 1), at }),
      /tenant_grace_boundary_mismatch/
    );
    const created = await retention.createSuspensionCase({ tenantId: String(tenantId), lifecycleKey, graceEndsAt, at });
    assert.equal(created.state, "retaining");
    assert.equal(created.retentionEndsAt.getTime(), at.getTime() + 30 * 24 * 60 * 60 * 1000);
    assert.equal(created.backupRetentionEndsAt.getTime(), at.getTime() + 60 * 24 * 60 * 60 * 1000);
    assert.equal((await db.collection("tenants").findOne({ _id: tenantId })).status, "suspended");
    assert.equal((await retention.createSuspensionCase({ tenantId: String(tenantId), lifecycleKey, graceEndsAt, at })).duplicate, true);

    const retentionEnd = created.retentionEndsAt;
    await db.collection("products").insertMany([
      { tenantId, productKey: "phase9-delete-me-1", title: "Delete me 1", createdAt: at, updatedAt: at, schemaVersion: 1 },
      { tenantId, productKey: "phase9-delete-me-2", title: "Delete me 2", createdAt: at, updatedAt: at, schemaVersion: 1 },
      { tenantId: renewalTenantId, productKey: "phase9-other-tenant", title: "Keep other tenant", createdAt: at, updatedAt: at, schemaVersion: 1 }
    ]);
    await db.collection("customers").insertOne({ tenantId, customerKey: "phase9-customer", createdAt: at, updatedAt: at, schemaVersion: 1 });
    await db.collection("orders").insertOne({ tenantId, orderNumber: "PHASE9-KEEP", status: "completed", totalMinor: 1000, createdAt: at, updatedAt: at, schemaVersion: 1 });
    await db.collection("payment_records").insertMany([
      { tenantId, paymentReference: "PHASE9-KEEP", status: "verified", amountMinor: 1000, legalRetentionRequired: true, legalRetentionReasonCode: "accounting_retention", payerEmail: "private@example.test", createdAt: at, updatedAt: at, schemaVersion: 1 },
      { tenantId, paymentReference: "PHASE9-DELETE", status: "rejected", amountMinor: 0, legalRetentionRequired: false, createdAt: at, updatedAt: at, schemaVersion: 1 }
    ]);
    await db.collection("media_assets").insertOne({ tenantId, objectKey: "phase9-delete-media", derivedObjectKeys: ["phase9-delete-thumbnail"], mimeType: "image/jpeg", bytes: 100, createdAt: at, updatedAt: at, schemaVersion: 1 });

    const purgeAt = new Date(retentionEnd.getTime() + 1);
    await assert.rejects(retention.purgeBatch({ tenantId: String(tenantId), lifecycleKey, at: new Date(retentionEnd.getTime() - 1) }), /tenant_retention_period_active/);
    await retention.placeLegalHold({ tenantId: String(tenantId), lifecycleKey, held: true, reasonCode: "legal_review", at: purgeAt });
    await assert.rejects(retention.purgeBatch({ tenantId: String(tenantId), lifecycleKey, at: purgeAt }), /legal_hold_blocks_deletion/);
    await retention.placeLegalHold({ tenantId: String(tenantId), lifecycleKey, held: false, reasonCode: "review_complete", at: purgeAt });

    let result;
    let maximumBatchDelete = 0;
    const concurrentBatches = await Promise.all([
      retention.purgeBatch({ tenantId: String(tenantId), lifecycleKey, at: purgeAt }),
      retention.purgeBatch({ tenantId: String(tenantId), lifecycleKey, at: purgeAt })
    ]);
    for (const batch of concurrentBatches) maximumBatchDelete = Math.max(maximumBatchDelete, batch.deletedCount ?? 0);
    for (let i = 0; i < 40; i += 1) {
      result = await retention.purgeBatch({ tenantId: String(tenantId), lifecycleKey, at: purgeAt });
      maximumBatchDelete = Math.max(maximumBatchDelete, result.deletedCount);
      if (result.completed) break;
    }
    assert.equal(result.completed, true);
    assert.ok(maximumBatchDelete <= 1);
    assert.equal((await db.collection("tenants").findOne({ _id: tenantId })).status, "deleted");
    assert.equal(await db.collection("products").countDocuments({ tenantId }), 0);
    assert.equal(await db.collection("products").countDocuments({ tenantId: renewalTenantId }), 1);
    assert.equal(await db.collection("customers").countDocuments({ tenantId }), 0);
    assert.equal(await db.collection("orders").countDocuments({ tenantId }), 0);
    assert.equal(await db.collection("media_assets").countDocuments({ tenantId }), 0);
    assert.equal(await db.collection("payment_records").countDocuments({ tenantId }), 1);
    const retainedPayment = await db.collection("payment_records").findOne({ tenantId });
    assert.equal(retainedPayment.paymentReference, "PHASE9-KEEP");
    assert.equal(retainedPayment.legalRetentionRequired, true);
    assert.equal(retainedPayment.payerEmail, undefined);
    assert.equal(retainedPayment.customerId, undefined);
    const completedCase = await db.collection("retention_cases").findOne({ tenantId, lifecycleKey });
    assert.equal(completedCase.backupRetentionEndsAt.getTime(), purgeAt.getTime() + 30 * 24 * 60 * 60 * 1000);
    assert.equal(deletionTombstones.has(String(tenantId) + ":" + lifecycleKey), true);
    assert.equal(completedCase.restoreGeneration, 0);
    const firstCompletionEvents = await db.collection("outbox_events").find({
      tenantId, eventType: "tenant.retention.completed"
    }).toArray();
    assert.equal(firstCompletionEvents.length, 1);
    assert.equal(firstCompletionEvents[0].dedupeKey, "retention-complete:" + createHash("sha256").update(lifecycleKey).digest("hex") + ":0");

    // Simulate restoring a pre-deletion snapshot: the external tombstone must
    // force the tenant back through the deletion lifecycle before it can be active.
    await db.collection("tenants").updateOne({ _id: tenantId }, { $set: { status: "active" } });
    await db.collection("products").insertOne({
      tenantId, productKey: "phase9-restored-stale-product", title: "Must be purged after restore",
      createdAt: at, updatedAt: at, schemaVersion: 1
    });
    const reconciliationAt = new Date(purgeAt.getTime() + 1_000);
    const reconciled = await retention.reconcileRestoredTenants({ at: reconciliationAt, maxBatchesPerTenant: 100 });
    assert.equal(reconciled.reconciled, 1);
    assert.equal(await db.collection("products").countDocuments({ tenantId }), 0);
    assert.equal((await db.collection("tenants").findOne({ _id: tenantId })).status, "deleted");
    const restoredCompletedCase = await db.collection("retention_cases").findOne({ tenantId, lifecycleKey });
    assert.equal(restoredCompletedCase.state, "deleted");
    assert.equal(restoredCompletedCase.restoreGeneration, 1);
    assert.ok(await db.collection("audit_logs").findOne({ tenantId, action: "tenant.retention.completed" }));
    const completionEventsAfterRestore = await db.collection("outbox_events").find({
      tenantId, eventType: "tenant.retention.completed"
    }).sort({ dedupeKey: 1 }).toArray();
    assert.deepEqual(completionEventsAfterRestore.map((event) => event.dedupeKey), [
      "retention-complete:" + createHash("sha256").update(lifecycleKey).digest("hex") + ":0",
      "retention-complete:" + createHash("sha256").update(lifecycleKey).digest("hex") + ":1"
    ]);

    blockedTenantId = new ObjectId();
    const blockedLifecycleKey = "phase9-media-blocked-" + blockedTenantId.toHexString();
    await db.collection("tenants").insertOne({
      _id: blockedTenantId, slug: "phase9-media-blocked-" + blockedTenantId.toHexString(),
      status: "active", createdAt: at, updatedAt: at, schemaVersion: 1
    });
    await assert.rejects(
      retention.createSuspensionCase({ tenantId: String(blockedTenantId), lifecycleKey: blockedLifecycleKey, graceEndsAt, at }),
      /tenant_subscription_record_required/
    );
    await db.collection("subscriptions").insertOne({
      tenantId: blockedTenantId, status: "active", expiresAt: new Date(at.getTime() + 24 * 60 * 60 * 1000),
      createdAt: at, updatedAt: at, schemaVersion: 1
    });
    await assert.rejects(
      retention.createSuspensionCase({ tenantId: String(blockedTenantId), lifecycleKey: blockedLifecycleKey, graceEndsAt, at }),
      /tenant_subscription_still_active/
    );
    await db.collection("subscriptions").updateOne(
      { tenantId: blockedTenantId },
      { $set: { status: "expired", expiresAt: subscriptionExpiresAt, updatedAt: at } }
    );
    await db.collection("media_assets").insertOne({
      tenantId: blockedTenantId, objectKey: "phase9-no-delete-adapter",
      mimeType: "image/jpeg", bytes: 10, createdAt: at, updatedAt: at, schemaVersion: 1
    });
    await retention.createSuspensionCase({
      tenantId: String(blockedTenantId), lifecycleKey: blockedLifecycleKey, graceEndsAt, at
    });
    const blockedRetention = createRetentionService({ db, now, batchSize: 1, tombstoneStore });
    let mediaAdapterBlocked = false;
    for (let i = 0; i < 40; i += 1) {
      try {
        await blockedRetention.purgeBatch({ tenantId: String(blockedTenantId), lifecycleKey: blockedLifecycleKey, at: purgeAt });
      } catch (error) {
        if (error.message === "media_deletion_adapter_required") { mediaAdapterBlocked = true; break; }
        throw error;
      }
    }
    assert.equal(mediaAdapterBlocked, true);
    assert.equal((await db.collection("tenants").findOne({ _id: blockedTenantId })).status, "suspended");
    assert.equal(await db.collection("media_assets").countDocuments({ tenantId: blockedTenantId }), 1);

    const renewal = await retention.createSuspensionCase({ tenantId: String(renewalTenantId), lifecycleKey: renewalKey, graceEndsAt, at });
    assert.equal(renewal.state, "retaining");
    const renewalSubscription = await db.collection("subscriptions").findOne({ tenantId: renewalTenantId });
    const renewedAt = new Date(at.getTime() + 1_000);
    await db.collection("subscriptions").updateOne(
      { _id: renewalSubscription._id, tenantId: renewalTenantId },
      { $set: {
        status: "active",
        renewedAt,
        expiresAt: new Date(renewedAt.getTime() + 31 * DAY_MS),
        updatedAt: renewedAt
      } }
    );
    assert.deepEqual(await retention.cancelForRenewal({
      tenantId: String(renewalTenantId),
      lifecycleKey: renewalKey,
      renewalSubscriptionId: renewalSubscription._id,
      reasonCode: "subscription_renewed",
      at: renewedAt
    }), { state: "cancelled" });
    assert.equal((await db.collection("tenants").findOne({ _id: renewalTenantId })).status, "active");

    const backup = createBackupService({
      db, now,
      verifyBackup: async ({ backupRef: sourceBackupRef }) => ({
        exists: true, checksum: sourceBackupRef === backupRef ? "a".repeat(64) : "c".repeat(64)
      }),
      verifyRestore: async ({ backupRef: sourceBackupRef, targetDatabaseName }) => ({
        passed: true, sourceBackupRef, targetDatabaseName, collectionCount: 3, integrityDigest: "b".repeat(64)
      }),
      deleteProviderBackup: async () => ({ deleted: true }),
      listLegalHolds: async () => []
    });
    const expiresAt = new Date(at.getTime() + 30 * 24 * 60 * 60 * 1000);
    const backupInput = {
      provider: "logical-archive",
      backupRef,
      databaseName: testDatabaseName,
      tenantIdsIncluded: [tenantId],
      collectionCounts: { tenants: 1 },
      indexNames: { tenants: ["_id_"] },
      collectionDigests: { tenants: "d".repeat(64) },
      createdAt: at,
      expiresAt
    };
    assert.equal((await backup.register(backupInput)).duplicate, false);
    assert.equal((await backup.register(backupInput)).duplicate, true);
    await assert.rejects(backup.register({ ...backupInput, backupRef: backupRef + "-too-long", expiresAt: new Date(at.getTime() + 31 * 24 * 60 * 60 * 1000) }), /not exceed 30 days/);
    await assert.rejects(backup.confirmProviderBackup({ backupRef, checksum: "bad", at }), /SHA-256/);
    assert.deepEqual(await backup.confirmProviderBackup({ backupRef, checksum: "a".repeat(64), at }), { state: "provider_confirmed", duplicate: false });
    await assert.rejects(backup.recordRestoreVerification({ backupRef, restoreCheckId: "phase9-restore-check", isolatedDatabaseName: testDatabaseName, at }), /isolated_database/);
    assert.deepEqual(await backup.recordRestoreVerification({ backupRef, restoreCheckId: "phase9-restore-check", isolatedDatabaseName: "phase9_restore_sandbox", at }), { state: "restore_verified" });

    await db.collection("retention_cases").updateOne({ tenantId: renewalTenantId, lifecycleKey: renewalKey }, { $set: { legalHold: true, state: "retaining" } });
    await assert.rejects(backup.markExpiryEligible({ backupRef, at: expiresAt }), /backup_retention_window_active/);
    const backupRetentionElapsedAt = new Date(restoredCompletedCase.backupRetentionEndsAt.getTime() + 1);
    assert.deepEqual(await backup.markExpiryEligible({ backupRef, at: backupRetentionElapsedAt }), { state: "expiry_eligible", duplicate: false });
    assert.deepEqual(await backup.deleteExpiredBackup({ backupRef, at: backupRetentionElapsedAt }), { state: "deleted", duplicate: false });
    assert.deepEqual(await backup.deleteExpiredBackup({ backupRef, at: backupRetentionElapsedAt }), { state: "deleted", duplicate: true });

    const heldBackupRef = "phase9-held-backup-" + renewalTenantId.toHexString();
    const heldBackupInput = { ...backupInput, backupRef: heldBackupRef, tenantIdsIncluded: [renewalTenantId] };
    await backup.register(heldBackupInput);
    await backup.confirmProviderBackup({ backupRef: heldBackupRef, checksum: "c".repeat(64), at });
    await assert.rejects(backup.markExpiryEligible({ backupRef: heldBackupRef, at: expiresAt }), /legal_hold_blocks_backup_expiry/);
    await db.collection("retention_cases").updateOne({ tenantId: renewalTenantId, lifecycleKey: renewalKey }, { $set: { legalHold: false, state: "cancelled" } });
    assert.deepEqual(await backup.markExpiryEligible({ backupRef: heldBackupRef, at: expiresAt }), { state: "expiry_eligible", duplicate: false });
    assert.deepEqual(await backup.deleteExpiredBackup({ backupRef: heldBackupRef, at: expiresAt }), { state: "deleted", duplicate: false });
  } finally {
    if (db) {
      await db.collection("retention_cases").deleteMany({ tenantId: { $in: [tenantId, renewalTenantId, ...(blockedTenantId ? [blockedTenantId] : [])] } });
      await db.collection("backup_manifests").deleteMany({ backupRef: { $in: [backupRef, "phase9-held-backup-" + renewalTenantId.toHexString()] } });
      await db.collection("audit_logs").deleteMany({ "metadata.backupRef": { $in: [backupRef, "phase9-held-backup-" + renewalTenantId.toHexString()] } });
      await db.collection("tenants").deleteMany({ _id: { $in: [tenantId, renewalTenantId, ...(blockedTenantId ? [blockedTenantId] : [])] } });
      for (const name of ["products", "categories", "inventory", "stock_movements", "customers", "integrations", "sync_jobs", "theme_configs", "store_settings", "stores", "memberships", "orders", "subscriptions", "payment_records", "media_assets", "audit_logs", "outbox_events", "background_jobs"]) {
        await db.collection(name).deleteMany({ tenantId: { $in: [tenantId, renewalTenantId, ...(blockedTenantId ? [blockedTenantId] : [])] } });
      }
    }
    await database.close();
  }
});
