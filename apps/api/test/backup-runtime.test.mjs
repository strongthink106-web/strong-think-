import test from "node:test";
import assert from "node:assert/strict";
import { createBackupRuntime } from "../src/backup/runtime.js";

function fakeDb() {
  const docs = new Map();
  const matches = (document, filter) => Object.entries(filter).every(([key, value]) => {
    if (key === "$or") return value.some((branch) => matches(document, branch));
    if (value && typeof value === "object" && "$lte" in value) return document[key] instanceof Date && document[key] <= value.$lte;
    if (value && typeof value === "object" && "$exists" in value) return (document[key] !== undefined) === value.$exists;
    if (value && typeof value === "object" && "$in" in value) return value.$in.includes(document[key]);
    return document[key] === value;
  });
  const locks = {
    async updateOne(filter, update, options = {}) {
      let current = docs.get(filter._id);
      if (!current && options.upsert) {
        current = { _id: filter._id };
        docs.set(filter._id, current);
        Object.assign(current, update.$setOnInsert ?? {});
      }
      if (!current || !matches(current, filter)) return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
      Object.assign(current, update.$set ?? {});
      for (const key of Object.keys(update.$unset ?? {})) delete current[key];
      return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
    }
  };
  const manifests = {
    find(filter) {
      let rows = [...docs.values()].filter((item) => item._kind === "manifest" && matches(item, filter));
      const cursor = {
        sort() { rows.sort((a,b) => (b.createdAt?.getTime?.() ?? 0) - (a.createdAt?.getTime?.() ?? 0)); return cursor; },
        limit(n) { rows = rows.slice(0,n); return cursor; },
        toArray: async () => rows.map(({_kind,...rest})=>structuredClone(rest))
      };
      return cursor;
    }
  };
  return {
    collection(name) {
      if (name === "runtime_locks") return locks;
      if (name === "backup_manifests") return manifests;
      throw new Error("unexpected_collection_" + name);
    },
    addManifest(doc) { docs.set("manifest:" + doc.backupRef, { ...structuredClone(doc), _kind: "manifest" }); },
    updateManifest(ref, patch) { const d=docs.get("manifest:"+ref); if(d) Object.assign(d,patch); },
    lock(id) { return structuredClone(docs.get(id)); }
  };
}

function backupFixture(at) {
  return {
    provider: "logical-archive",
    backupRef: "logical-archive-" + at.getTime() + "-abcdef123456",
    databaseName: "mastermind_test",
    tenantIdsIncluded: [],
    createdAt: at,
    expiresAt: new Date(at.getTime() + 30 * 24 * 60 * 60 * 1000),
    checksum: "a".repeat(64),
    collectionCounts: { users: 0 },
    indexNames: { users: ["_id_"] },
    collectionDigests: { users: "b".repeat(64) },
    archiveBytes: 128
  };
}

test("backup runtime creates, verifies and restore-tests a daily backup before reporting ready", async () => {
  const at = new Date("2026-12-11T00:00:00.000Z");
  const db = fakeDb();
  const calls = [];
  let manifest;
  const provider = {
    createBackup: async () => { calls.push("create"); return backupFixture(at); },
    verifyBackup: async () => ({ exists: true, checksum: "a".repeat(64) })
  };
  const service = {
    register: async (input) => {
      calls.push("register");
      manifest = { ...input, state: "registered", checksum: "a".repeat(64) };
      db.addManifest(manifest);
      return { duplicate: false };
    },
    confirmProviderBackup: async () => { calls.push("confirm"); manifest.state = "provider_confirmed"; db.updateManifest(manifest.backupRef,{state:manifest.state}); return {state:manifest.state}; },
    recordRestoreVerification: async () => { calls.push("restore"); manifest.state = "restore_verified"; db.updateManifest(manifest.backupRef,{state:manifest.state}); return {state:manifest.state}; },
    markExpiryEligible: async () => ({state:"expiry_eligible"}),
    deleteExpiredBackup: async () => ({state:"deleted"})
  };
  const readiness = [];
  const runtime = createBackupRuntime({ db, provider, backupService: service, log: {info(){},warn(){},error(){}}, now:()=>at, onReadinessChange: async (v)=>readiness.push(v) });
  const first = await runtime.runNow();
  assert.equal(first.backupCreated, true);
  assert.equal(first.backupReady, true);
  assert.deepEqual(calls, ["create","register","confirm","restore"]);
  assert.deepEqual(readiness, [false,true]);
  const second = await runtime.runNow();
  assert.equal(second.backupCreated, false);
  assert.equal(second.backupReady, true);
  assert.equal(calls.filter((x)=>x==="create").length,1);
  assert.equal(db.lock("phase9-backup-scheduler").ownerToken, undefined);
});

test("backup runtime does not report ready when isolated restore verification fails", async () => {
  const at = new Date("2026-12-11T00:00:00.000Z");
  const db = fakeDb();
  const backup = backupFixture(at);
  const service = {
    register: async (input) => { db.addManifest({ ...input, state:"registered", checksum:backup.checksum }); },
    confirmProviderBackup: async () => { db.updateManifest(backup.backupRef,{state:"provider_confirmed"}); },
    recordRestoreVerification: async () => { throw new Error("restore_integrity_check_failed"); },
    markExpiryEligible: async () => {},
    deleteExpiredBackup: async () => {}
  };
  const readiness = [];
  const runtime = createBackupRuntime({
    db,
    provider: { createBackup: async()=>backup, verifyBackup: async()=>({exists:true,checksum:backup.checksum}) },
    backupService: service,
    log: {info(){},warn(){},error(){}},
    now:()=>at,
    onReadinessChange: async(v)=>readiness.push(v)
  });
  await assert.rejects(runtime.runNow(), /restore_integrity_check_failed/);
  assert.equal(runtime.ready, false);
  assert.deepEqual(readiness, [false]);
  assert.equal(db.lock("phase9-backup-scheduler").ownerToken, undefined);
});

test("backup runtime skips a concurrent scheduler when another process holds the lease", async () => {
  const at = new Date("2026-12-11T00:00:00.000Z");
  const db = fakeDb();
  db.collection("runtime_locks").updateOne(
    {_id:"phase9-backup-scheduler"},
    {$setOnInsert:{state:"open",activeWrites:0,createdAt:at,schemaVersion:1},$set:{ownerToken:"other",leaseUntil:new Date(at.getTime()+60_000)}},
    {upsert:true}
  );
  let created = 0;
  const runtime = createBackupRuntime({
    db,
    provider: {createBackup:async()=>{created+=1;return backupFixture(at);},verifyBackup:async()=>({exists:true,checksum:"a".repeat(64)})},
    backupService: {register:async()=>{},confirmProviderBackup:async()=>{},recordRestoreVerification:async()=>{},markExpiryEligible:async()=>{},deleteExpiredBackup:async()=>{}},
    log:{info(){},warn(){},error(){}},
    now:()=>at
  });
  assert.deepEqual(await runtime.runNow(), {skipped:"scheduler_lease_held"});
  assert.equal(created,0);
});
