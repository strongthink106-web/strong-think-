import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { Readable } from "node:stream";
import { writeFile } from "node:fs/promises";
import { MongoClient, ObjectId } from "mongodb";
import { ensureDatabaseSchema } from "../apps/api/src/database/schema.js";
import { createDatabaseWriteGate } from "../apps/api/src/backup/write-gate.js";
import { createBackupRuntime } from "../apps/api/src/backup/runtime.js";

const uri = process.env.MONGODB_TEST_URI;
if (!uri) throw new Error("MONGODB_TEST_URI is required for the Phase 9 real Atlas backup and restore drill");
const suffix = randomUUID().replaceAll("-", "").slice(0, 20);
const databaseName = "p9src_" + suffix;
let clock = new Date();
const client = new MongoClient(uri, { appName: "strong-think-phase9-backup-runtime-drill", serverSelectionTimeoutMS: 10_000 });
const objects = new Map();
const log = {
  info(message, metadata) { console.log(JSON.stringify({ level: "info", message, metadata })); },
  warn(message, metadata) { console.warn(JSON.stringify({ level: "warn", message, metadata })); },
  error(message, metadata) { console.error(JSON.stringify({ level: "error", message, metadata })); }
};
const hash = (value) => createHash("sha256").update(value).digest("hex");
async function toBuffer(body) {
  if (Buffer.isBuffer(body)) return body;
  const chunks = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}
const storage = {
  async putObject({ key, body }) { const bytes = await toBuffer(body); objects.set(key, bytes); return { etag: hash(bytes) }; },
  async getObject({ key }) { const bytes = objects.get(key); return bytes ? { found: true, body: Readable.from([bytes]), etag: hash(bytes) } : { found: false, body: null }; },
  async headObject({ key }) { const bytes = objects.get(key); return bytes ? { found: true, contentLength: bytes.length, metadata: { sha256: hash(bytes) } } : { found: false }; },
  async deleteObject({ key }) { const deleted = objects.delete(key); return { deleted, alreadyAbsent: !deleted }; },
  async listObjects({ prefix = "" } = {}) { return { keys: [...objects.keys()].filter((key) => key.startsWith(prefix)).sort(), nextContinuationToken: null }; }
};
let runtime;
try {
  await client.connect();
  const db = client.db(databaseName);
  await ensureDatabaseSchema(db);
  const tenantId = new ObjectId();
  await db.collection("tenants").insertOne({
    _id: tenantId, slug: "phase9-probe-" + suffix, status: "active",
    createdAt: clock, updatedAt: clock, schemaVersion: 1
  });
  await db.collection("products").insertOne({
    tenantId, productKey: "backup-probe", title: "Phase 9 backup integrity probe",
    priceMinor: 12345, createdAt: clock, updatedAt: clock, schemaVersion: 1
  });
  await db.collection("products").createIndex({ tenantId: 1, productKey: 1 }, { name: "phase9_probe_tenant_product" });
  const writeGate = createDatabaseWriteGate({ db });
  await writeGate.initialize();
  runtime = createBackupRuntime({
    db, mongoUri: uri, databaseName, storage, writeGate, log,
    workerId: "phase9-drill-" + suffix, now: () => clock,
    backupIntervalHours: 24, expirySweepIntervalHours: 24, pollIntervalMs: 300_000
  });
  const started = await runtime.start();
  assert.equal(started.ready, true, "runtime readiness requires a real Atlas archive and isolated restore");
  assert.ok(started.lastBackupRef);
  const firstManifest = await db.collection("backup_manifests").findOne({
    backupBatchId: started.lastBackupBatchId, partitionKind: "tenant", tenantIdsIncluded: tenantId
  });
  const platformManifest = await db.collection("backup_manifests").findOne({
    backupBatchId: started.lastBackupBatchId, partitionKind: "platform"
  });
  assert.equal(firstManifest.state, "restore_verified");
  assert.equal(firstManifest.tenantIdsIncluded.length, 1);
  assert.equal(platformManifest.state, "restore_verified");
  assert.equal(platformManifest.tenantIdsIncluded.length, 0);
  assert.equal(firstManifest.restoreEvidence.collectionCount > 0, true);
  assert.equal((await writeGate.status()).ready, true);
  const firstObjectKey = [...objects.keys()].find((key) => key.endsWith(firstManifest.backupRef + ".jsonl.gz"));
  assert.ok(firstObjectKey);

  clock = new Date(clock.getTime() + 31 * 24 * 60 * 60 * 1000);
  const afterRetention = await runtime.runMaintenance();
  assert.equal(afterRetention.ready, true, "a fresh backup must pass before the old backup expires");
  const expiredManifest = await db.collection("backup_manifests").findOne({ _id: firstManifest._id });
  assert.equal(expiredManifest.state, "deleted");
  assert.equal(objects.has(firstObjectKey), false, "expired archive object must be removed");
  assert.equal((await writeGate.status()).ready, true);

  console.log(JSON.stringify({
    phase: 9, result: "passed", sourceDatabase: databaseName,
    firstBackupRef: firstManifest.backupRef,
    restoreCollectionCount: firstManifest.restoreEvidence.collectionCount,
    expiredBackupDeleted: expiredManifest.state === "deleted",
    objectDeleted: !objects.has(firstObjectKey),
    writeGateRecovered: (await writeGate.status()).ready
  }));
} catch (error) {
  const diagnostic = String(error?.stack ?? error?.message ?? "phase9_restore_drill_failed")
    .replace(uri, "[REDACTED_MONGODB_URI]")
    .replace(/mongodb(?:\+srv)?:\/\/[^\s"'<>]+/gi, "[REDACTED_MONGODB_URI]")
    .replace(/(password|passwd|pwd|username|user)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,]+)/gi, "$1=[REDACTED]")
    .slice(0, 4_000);
  await writeFile("/tmp/phase9-backup-restore-diagnostics.txt", diagnostic + "\n", { mode: 0o600 }).catch(() => {});
  throw error;
} finally {
  await runtime?.stop().catch(() => {});
  const sourceDb = client.db(databaseName);
  const sourceCollections = await sourceDb.listCollections({}, { nameOnly: true }).toArray().catch(() => []);
  for (const { name } of sourceCollections) {
    await sourceDb.collection(name).drop().catch(() => {});
  }
  await client.close().catch(() => {});
}
