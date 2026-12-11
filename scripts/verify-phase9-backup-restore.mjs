import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { MongoClient } from "mongodb";

const uri = process.env.MONGODB_TEST_URI;
if (!uri) throw new Error("MONGODB_TEST_URI is required for the Phase 9 restore drill");
const suffix = randomUUID().replaceAll("-", "");
const sourceName = "p9src_" + suffix.slice(0, 24);
const targetName = "p9dst_" + suffix.slice(0, 24);
const tempDir = await mkdtemp(path.join(tmpdir(), "mastermind-phase9-"));
const archive = path.join(tempDir, "restore-probe.archive.gz");
const mongoConfigPath = path.join(tempDir, "mongo-tools.yaml");
await writeFile(mongoConfigPath, "uri: " + JSON.stringify(uri) + "\n", { flag: "wx", mode: 0o600 });
await chmod(mongoConfigPath, 0o600);
assert.equal((await stat(mongoConfigPath)).mode & 0o777, 0o600);
const client = new MongoClient(uri, { appName: "strong-think-phase9-restore-drill", serverSelectionTimeoutMS: 10_000 });

function run(command, args) {
  assert.ok(args.includes("--config"));
  assert.equal(args.some((argument) => argument.includes("mongodb://") || argument.includes("mongodb+srv://")), false);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    child.once("error", () => reject(new Error(command + "_execution_failed")));
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error(/authentication|not authorized/i.test(stderr) ? "database_tool_authorization_failed" : command + "_failed")));
  });
}

async function checksum(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

try {
  await client.connect();
  const source = client.db(sourceName);
  const tenantId = "phase9-probe-" + suffix;
  await source.collection("tenants").insertOne({ tenantId, status: "active", createdAt: new Date("2026-12-10T00:00:00.000Z") });
  await source.collection("products").createIndex({ tenantId: 1, productKey: 1 }, { name: "uq_phase9_tenant_product", unique: true });
  await source.collection("products").insertMany([
    { tenantId, productKey: "restore-a", title: "Restore probe A", priceMinor: 100 },
    { tenantId, productKey: "restore-b", title: "Restore probe B", priceMinor: 200 }
  ]);

  await run("mongodump", ["--config", mongoConfigPath, "--db", sourceName, "--archive", archive, "--gzip"]);
  const archiveInfo = await stat(archive);
  assert.ok(archiveInfo.size > 0);
  const digest = await checksum(archive);
  assert.match(digest, /^[a-f0-9]{64}$/);
  await run("mongorestore", ["--config", mongoConfigPath, "--archive", archive, "--gzip", "--nsFrom", sourceName + ".*", "--nsTo", targetName + ".*", "--stopOnError"]);

  const restored = client.db(targetName);
  const names = (await restored.listCollections({}, { nameOnly: true }).toArray()).map((item) => item.name).sort();
  assert.deepEqual(names, ["products", "tenants"]);
  assert.equal(await restored.collection("tenants").countDocuments({ tenantId }), 1);
  assert.equal(await restored.collection("products").countDocuments({ tenantId }), 2);
  const indexes = await restored.collection("products").listIndexes().toArray();
  assert.ok(indexes.some((item) => item.name === "uq_phase9_tenant_product"));
  const docs = await restored.collection("products").find({ tenantId }).sort({ productKey: 1 }).toArray();
  assert.deepEqual(docs.map((item) => [item.productKey, item.title, item.priceMinor]), [
    ["restore-a", "Restore probe A", 100],
    ["restore-b", "Restore probe B", 200]
  ]);
  console.log(JSON.stringify({ phase: 9, result: "passed", collectionsRestored: names.length, productsRestored: docs.length, archiveBytes: archiveInfo.size, sha256: digest }));
} finally {
  for (const databaseName of [targetName, sourceName]) {
    try {
      const targetDb = client.db(databaseName);
      const collections = await targetDb.listCollections({}, { nameOnly: true }).toArray();
      for (const { name } of collections) await targetDb.collection(name).drop();
    } catch {}
  }
  await client.close().catch(() => {});
  await rm(tempDir, { recursive: true, force: true });
}
