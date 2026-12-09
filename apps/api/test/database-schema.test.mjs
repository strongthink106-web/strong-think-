import test from "node:test";
import assert from "node:assert/strict";
import { MongoClient } from "mongodb";
import { createDatabase } from "../src/database/client.js";
import { collectionNames, ensureDatabaseSchema } from "../src/database/schema.js";

const uri = process.env.MONGODB_TEST_URI;
const skipReason = uri ? false : "MONGODB_TEST_URI is not configured; real MongoDB integration test not run";

test("real MongoDB schema, indexes, validation and unique constraints", { skip: skipReason }, async () => {
  const databaseName = `st_mastermind_test_${process.env.GITHUB_RUN_ID ?? "local"}_${process.pid}`;
  const database = createDatabase({
    uri,
    databaseName,
    log: { info() {}, warn() {}, error() {} }
  });

  let client;
  try {
    const db = await database.connect();
    const setup = await ensureDatabaseSchema(db);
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

    const userIndexes = await db.collection("users").listIndexes().toArray();
    assert.ok(userIndexes.some((index) => index.name === "uq_users_email_normalized" && index.unique));

    const repeated = await ensureDatabaseSchema(db);
    assert.equal(repeated.collections, collectionNames.length);
    assert.equal(repeated.createdCollections, 0);
    assert.equal(repeated.createdIndexes, 0);
  } finally {
    // Only drop the uniquely named integration-test database created by this test.
    client = new MongoClient(uri);
    await client.connect();
    await client.db(databaseName).dropDatabase();
    await client.close();
    await database.close();
  }
});

test("database client reports unavailable when no URI is configured", async () => {
  const database = createDatabase({ uri: "", databaseName: "unused", log: { info() {}, warn() {}, error() {} } });
  assert.deepEqual(await database.readiness(), { database: "unavailable" });
  await assert.rejects(database.connect(), /MONGODB_URI is not configured/);
});
