import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createGunzip, createGzip } from "node:zlib";
import { finished, pipeline } from "node:stream/promises";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { BSON, MongoClient, ObjectId } from "mongodb";

const { EJSON } = BSON;
const DAY_MS = 24 * 60 * 60 * 1000;
const SAFE_DB = /^[A-Za-z0-9_-]{1,38}$/;
const SAFE_TENANT = /^[a-f0-9]{24}$/i;
const TENANT_COLLECTIONS = Object.freeze([
  "memberships", "stores", "store_settings", "theme_configs", "products", "categories",
  "inventory", "stock_movements", "customers", "orders", "subscriptions", "payment_records",
  "integrations", "sync_jobs", "media_assets", "media_usage", "audit_logs", "outbox_events",
  "background_jobs", "retention_cases"
]);
const PLATFORM_COLLECTIONS = Object.freeze(["users", "themes", "owner_mfa", "backup_manifests"]);
const PLATFORM_SCOPED_COLLECTIONS = Object.freeze(["audit_logs", "outbox_events", "background_jobs"]);
const EPHEMERAL_COLLECTIONS = new Set([
  "sessions", "email_otps", "owner_sessions", "auth_rate_limits", "runtime_locks"
]);

function stableJson(value) { return EJSON.stringify(value, { relaxed: false }); }
function objectKey(prefix, databaseName, backupRef) {
  return prefix + "/" + databaseName + "/" + backupRef + ".jsonl.gz";
}
function safeIndexOptions(index) {
  const result = {};
  for (const key of ["name", "unique", "sparse", "expireAfterSeconds", "partialFilterExpression", "collation", "wildcardProjection", "weights", "default_language", "language_override", "textIndexVersion", "2dsphereIndexVersion", "bits", "min", "max", "bucketSize", "storageEngine", "hidden"]) {
    if (index[key] !== undefined) result[key] = index[key];
  }
  return result;
}
function safeCollectionOptions(row) {
  const result = {};
  for (const key of ["validator", "validationLevel", "validationAction", "collation", "capped", "size", "max", "timeseries", "expireAfterSeconds", "clusteredIndex"]) {
    if (row?.options?.[key] !== undefined) result[key] = row.options[key];
  }
  return result;
}
async function writeLine(stream, value) {
  if (!stream.write(stableJson(value) + "\n")) await once(stream, "drain");
}
async function hashFile(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}
async function hashStream(stream) {
  const hash = createHash("sha256");
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest("hex");
}
function validDate(value) { return value instanceof Date && Number.isFinite(value.getTime()); }

export function createLogicalArchiveProvider({
  mongoUri, databaseName, db, storage, quiesceWrites, now = () => new Date(),
  prefix = "strong-think-mastermind/backups",
  mongoClientFactory = (uri, options) => new MongoClient(uri, options)
}) {
  if (typeof mongoUri !== "string" || !mongoUri.startsWith("mongodb")) throw new TypeError("A MongoDB URI is required");
  if (typeof databaseName !== "string" || !SAFE_DB.test(databaseName)) throw new TypeError("Invalid databaseName");
  if (!db || typeof db.collection !== "function" || typeof db.listCollections !== "function") throw new TypeError("A connected MongoDB database is required");
  if (!storage || typeof storage.putObject !== "function" || typeof storage.getObject !== "function" || typeof storage.deleteObject !== "function") throw new TypeError("Backup object storage adapter is incomplete");
  if (typeof quiesceWrites !== "function") throw new Error("backup_write_quiescence_adapter_required");
  if (typeof mongoClientFactory !== "function") throw new TypeError("mongoClientFactory must be a function");
  if (typeof prefix !== "string" || !/^[a-z0-9][a-z0-9/-]{2,180}$/i.test(prefix) || prefix.endsWith("/")) throw new TypeError("Invalid backup prefix");

  async function checkTools() { return { logicalArchive: true, tenantPartitioned: true, platformPartitioned: true }; }

  async function createBackup({ tenantId, platformOnly = false, backupBatchId = "batch-" + randomUUID() } = {}) {
    if (platformOnly ? tenantId !== undefined : typeof tenantId !== "string" || !SAFE_TENANT.test(tenantId)) {
      throw new Error("backup_partition_scope_invalid");
    }
    if (typeof backupBatchId !== "string" || !/^batch-[A-Za-z0-9-]{20,80}$/.test(backupBatchId)) throw new Error("backup_batch_id_invalid");
    const createdAt = now();
    if (!validDate(createdAt)) throw new TypeError("Backup clock returned an invalid Date");
    const partitionKind = platformOnly ? "platform" : "tenant";
    const tenantObjectId = platformOnly ? null : new ObjectId(tenantId);
    const partitionCollections = platformOnly
      ? [...PLATFORM_COLLECTIONS, ...PLATFORM_SCOPED_COLLECTIONS]
      : ["tenants", ...TENANT_COLLECTIONS];
    const existingRows = await db.listCollections({ type: "collection" }).toArray();
    const existing = new Set(existingRows.map((row) => row.name));
    const collectionInfo = new Map(existingRows.map((row) => [row.name, row]));
    const classified = new Set([...TENANT_COLLECTIONS, "tenants", ...PLATFORM_COLLECTIONS, ...PLATFORM_SCOPED_COLLECTIONS, ...EPHEMERAL_COLLECTIONS]);
    const unclassified = [...existing].filter((name) => !name.startsWith("system.") && !classified.has(name));
    if (unclassified.length) throw new Error("backup_collection_ownership_unclassified:" + unclassified.sort().join(","));
    const missing = partitionCollections.filter((name) => !existing.has(name));
    if (missing.length) throw new Error("backup_partition_collection_missing:" + missing.sort().join(","));
    const names = partitionCollections.filter((name) => !EPHEMERAL_COLLECTIONS.has(name)).sort();
    if (!names.length) throw new Error("backup_partition_has_no_collections");

    const releaseWrites = await quiesceWrites({ reason: "phase9_partition_backup", databaseName, partitionKind, tenantId: tenantId ?? null });
    if (typeof releaseWrites !== "function") throw new Error("backup_write_quiescence_not_confirmed");
    const assertWritesPaused = async () => {
      if (typeof releaseWrites.assertOwned === "function") await releaseWrites.assertOwned();
    };
    let directory;
    let gzip = null;
    let output = null;
    let released = false;
    try {
      if (!platformOnly) {
        const tenantRecord = await db.collection("tenants").findOne({ _id: tenantObjectId, status: { $ne: "deleted" } });
        if (!tenantRecord) throw new Error("backup_tenant_not_active");
      }
      directory = await mkdtemp(path.join(tmpdir(), "strong-think-partition-backup-"));
      const archivePath = path.join(directory, "partition.jsonl.gz");
      const mongoConfigPath = path.join(directory, "archive-metadata.json");
      await writeFile(mongoConfigPath, stableJson({ databaseName, partitionKind, tenantId: tenantId ?? null, backupBatchId }), { flag: "wx", mode: 0o600 });
      await chmod(mongoConfigPath, 0o600);
      gzip = createGzip({ level: 6 });
      output = createWriteStream(archivePath, { flags: "wx", mode: 0o600 });
      gzip.pipe(output);
      const collectionCounts = {};
      const indexNames = {};
      const collectionDigests = {};
      const indexDefinitions = {};
      const queryFor = (name) => {
        if (!platformOnly) return name === "tenants" ? { _id: tenantObjectId } : { tenantId: tenantObjectId };
        if (PLATFORM_COLLECTIONS.includes(name)) return {};
        return { tenantId: { $exists: false } };
      };
      await writeLine(gzip, {
        kind: "manifest", schemaVersion: 1, databaseName, partitionKind,
        tenantId: tenantId ?? null, backupBatchId, createdAt
      });
      for (const name of names) {
        await assertWritesPaused();
        const collection = db.collection(name);
        const indexes = await collection.listIndexes().toArray();
        indexNames[name] = indexes.map((index) => index.name).sort();
        indexDefinitions[name] = indexes.map((index) => ({ key: index.key, options: safeIndexOptions(index) }));
        const digest = createHash("sha256");
        let count = 0;
        await writeLine(gzip, { kind: "collection", name, options: safeCollectionOptions(collectionInfo.get(name)), indexes: indexDefinitions[name] });
        const cursor = collection.find(queryFor(name), { sort: { _id: 1 } });
        if (!cursor || typeof cursor[Symbol.asyncIterator] !== "function") throw new Error("backup_cursor_stream_required:" + name);
        for await (const document of cursor) {
          await writeLine(gzip, { kind: "document", collection: name, document });
          digest.update(stableJson(document)).update("\n");
          count += 1;
        }
        collectionCounts[name] = count;
        collectionDigests[name] = digest.digest("hex");
      }
      await writeLine(gzip, { kind: "complete", collectionCounts, indexNames, collectionDigests });
      gzip.end();
      await finished(output);
      await assertWritesPaused();
      const archiveInfo = await stat(archivePath);
      if (!archiveInfo.size) throw new Error("backup_archive_empty");
      const checksum = await hashFile(archivePath);
      await releaseWrites();
      released = true;

      const backupRef = "logical-archive-" + partitionKind + "-" + createdAt.getTime() + "-" + randomUUID();
      const key = objectKey(prefix, databaseName, backupRef);
      await storage.putObject({
        key, body: createReadStream(archivePath), contentLength: archiveInfo.size,
        contentType: "application/gzip", sha256: checksum,
        metadata: {
          sha256: checksum, databaseName, backupRef, partitionKind,
          tenantId: tenantId ?? "", backupBatchId, createdAt: createdAt.toISOString()
        }
      });
      return Object.freeze({
        provider: "logical-archive", backupRef, databaseName,
        tenantIdsIncluded: platformOnly ? [] : [tenantId],
        partitionKind, backupBatchId, createdAt,
        expiresAt: new Date(createdAt.getTime() + 30 * DAY_MS),
        checksum, collectionCounts, indexNames, collectionDigests,
        archiveBytes: archiveInfo.size
      });
    } finally {
      if (gzip && !gzip.destroyed) gzip.destroy();
      if (output && !output.closed) output.destroy();
      if (directory) await rm(directory, { recursive: true, force: true });
      if (!released) await releaseWrites();
    }
  }

  async function verifyBackup({ backupRef, databaseName: requestedDatabaseName }) {
    if (requestedDatabaseName !== databaseName || typeof backupRef !== "string" || !/^logical-archive-(tenant|platform)-[A-Za-z0-9._:-]{8,180}$/.test(backupRef)) throw new Error("backup_reference_invalid");
    const object = await storage.getObject({ key: objectKey(prefix, databaseName, backupRef) });
    if (!object?.found || !object.body) return { exists: false };
    return { exists: true, checksum: await hashStream(object.body) };
  }

  async function verifyBackupPresence({ backupRef, databaseName: requestedDatabaseName, expectedChecksum }) {
    if (requestedDatabaseName !== databaseName || typeof backupRef !== "string" || !/^logical-archive-(tenant|platform)-[A-Za-z0-9._:-]{8,180}$/.test(backupRef)) throw new Error("backup_reference_invalid");
    if (typeof expectedChecksum !== "string" || !/^[a-f0-9]{64}$/i.test(expectedChecksum)) throw new Error("backup_checksum_invalid");
    if (typeof storage.headObject !== "function") {
      const evidence = await verifyBackup({ backupRef, databaseName: requestedDatabaseName });
      return { exists: evidence.exists === true, checksum: evidence.checksum ?? null, checksumMatches: evidence.checksum === expectedChecksum };
    }
    const head = await storage.headObject({ key: objectKey(prefix, databaseName, backupRef) });
    return { exists: head?.found === true && head.contentLength > 0, checksum: head?.metadata?.sha256 ?? null, checksumMatches: head?.metadata?.sha256 === expectedChecksum, contentLength: head?.contentLength ?? 0 };
  }

  async function verifyRestore({
    backupRef, sourceDatabaseName, targetDatabaseName, tenantIdsIncluded = [],
    expectedChecksum, expectedCollectionCounts, expectedIndexes, expectedCollectionDigests
  }) {
    if (sourceDatabaseName !== databaseName || typeof targetDatabaseName !== "string" ||
        !/^phase9_restore_[a-z0-9_-]{1,23}$/i.test(targetDatabaseName) || targetDatabaseName === sourceDatabaseName) throw new Error("restore_target_must_be_isolated");
    if (typeof backupRef !== "string" || !/^logical-archive-(tenant|platform)-[A-Za-z0-9._:-]{8,180}$/.test(backupRef) ||
        typeof expectedChecksum !== "string" || !/^[a-f0-9]{64}$/i.test(expectedChecksum)) throw new Error("backup_restore_reference_invalid");
    if (!expectedCollectionCounts || !expectedIndexes || !expectedCollectionDigests ||
        typeof expectedCollectionCounts !== "object" || Array.isArray(expectedCollectionCounts) ||
        typeof expectedIndexes !== "object" || Array.isArray(expectedIndexes) ||
        typeof expectedCollectionDigests !== "object" || Array.isArray(expectedCollectionDigests)) throw new Error("backup_restore_manifest_incomplete");
    if (!Array.isArray(tenantIdsIncluded) || tenantIdsIncluded.length > 1 || tenantIdsIncluded.some((id) => typeof id !== "string" || !SAFE_TENANT.test(id))) throw new Error("backup_restore_tenant_scope_invalid");
    const expectedTenantIds = tenantIdsIncluded.map((id) => id.toLowerCase()).sort();
    if (new Set(expectedTenantIds).size !== expectedTenantIds.length) throw new Error("backup_restore_tenant_scope_invalid");
    const expectedNames = Object.keys(expectedCollectionCounts).sort();
    if (!expectedNames.length || JSON.stringify(expectedNames) !== JSON.stringify(Object.keys(expectedIndexes).sort()) ||
        JSON.stringify(expectedNames) !== JSON.stringify(Object.keys(expectedCollectionDigests).sort())) throw new Error("backup_restore_manifest_invalid");

    const object = await storage.getObject({ key: objectKey(prefix, databaseName, backupRef) });
    if (!object?.found || !object.body) throw new Error("backup_archive_not_found");
    const directory = await mkdtemp(path.join(tmpdir(), "strong-think-partition-restore-"));
    const archivePath = path.join(directory, "partition.jsonl.gz");
    const client = mongoClientFactory(mongoUri, { appName: "strong-think-phase9-restore-verifier", serverSelectionTimeoutMS: 10_000 });
    if (!client || typeof client.connect !== "function" || typeof client.db !== "function" || typeof client.close !== "function") throw new TypeError("Restore MongoDB client adapter is incomplete");
    let connected = false;
    let targetCreated = false;
    try {
      await pipeline(object.body, createWriteStream(archivePath, { flags: "wx", mode: 0o600 }));
      if (await hashFile(archivePath) !== expectedChecksum) throw new Error("restore_archive_checksum_mismatch");
      await client.connect();
      connected = true;
      const target = client.db(targetDatabaseName);
      if ((await target.listCollections({}, { nameOnly: true }).toArray()).length) throw new Error("restore_target_not_empty");
      targetCreated = true;
      const gzipInput = createReadStream(archivePath).pipe(createGunzip());
      const lines = createInterface({ input: gzipInput, crlfDelay: Infinity });
      const pending = new Map();
      const restoredIndexes = new Map();
      let header = null;
      let complete = null;
      for await (const line of lines) {
        if (!line) continue;
        const record = EJSON.parse(line, { relaxed: false });
        if (record.kind === "manifest") {
          if (header) throw new Error("restore_archive_duplicate_manifest");
          header = record;
          const expectedKind = expectedTenantIds.length ? "tenant" : "platform";
          if (record.partitionKind !== expectedKind || JSON.stringify(expectedTenantIds) !== JSON.stringify(record.tenantId ? [String(record.tenantId).toLowerCase()] : [])) throw new Error("restore_archive_partition_scope_mismatch");
        } else if (record.kind === "collection") {
          if (!header || pending.has(record.name) || !expectedNames.includes(record.name) || !Array.isArray(record.indexes)) throw new Error("restore_archive_collection_invalid");
          await target.createCollection(record.name, record.options ?? {});
          pending.set(record.name, []);
          restoredIndexes.set(record.name, record.indexes);
        } else if (record.kind === "document") {
          if (!pending.has(record.collection) || !record.document || typeof record.document !== "object") throw new Error("restore_archive_document_invalid");
          const batch = pending.get(record.collection);
          batch.push(record.document);
          if (batch.length >= 500) {
            await target.collection(record.collection).insertMany(batch, { ordered: true });
            batch.length = 0;
          }
        } else if (record.kind === "complete") {
          if (complete) throw new Error("restore_archive_duplicate_completion");
          complete = record;
        } else throw new Error("restore_archive_record_invalid");
      }
      if (!header || !complete || pending.size !== expectedNames.length) throw new Error("restore_archive_incomplete");
      for (const [name, batch] of pending) {
        if (batch.length) await target.collection(name).insertMany(batch, { ordered: true });
        for (const index of restoredIndexes.get(name)) {
          if (!index?.key || typeof index.key !== "object") throw new Error("restore_archive_index_invalid");
          if (index.options?.name === "_id_") continue;
          await target.collection(name).createIndex(index.key, index.options ?? {});
        }
      }
      const actualCounts = {}, actualIndexes = {}, actualDigests = {};
      for (const name of expectedNames) {
        const collection = target.collection(name);
        actualCounts[name] = await collection.countDocuments({});
        actualIndexes[name] = (await collection.listIndexes().toArray()).map((item) => item.name).sort();
        const digest = createHash("sha256");
        const cursor = collection.find({}).sort({ _id: 1 });
        for await (const document of cursor) digest.update(stableJson(document)).update("\n");
        actualDigests[name] = digest.digest("hex");
      }
      const restoredTenantIds = expectedTenantIds.length
        ? (await target.collection("tenants").find({ status: { $ne: "deleted" } }, { projection: { _id: 1 } }).toArray()).map((row) => String(row._id).toLowerCase()).sort()
        : [];
      const passed = JSON.stringify(actualCounts) === JSON.stringify(expectedCollectionCounts) &&
        JSON.stringify(actualIndexes) === JSON.stringify(expectedIndexes) &&
        JSON.stringify(actualDigests) === JSON.stringify(expectedCollectionDigests) &&
        JSON.stringify(restoredTenantIds) === JSON.stringify(expectedTenantIds) &&
        JSON.stringify(complete.collectionCounts) === JSON.stringify(expectedCollectionCounts) &&
        JSON.stringify(complete.indexNames) === JSON.stringify(expectedIndexes) &&
        JSON.stringify(complete.collectionDigests) === JSON.stringify(expectedCollectionDigests);
      return {
        passed, sourceBackupRef: backupRef, targetDatabaseName,
        collectionCount: expectedNames.length,
        integrityDigest: createHash("sha256").update(stableJson({ actualCounts, actualIndexes, actualDigests })).digest("hex")
      };
    } finally {
      if (connected && targetCreated) await client.db(targetDatabaseName).dropDatabase().catch(() => {});
      if (connected) await client.close().catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  }

  async function deleteProviderBackup({ backupRef, databaseName: requestedDatabaseName }) {
    if (requestedDatabaseName !== databaseName || typeof backupRef !== "string" || !/^logical-archive-(tenant|platform)-[A-Za-z0-9._:-]{8,180}$/.test(backupRef)) throw new Error("backup_reference_invalid");
    const result = await storage.deleteObject({ key: objectKey(prefix, databaseName, backupRef) });
    return { deleted: result?.deleted === true, alreadyAbsent: result?.alreadyAbsent === true };
  }

  return Object.freeze({ checkTools, createBackup, verifyBackup, verifyBackupPresence, verifyRestore, deleteProviderBackup });
}
