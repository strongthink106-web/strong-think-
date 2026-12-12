import test from "node:test";
import assert from "node:assert/strict";
import { createDatabase } from "../src/database/client.js";

test("database readiness recovers after a transient ping failure without losing schema state", async () => {
  let pingCount = 0;
  const fakeDatabase = {
    async command() {
      pingCount += 1;
      if (pingCount === 2) throw new Error("temporary_network_failure");
      return { ok: 1 };
    }
  };
  const fakeClient = {
    async connect() {},
    db() { return fakeDatabase; },
    async close() {}
  };
  const database = createDatabase({
    uri: "mongodb://virtual.invalid/strong_think_test",
    databaseName: "strong_think_test",
    log: { info() {} },
    mongoClientFactory: () => fakeClient
  });

  await database.connect();
  database.markSchemaReady();
  assert.deepEqual(await database.readiness(), { database: "unavailable" });
  assert.deepEqual(await database.readiness(), { database: "ok" });
  assert.equal(pingCount, 3, "readiness must retry the existing driver's ping after a transient failure");
});
