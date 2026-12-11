import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { createWriteStream } from "node:fs";
import { BSON, MongoClient } from "mongodb";

const { EJSON } = BSON;

const DAY_MS = 24 * 60 * 60 * 1000;
const BACKUP_EXCLUDED_COLLECTIONS = Object.freeze(["runtime_locks", "sessions", "email_otps", "owner_sessions", "auth_rate_limits"]);
const SAFE_DB = /^[A-Za-z0-9_-]{1,38}$/;

function runTool(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4_000); });
    child.once("error", () => reject(new Error(command + "_execution_failed")));
    child.once("close", (code) => {
      if (code === 0) resolve();
      else {
        const safeDiagnostic = stderr
          .replace(/mongodb(?:\+srv)?:\/\/[^\s"'<>]+/gi, "[REDACTED_MONGODB_URI]")
          .replace(/(password|passwd|pwd|username|user)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,]+)/gi, "$1=[REDACTED]")
          .replace(/\s+/g, " ")
          .trim()
          .slice(-220);
        const category = /authentication|not authorized|unauthorized/i.test(stderr)
          ? "backup_tool_authorization_failed"
          : command + "_failed";
        reject(new Error(safeDiagnostic ? category + ":" + safeDiagnostic : category));
      }
    });
  });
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

async function hashCollection(collection) {
  const hash = createHash("sha256");
  const cursor = collection.find({});
  if (typeof cursor.sort === "function") cursor.sort({ _id: 1 });
  if (cursor && typeof cursor[Symbol.asyncIterator] === "function") {
    for await (const document of cursor) {
      hash.update(EJSON.stringify(document, { relaxed: false })).update("\n");
    }
  } else {
    const documents = await cursor.toArray();
    documents.sort((a, b) => String(a._id).localeCompare(String(b._id)));
    for (const document of documents) {
      hash.update(EJSON.stringify(document, { relaxed: false })).update("\n");
    }
  }
  return hash.digest("hex");
}

function objectKey(prefix, databaseName, backupRef) {
  return prefix + "/" + databaseName + "/" + backupRef + ".archive.gz";
}

function stableDigest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function withoutDefaultDatabase(uri) {
  const parsed = new URL(uri);
  parsed.pathname = "/";
  return parsed.toString();
}

export function createLogicalArchiveProvider({
  mongoUri,
  databaseName,
  db,
  storage,
  quiesceWrites,
  now = () => new Date(),
  prefix = "strong-think-mastermind/backups",
  runCommand = runTool
}) {
  if (typeof mongoUri !== "string" || !mongoUri.startsWith("mongodb")) throw new TypeError("A MongoDB URI is required");
  const toolMongoUri = withoutDefaultDatabase(mongoUri);
  if (typeof databaseName !== "string" || !SAFE_DB.test(databaseName)) throw new TypeError("Invalid databaseName");
  if (!db || typeof db.collection !== "function") throw new TypeError("A connected MongoDB database is required");
  if (!storage || typeof storage.putObject !== "function" || typeof storage.getObject !== "function" || typeof storage.deleteObject !== "function") {
    throw new TypeError("Backup object storage adapter is incomplete");
  }
  if (typeof quiesceWrites !== "function") throw new Error("backup_write_quiescence_adapter_required");
  if (typeof runCommand !== "function") throw new TypeError("runCommand must be a function");
  if (typeof prefix !== "string" || !/^[a-z0-9][a-z0-9/-]{2,180}$/i.test(prefix) || prefix.endsWith("/")) throw new TypeError("Invalid backup prefix");

  async function checkTools() {
    await runCommand("mongodump", ["--version"]);
    await runCommand("mongorestore", ["--version"]);
    return { mongodump: true, mongorestore: true };
  }

  async function createBackup() {
    const releaseWrites = await quiesceWrites({ reason: "phase9_consistent_backup", databaseName });
    if (typeof releaseWrites !== "function") throw new Error("backup_write_quiescence_not_confirmed");
    const assertWritesPaused = async () => {
      if (typeof releaseWrites.assertOwned === "function") await releaseWrites.assertOwned();
    };
    let directory;
    let writesReleased = false;
    try {
      directory = await mkdtemp(path.join(tmpdir(), "strong-think-backup-"));
      const archivePath = path.join(directory, "mastermind.archive.gz");
      const mongoConfigPath = path.join(directory, "mongo-tools.yaml");
      await writeFile(mongoConfigPath, "uri: " + JSON.stringify(toolMongoUri) + "\n", { flag: "wx", mode: 0o600 });
      await chmod(mongoConfigPath, 0o600);
      const createdAt = now();
      if (!(createdAt instanceof Date) || !Number.isFinite(createdAt.getTime())) throw new TypeError("Backup clock returned an invalid Date");
      const tenantRows = await db.collection("tenants").find({ status: { $ne: "deleted" } }, { projection: { _id: 1 } }).toArray();
      const tenantIdsIncluded = tenantRows.map((row) => String(row._id));
      // A database-wide mongodump cannot enforce per-tenant legal-hold and expiry boundaries.
      // Never create an archive that can retain unrelated tenants. Keep backup readiness fail-closed
      // until a tenant-partitioned archive format (including a separate platform archive) is implemented.
      throw new Error("tenant_partitioned_backup_not_implemented");
      // Runtime locks are coordination state, not business data. The backup scheduler
      // renews its lease while dumping, so this ephemeral collection must be excluded.
      const collectionRows = (await db.listCollections({ type: "collection" }).toArray())
        .filter((row) => !BACKUP_EXCLUDED_COLLECTIONS.includes(row.name));
      const collectionCounts = {};
      const indexNames = {};
      const collectionDigests = {};
      for (const row of collectionRows.filter((item) => !item.name.startsWith("system.")).sort((a, b) => a.name.localeCompare(b.name))) {
        const collection = db.collection(row.name);
        collectionCounts[row.name] = await collection.countDocuments({});
        indexNames[row.name] = (await collection.listIndexes().toArray()).map((item) => item.name).sort();
        collectionDigests[row.name] = await hashCollection(collection);
      }

      await assertWritesPaused();
      await runCommand("mongodump", ["--config", mongoConfigPath, "--db", databaseName, ...BACKUP_EXCLUDED_COLLECTIONS.map((name) => "--excludeCollection=" + name), "--archive", archivePath, "--gzip"]);
      await assertWritesPaused();
      const archiveInfo = await stat(archivePath);
      if (!archiveInfo.size) throw new Error("backup_archive_empty");
      const checksum = await hashFile(archivePath);
      await assertWritesPaused();
      await releaseWrites();
      writesReleased = true;
      const backupRef = "logical-archive-" + createdAt.getTime() + "-" + randomUUID();
      const key = objectKey(prefix, databaseName, backupRef);
      await storage.putObject({
        key,
        body: createReadStream(archivePath),
        contentLength: archiveInfo.size,
        contentType: "application/gzip",
        sha256: checksum,
        metadata: {
          "sha256": checksum,
          "database-name": databaseName,
          "backup-ref": backupRef,
          "created-at": createdAt.toISOString()
        }
      });
      return Object.freeze({
        provider: "logical-archive",
        backupRef,
        databaseName,
        tenantIdsIncluded,
        createdAt,
        expiresAt: new Date(createdAt.getTime() + 30 * DAY_MS),
        checksum,
        collectionCounts,
        indexNames,
        collectionDigests,
        archiveBytes: archiveInfo.size
      });
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true });
      if (!writesReleased) await releaseWrites();
    }
  }

  async function verifyBackup({ backupRef, databaseName: requestedDatabaseName }) {
    if (requestedDatabaseName !== databaseName || typeof backupRef !== "string" || !/^logical-archive-[A-Za-z0-9._:-]{8,180}$/.test(backupRef)) {
      throw new Error("backup_reference_invalid");
    }
    const object = await storage.getObject({ key: objectKey(prefix, databaseName, backupRef) });
    if (!object?.found || !object.body) return { exists: false };
    return { exists: true, checksum: await hashStream(object.body) };
  }

  async function verifyBackupPresence({ backupRef, databaseName: requestedDatabaseName, expectedChecksum }) {
    if (requestedDatabaseName !== databaseName || typeof backupRef !== "string" || !/^logical-archive-[A-Za-z0-9._:-]{8,180}$/.test(backupRef)) {
      throw new Error("backup_reference_invalid");
    }
    if (typeof expectedChecksum !== "string" || !/^[a-f0-9]{64}$/i.test(expectedChecksum)) throw new Error("backup_checksum_invalid");
    if (typeof storage.headObject !== "function") {
      const evidence = await verifyBackup({ backupRef, databaseName: requestedDatabaseName });
      return { exists: evidence.exists === true, checksum: evidence.checksum ?? null, checksumMatches: evidence.checksum === expectedChecksum };
    }
    const head = await storage.headObject({ key: objectKey(prefix, databaseName, backupRef) });
    return {
      exists: head?.found === true && head.contentLength > 0,
      checksum: head?.metadata?.sha256 ?? null,
      checksumMatches: head?.metadata?.sha256 === expectedChecksum,
      contentLength: head?.contentLength ?? 0
    };
  }

  async function verifyRestore({ backupRef, sourceDatabaseName, targetDatabaseName, tenantIdsIncluded = [], expectedChecksum, expectedCollectionCounts, expectedIndexes, expectedCollectionDigests }) {
    if (sourceDatabaseName !== databaseName || typeof targetDatabaseName !== "string" ||
        !/^phase9_restore_[a-z0-9_-]{1,23}$/i.test(targetDatabaseName) || targetDatabaseName === sourceDatabaseName) {
      throw new Error("restore_target_must_be_isolated");
    }
    if (typeof backupRef !== "string" || !/^logical-archive-[A-Za-z0-9._:-]{8,180}$/.test(backupRef) ||
        typeof expectedChecksum !== "string" || !/^[a-f0-9]{64}$/i.test(expectedChecksum)) {
      throw new Error("backup_restore_reference_invalid");
    }
    if (!expectedCollectionCounts || !expectedIndexes || !expectedCollectionDigests ||
        typeof expectedCollectionCounts !== "object" || Array.isArray(expectedCollectionCounts) ||
        typeof expectedIndexes !== "object" || Array.isArray(expectedIndexes) ||
        typeof expectedCollectionDigests !== "object" || Array.isArray(expectedCollectionDigests)) {
      throw new Error("backup_restore_manifest_incomplete");
    }
    if (!Array.isArray(tenantIdsIncluded) || tenantIdsIncluded.length > 50_000 || tenantIdsIncluded.some((id) => typeof id !== "string" || !/^[a-f0-9]{24}$/i.test(id))) throw new Error("backup_restore_tenant_scope_invalid");
    const expectedTenantIds = [...tenantIdsIncluded].map((id) => id.toLowerCase()).sort();
    if (new Set(expectedTenantIds).size !== expectedTenantIds.length) throw new Error("backup_restore_tenant_scope_invalid");
    const expectedNames = Object.keys(expectedCollectionCounts).sort();
    if (expectedNames.length < 1 || JSON.stringify(expectedNames) !== JSON.stringify(Object.keys(expectedIndexes).sort()) ||
        JSON.stringify(expectedNames) !== JSON.stringify(Object.keys(expectedCollectionDigests).sort()) ||
        expectedNames.some((name) => !Number.isSafeInteger(expectedCollectionCounts[name]) || expectedCollectionCounts[name] < 0 ||
          !Array.isArray(expectedIndexes[name]) || typeof expectedCollectionDigests[name] !== "string" ||
          !/^[a-f0-9]{64}$/i.test(expectedCollectionDigests[name]))) {
      throw new Error("backup_restore_manifest_invalid");
    }
    const object = await storage.getObject({ key: objectKey(prefix, databaseName, backupRef) });
    if (!object?.found || !object.body) throw new Error("backup_archive_not_found");
    const directory = await mkdtemp(path.join(tmpdir(), "strong-think-restore-"));
    const archivePath = path.join(directory, "restore.archive.gz");
    const mongoConfigPath = path.join(directory, "mongo-tools.yaml");
    const client = new MongoClient(mongoUri, { appName: "strong-think-phase9-restore-verifier", serverSelectionTimeoutMS: 10_000 });
    let connected = false;
    let targetCreated = false;
    try {
      await writeFile(mongoConfigPath, "uri: " + JSON.stringify(toolMongoUri) + "\n", { flag: "wx", mode: 0o600 });
      await chmod(mongoConfigPath, 0o600);
      await pipeline(object.body, createWriteStream(archivePath, { flags: "wx" }));
      const archiveChecksum = await hashFile(archivePath);
      if (typeof expectedChecksum !== "string" || archiveChecksum !== expectedChecksum) throw new Error("restore_archive_checksum_mismatch");
      await client.connect();
      connected = true;
      const target = client.db(targetDatabaseName);
      const existing = await target.listCollections({}, { nameOnly: true }).toArray();
      if (existing.length) throw new Error("restore_target_not_empty");
      targetCreated = true;
      await runCommand("mongorestore", [
        "--config", mongoConfigPath,
        "--archive", archivePath,
        "--gzip",
        "--nsFrom", sourceDatabaseName + ".*",
        "--nsTo", targetDatabaseName + ".*",
        "--stopOnError"
      ]);
      const rows = await target.listCollections({}, { nameOnly: true }).toArray();
      const names = rows.map((row) => row.name).filter((name) => !name.startsWith("system.")).sort();
      const actualCounts = {};
      const actualIndexes = {};
      const actualDigests = {};
      for (const name of names) {
        const collection = target.collection(name);
        actualCounts[name] = await collection.countDocuments({});
        actualIndexes[name] = (await collection.listIndexes().toArray()).map((item) => item.name).sort();
        actualDigests[name] = await hashCollection(collection);
      }
      const restoredTenantIds = (await target.collection("tenants").find({ status: { $ne: "deleted" } }, { projection: { _id: 1 } }).toArray()).map((row) => String(row._id).toLowerCase()).sort();
      const tenantScopeMatches = JSON.stringify(restoredTenantIds) === JSON.stringify(expectedTenantIds);
      const countsMatch = JSON.stringify(actualCounts) === JSON.stringify(expectedCollectionCounts);
      const indexesMatch = JSON.stringify(actualIndexes) === JSON.stringify(expectedIndexes);
      const digestsMatch = JSON.stringify(actualDigests) === JSON.stringify(expectedCollectionDigests);
      return {
        passed: countsMatch && indexesMatch && digestsMatch && tenantScopeMatches,
        sourceBackupRef: backupRef,
        targetDatabaseName,
        collectionCount: names.length,
        integrityDigest: stableDigest({ collectionCounts: actualCounts, indexNames: actualIndexes, collectionDigests: actualDigests })
      };
    } finally {
      if (connected && targetCreated) {
        try {
          const targetDb = client.db(targetDatabaseName);
          const collections = await targetDb.listCollections({}, { nameOnly: true }).toArray();
          for (const { name } of collections) {
            await targetDb.collection(name).drop().catch((error) => {
              if (error?.codeName !== "NamespaceNotFound" && error?.code !== 26) throw error;
            });
          }
        } catch {}
      }
      if (connected) await client.close().catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  }

  async function deleteProviderBackup({ backupRef, databaseName: requestedDatabaseName }) {
    if (requestedDatabaseName !== databaseName || typeof backupRef !== "string" || !/^logical-archive-[A-Za-z0-9._:-]{8,180}$/.test(backupRef)) {
      throw new Error("backup_reference_invalid");
    }
    const result = await storage.deleteObject({ key: objectKey(prefix, databaseName, backupRef) });
    return { deleted: result?.deleted === true, alreadyAbsent: result?.alreadyAbsent === true };
  }

  return Object.freeze({ checkTools, createBackup, verifyBackup, verifyBackupPresence, verifyRestore, deleteProviderBackup });
}
