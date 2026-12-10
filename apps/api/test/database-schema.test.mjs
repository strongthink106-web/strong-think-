import test from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import { createDatabase } from "../src/database/client.js";
import { collectionNames, ensureDatabaseSchema, indexDefinitions } from "../src/database/schema.js";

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
