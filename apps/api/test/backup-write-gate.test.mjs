import test from "node:test";
import assert from "node:assert/strict";
import { createDatabaseWriteGate } from "../src/backup/write-gate.js";

function createLockDb(initial = null) {
  let record = initial ? structuredClone(initial) : null;
  const matches = (document, filter) => Object.entries(filter).every(([key, expected]) => {
    if (key === "$or") return expected.some((clause) => matches(document, clause));
    if (expected && typeof expected === "object") {
      if ("$gte" in expected) return document[key] >= expected.$gte;
      if ("$gt" in expected) return document[key] > expected.$gt;
      if ("$lte" in expected) return document[key] <= expected.$lte;
      if ("$exists" in expected) return (document[key] !== undefined) === expected.$exists;
      return false;
    }
    return document[key] === expected;
  });
  const collection = {
    async updateOne(filter, update, options = {}) {
      if (!record && options.upsert) {
        record = { _id: filter._id };
        Object.assign(record, update.$setOnInsert ?? {});
      }
      if (!record || !matches(record, filter)) return { matchedCount: 0, modifiedCount: 0 };
      const before = structuredClone(record);
      for (const [key, amount] of Object.entries(update.$inc ?? {})) record[key] = (record[key] ?? 0) + amount;
      Object.assign(record, update.$set ?? {});
      for (const key of Object.keys(update.$unset ?? {})) delete record[key];
      return { matchedCount: 1, modifiedCount: JSON.stringify(before) === JSON.stringify(record) ? 0 : 1 };
    },
    async findOne(filter) { return record && matches(record, filter) ? structuredClone(record) : null; }
  };
  return { collection: () => collection, snapshot: () => structuredClone(record) };
}

test("database write gate pauses new writes and drains active writes before backup", async () => {
  const db = createLockDb();
  const gate = createDatabaseWriteGate({ db, pollIntervalMs: 10, quiesceTimeoutMs: 2_000 });
  assert.deepEqual(await gate.initialize(), { state: "open", activeWrites: 0 });
  const releaseWrite = await gate.enterWrite();
  assert.equal(typeof releaseWrite, "function");
  const quiescence = gate.quiesceWrites();
  for (let i = 0; i < 50 && (await gate.status()).state !== "paused"; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.deepEqual(await gate.status(), { state: "paused", activeWrites: 1, ready: false });
  assert.equal(await gate.enterWrite(), null, "new writes must be rejected while backup holds the gate");
  assert.equal(await releaseWrite(), true);
  assert.equal(await releaseWrite(), false, "write lease release is idempotent");
  const releaseGate = await quiescence;
  assert.deepEqual(await gate.status(), { state: "paused", activeWrites: 0, ready: false });
  assert.equal(await releaseGate(), true);
  assert.deepEqual(await gate.status(), { state: "open", activeWrites: 0, ready: true });
});

test("database write gate fails closed when another backup already owns the pause", async () => {
  const db = createLockDb({
    _id: "platform-write-gate",
    state: "paused",
    activeWrites: 0,
    pauseToken: "another-process",
    schemaVersion: 1
  });
  const gate = createDatabaseWriteGate({ db });
  await gate.initialize();
  assert.equal(await gate.enterWrite(), null);
  await assert.rejects(gate.quiesceWrites(), /backup_write_gate_already_paused/);
  assert.equal((await gate.status()).ready, false);
});

test("database write gate timeout safely reopens after active writes cannot drain", async () => {
  const db = createLockDb();
  const gate = createDatabaseWriteGate({ db, pollIntervalMs: 10, quiesceTimeoutMs: 1_000 });
  await gate.initialize();
  const releaseWrite = await gate.enterWrite();
  await assert.rejects(gate.quiesceWrites(), /backup_write_quiescence_timeout/);
  assert.equal((await gate.status()).ready, false, "the still-active write remains counted");
  await releaseWrite();
  assert.deepEqual(await gate.status(), { state: "open", activeWrites: 0, ready: true });
});


test("database write gate automatically recovers an expired backup pause after a process crash", async () => {
  const old = new Date(Date.now() - 10 * 60_000);
  const db = createLockDb({
    _id: "platform-write-gate",
    state: "paused",
    activeWrites: 0,
    pauseToken: "crashed-process",
    pausedAt: old,
    pauseLeaseUntil: old,
    createdAt: old,
    updatedAt: old,
    schemaVersion: 1
  });
  const gate = createDatabaseWriteGate({ db });
  assert.deepEqual(await gate.initialize(), { state: "open", activeWrites: 0 });
  assert.equal((await gate.status()).ready, true);
  const release = await gate.enterWrite();
  assert.equal(typeof release, "function");
  await release();
});
