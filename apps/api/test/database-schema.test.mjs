import test from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import { createDatabase } from "../src/database/client.js";
import { collectionNames, ensureDatabaseSchema, indexDefinitions } from "../src/database/schema.js";
import { createAuthService, AuthError } from "../src/auth/service.js";
import { createTenantService, TenantError } from "../src/tenants/service.js";

const uri = process.env.MONGODB_TEST_URI;
const skipReason = uri ? false : "MONGODB_TEST_URI is not configured; real MongoDB integration test not run";

test("real MongoDB schema, indexes, validation and unique constraints", { skip: skipReason }, async () => {
  const databaseName = "strong_think_mastermind_test";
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
    await assert.rejects(
      tenantService.getTenantForUser({ ownerUserId: String(ownerA), tenantId: otherTenant.id }),
      (error) => error?.code === "tenant_not_found" && error?.statusCode === 404
    );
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
    assert.equal(await auth.findActiveSession(verified.sessionToken), null);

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
