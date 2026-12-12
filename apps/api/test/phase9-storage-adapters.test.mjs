import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { readFile, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { ObjectId } from "mongodb";
import { createRetentionJobHandlers, createRetentionRuntime } from "../src/retention/runtime.js";
import { createLogicalArchiveProvider } from "../src/backup/logical-archive-provider.js";
import { createR2ObjectStorage } from "../src/storage/r2-object-storage.js";
import { createR2DeletionTombstoneStore, createR2MediaDeletionAdapter } from "../src/retention/r2-deletion-adapters.js";

const log = { info() {}, warn() {}, error() {} };

const r2Config = {
  accountId: "a".repeat(32),
  bucket: "mastermind-backups",
  accessKeyId: "TESTACCESSKEY123",
  secretAccessKey: "test-secret-key-that-is-long-enough-for-signing",
  clock: () => new Date("2026-12-10T12:34:56.789Z")
};

test("R2 object storage signs requests and rejects unsafe object paths", async () => {
  const calls = [];
  const storage = createR2ObjectStorage({
    ...r2Config,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response(null, { status: 200, headers: { etag: '"probe"' } });
    }
  });
  const body = Buffer.from("phase9-backup-probe");
  const result = await storage.putObject({ key: "backups/test.archive.gz", body, contentLength: body.length, sha256: (await import("node:crypto")).createHash("sha256").update(body).digest("hex"), ifNoneMatch: "*" });
  assert.equal(result.etag, '"probe"');
  assert.equal(calls[0].init.method, "PUT");
  assert.equal(calls[0].init.headers["if-none-match"], "*");
  assert.match(calls[0].url, /mastermind-backups\/backups\/test\.archive\.gz$/);
  assert.match(calls[0].init.headers.authorization, /^AWS4-HMAC-SHA256 Credential=TESTACCESSKEY123\//);
  assert.ok(calls[0].init.headers.authorization.includes("SignedHeaders="));
  assert.ok(calls[0].init.headers.authorization.includes("if-none-match"), "conditional headers must be included in the SigV4 signed header set");
  const conflictStorage = createR2ObjectStorage({
    ...r2Config,
    fetchImpl: async () => new Response(null, { status: 412 })
  });
  await assert.rejects(
    conflictStorage.putObject({ key: "backups/conditional-conflict.json", body, contentLength: body.length, sha256: createHash("sha256").update(body).digest("hex"), ifNoneMatch: "*" }),
    /r2_conditional_write_conflict/
  );
  await assert.rejects(storage.deleteObject({ key: "../escape" }), /Invalid R2 object key/);
});

test("R2 object listing parses pagination and object keys", async () => {
  const storage = createR2ObjectStorage({
    ...r2Config,
    fetchImpl: async () => new Response(
      "<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>next-1</NextContinuationToken><Contents><Key>tombstones/tenant-a.json</Key></Contents></ListBucketResult>",
      { status: 200, headers: { "content-type": "application/xml" } }
    )
  });
  assert.deepEqual(await storage.listObjects({ prefix: "tombstones/" }), {
    keys: ["tombstones/tenant-a.json"],
    nextContinuationToken: "next-1"
  });
});

test("R2 deletion tombstone store writes and reads validated durable records", async () => {
  const objects = new Map();
  const storage = {
    putObject: async ({ key, body, ifMatch, ifNoneMatch }) => {
      const current = objects.get(key);
      const currentEtag = current ? '"' + createHash("sha256").update(current).digest("hex") + '"' : null;
      if ((ifNoneMatch === "*" && current) || (ifMatch !== undefined && ifMatch !== currentEtag)) {
        throw new Error("r2_conditional_write_conflict");
      }
      const bytes = Buffer.from(body);
      objects.set(key, bytes);
      return { etag: createHash("sha256").update(bytes).digest("hex") };
    },
    getObject: async ({ key }) => {
      const body = objects.get(key);
      return body ? { found: true, body: Readable.from([body]), etag: '"' + createHash("sha256").update(body).digest("hex") + '"' } : { found: false, body: null };
    },
    listObjects: async ({ prefix }) => ({ keys: [...objects.keys()].filter((key) => key.startsWith(prefix)), nextContinuationToken: null }),
    deleteObject: async ({ key }) => {
      const existed = objects.delete(key);
      return existed ? { deleted: true } : { alreadyAbsent: true };
    }
  };
  const tombstones = createR2DeletionTombstoneStore({ storage });
  const entry = {
    tenantId: "6b1ac850fdd4b6775b1454f9",
    tenantSlug: "phase9-deleted-store",
    lifecycleKey: "phase9-lifecycle-123",
    deletedAt: new Date("2026-12-10T12:00:00.000Z"),
    backupRetentionEndsAt: new Date("2027-01-09T12:00:00.000Z"),
    retainedMediaObjectKeys: []
  };
  assert.equal((await tombstones.write(entry)).recorded, true);
  const listed = await tombstones.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].tenantId, entry.tenantId);
  assert.equal(listed[0].tenantSlug, entry.tenantSlug);
  assert.equal(listed[0].deletedAt.toISOString(), entry.deletedAt.toISOString());
  await Promise.all([
    tombstones.write({ ...entry, retainedMediaObjectKeys: ["media/a.jpg"] }),
    tombstones.write({ ...entry, retainedMediaObjectKeys: ["media/b.jpg"] })
  ]);
  assert.deepEqual(new Set((await tombstones.list())[0].retainedMediaObjectKeys), new Set(["media/a.jpg", "media/b.jpg"]));
  await assert.rejects(tombstones.write({ ...entry, tenantSlug: "../unsafe" }), /Invalid tombstone tenantSlug/);
  assert.equal((await tombstones.remove({ tenantId: entry.tenantId, lifecycleKey: entry.lifecycleKey })).deleted, true);
  assert.equal((await tombstones.remove({ tenantId: entry.tenantId, lifecycleKey: entry.lifecycleKey })).alreadyAbsent, true);
  assert.equal((await tombstones.list()).length, 0);

  const legalHold = {
    tenantId: entry.tenantId,
    tenantSlug: entry.tenantSlug,
    lifecycleKey: entry.lifecycleKey,
    reasonCode: "court_order",
    suspendedAt: entry.deletedAt,
    retentionEndsAt: entry.deletedAt,
    backupRetentionEndsAt: entry.backupRetentionEndsAt,
    placedAt: entry.deletedAt
  };
  assert.equal((await tombstones.writeLegalHold(legalHold)).recorded, true);
  assert.equal((await tombstones.list()).length, 0, "legal-hold markers must never be parsed as deletion tombstones");
  assert.equal((await tombstones.listLegalHolds()).length, 1);
  assert.equal((await tombstones.removeLegalHold({
    tenantId: entry.tenantId, lifecycleKey: entry.lifecycleKey, releasedAt: new Date(entry.deletedAt.getTime() + 1)
  })).released, true);
  assert.equal((await tombstones.listLegalHolds()).length, 0);
  assert.equal((await tombstones.listLegalHoldMarkers())[0].state, "released");
  assert.equal((await tombstones.listLegalHoldMarkers()).length, 1, "release markers remain as restore-ordering records");
});

test("R2 legal-hold marker transitions remain ordered under concurrent release and placement", async () => {
  const objects = new Map();
  const storage = {
    putObject: async ({ key, body, ifMatch, ifNoneMatch }) => {
      const current = objects.get(key);
      const etag = current ? '"' + createHash("sha256").update(current).digest("hex") + '"' : null;
      if ((ifNoneMatch === "*" && current) || (ifMatch !== undefined && ifMatch !== etag)) {
        throw new Error("r2_conditional_write_conflict");
      }
      const bytes = Buffer.from(body);
      objects.set(key, bytes);
      return { etag: '"' + createHash("sha256").update(bytes).digest("hex") + '"' };
    },
    getObject: async ({ key }) => {
      const body = objects.get(key);
      return body ? {
        found: true,
        body: Readable.from([body]),
        etag: '"' + createHash("sha256").update(body).digest("hex") + '"'
      } : { found: false, body: null };
    },
    listObjects: async ({ prefix }) => ({ keys: [...objects.keys()].filter((key) => key.startsWith(prefix)), nextContinuationToken: null }),
    deleteObject: async ({ key }) => ({ deleted: objects.delete(key) })
  };
  const store = createR2DeletionTombstoneStore({ storage });
  const tenantId = "6b1ac850fdd4b6775b1454f9";
  const base = {
    tenantId,
    tenantSlug: "phase9-legal-hold-race",
    lifecycleKey: "phase9-race-lifecycle",
    reasonCode: "court_order",
    suspendedAt: new Date("2026-12-10T00:00:00.000Z"),
    retentionEndsAt: new Date("2027-01-09T00:00:00.000Z"),
    backupRetentionEndsAt: new Date("2027-02-08T00:00:00.000Z")
  };
  const firstPlacedAt = new Date("2026-12-10T01:00:00.000Z");
  const releasedAt = new Date("2026-12-10T02:00:00.000Z");
  const laterPlacedAt = new Date("2026-12-10T03:00:00.000Z");
  await store.writeLegalHold({ ...base, placedAt: firstPlacedAt });
  const results = await Promise.allSettled([
    store.removeLegalHold({ tenantId, lifecycleKey: base.lifecycleKey, releasedAt }),
    store.writeLegalHold({ ...base, reasonCode: "new_court_order", placedAt: laterPlacedAt })
  ]);
  assert.equal(results.every((result) => result.status === "fulfilled"), true);
  const markers = await store.listLegalHoldMarkers();
  assert.equal(markers.length, 1);
  assert.equal(markers[0].state, "active");
  assert.equal(markers[0].placedAt.toISOString(), laterPlacedAt.toISOString());
  assert.equal(markers[0].reasonCode, "new_court_order");
  assert.equal((await store.listLegalHolds()).length, 1);
  await assert.rejects(
    store.writeLegalHold({ ...base, placedAt: firstPlacedAt }),
    /stale_legal_hold_marker_write/
  );
});

test("R2 media deletion retains private objects through the backup window and deletes them at expiry", async () => {
  const seen = [];
  const adapter = createR2MediaDeletionAdapter({
    concurrency: 2,
    storage: {
      headObject: async ({ key }) => ({ found: key !== "media/missing.jpg" }),
      deleteObject: async ({ key }) => {
        seen.push(key);
        return key === "media/missing.jpg" ? { alreadyAbsent: true } : { deleted: true };
      }
    }
  });
  const keys = ["media/a.jpg", "media/b.jpg", "media/missing.jpg"];
  const retired = await adapter({ objectKeys: keys });
  assert.deepEqual(new Set(retired.deletedObjectKeys), new Set(keys));
  assert.deepEqual(new Set(retired.retainedObjectKeys), new Set(["media/a.jpg", "media/b.jpg"]));
  assert.equal(seen.length, 0, "private media objects remain retained during the backup window");
  const expired = await adapter({ objectKeys: retired.retainedObjectKeys, permanently: true });
  assert.deepEqual(new Set(expired.deletedObjectKeys), new Set(["media/a.jpg", "media/b.jpg"]));
  assert.equal(seen.length, 2);
});


test("retention scheduler queues due tenants with tenant-scoped idempotency", async () => {
  const tenantId = new ObjectId();
  const now = new Date("2026-12-10T12:00:00.000Z");
  const dueCase = {
    tenantId,
    lifecycleKey: "phase9-scheduled-retention",
    batchSequence: 4,
    legalHoldUpdatedAt: new Date("2026-12-10T11:00:00.000Z"),
    retentionEndsAt: new Date(now.getTime() - 1)
  };
  const calls = [];
  const queue = { enqueue: async (job) => { calls.push(job); return { duplicate: false }; } };
  const db = {
    collection: (name) => ({
      find: (filter) => ({
        toArray: async () => name === "retention_cases" && filter.legalHold === false ? [dueCase] : []
      }),
      findOne: async () => ({ ...dueCase, batchSequence: 5 })
    })
  };
  const retention = { purgeBatch: async () => ({ state: "deleting", completed: false }) };
  const handlers = createRetentionJobHandlers({ db, queue, retention, now: () => now });
  const scheduled = await handlers.scheduleDueRetentionCases(now);
  assert.deepEqual(scheduled, { due: 1, enqueued: 1 });
  assert.equal(calls[0].jobType, "tenant.retention.purge");
  assert.equal(String(calls[0].tenantId), String(tenantId));
  assert.equal(calls[0].payload.lifecycleKey, dueCase.lifecycleKey);
  assert.match(calls[0].idempotencyKey, /^retention-purge:[a-f0-9]{64}$/);
});

test("retention purge worker derives tenant scope from the claimed job and queues the next batch", async () => {
  const tenantId = new ObjectId();
  const now = new Date("2026-12-10T12:00:00.000Z");
  const calls = [];
  const queue = { enqueue: async (job) => { calls.push(job); return { duplicate: false }; } };
  const nextCase = {
    tenantId,
    lifecycleKey: "phase9-next-batch",
    batchSequence: 9,
    legalHoldUpdatedAt: now,
    retentionEndsAt: new Date(now.getTime() - 1)
  };
  const db = { collection: () => ({ findOne: async () => nextCase }) };
  const seen = [];
  const retention = { purgeBatch: async (args) => { seen.push(args); return { state: "deleting", completed: false }; } };
  const handlers = createRetentionJobHandlers({ db, queue, retention, now: () => now });
  await handlers["tenant.retention.purge"]({ lifecycleKey: nextCase.lifecycleKey }, { tenantId: String(tenantId) });
  assert.equal(String(seen[0].tenantId), String(tenantId));
  assert.equal(seen[0].lifecycleKey, nextCase.lifecycleKey);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].jobType, "tenant.retention.purge");
  assert.equal(String(calls[0].tenantId), String(tenantId));
  assert.match(calls[0].idempotencyKey, /^retention-purge:[a-f0-9]{64}$/);
});

test("retention sweep schedules the next 12-hour sweep", async () => {
  const now = new Date("2026-12-10T12:00:00.000Z");
  const calls = [];
  const queue = { enqueue: async (job) => { calls.push(job); return { duplicate: false }; } };
  const db = { collection: () => ({ find: () => ({ toArray: async () => [] }) }) };
  const handlers = createRetentionJobHandlers({ db, queue, retention: { purgeBatch: async () => ({ completed: true }) }, now: () => now });
  assert.deepEqual(await handlers["tenant.retention.sweep"](), {
    due: 0, enqueued: 0,
    reconciliation: { examined: 0, reconciled: 0, alreadyConsistent: 0, pending: [], blocked: false },
    tombstoneCleanup: { examined: 0, removed: 0, skipped: true, blocked: false }
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].jobType, "tenant.retention.sweep");
  assert.equal(calls[0].runAt.toISOString(), "2026-12-11T00:00:00.000Z");
});


test("logical archive provider writes tenant-isolated and platform-only archives", async () => {
  const { gunzipSync } = await import("node:zlib");
  const tenantA = new ObjectId();
  const tenantB = new ObjectId();
  const rows = {
    tenants: [{ _id: tenantA, status: "active" }, { _id: tenantB, status: "active" }],
    products: [
      { _id: new ObjectId(), tenantId: tenantA, productKey: "a-product" },
      { _id: new ObjectId(), tenantId: tenantB, productKey: "b-product" }
    ],
    users: [{ _id: new ObjectId(), emailNormalized: "owner@example.invalid" }],
    themes: [{ _id: new ObjectId(), themeKey: "base" }],
    owner_mfa: [],
    audit_logs: [
      { _id: new ObjectId(), tenantId: tenantA, action: "tenant-a" },
      { _id: new ObjectId(), tenantId: tenantB, action: "tenant-b" },
      { _id: new ObjectId(), action: "platform-event" }
    ]
  };
  for (const name of [
    "memberships", "stores", "store_settings", "theme_configs", "categories", "inventory",
    "stock_movements", "customers", "orders", "subscriptions", "payment_records", "integrations",
    "sync_jobs", "media_assets", "media_usage", "outbox_events", "background_jobs", "retention_cases",
    "backup_manifests"
  ]) rows[name] ??= [];
  const names = Object.keys(rows);
  const objectStore = new Map();
  let released = 0;
  const db = {
    listCollections: () => ({ toArray: async () => names.map((name) => ({ name, type: "collection" })) }),
    collection: (name) => ({
      findOne: async (filter = {}) => (rows[name] ?? []).find((doc) => String(doc._id) === String(filter._id) && doc.status !== "deleted") ?? null,
      listIndexes: () => ({ toArray: async () => [{ name: "_id_", key: { _id: 1 } }] }),
      find: (filter = {}) => {
        let selected = (rows[name] ?? []).filter((doc) => {
          if (filter._id) return String(doc._id) === String(filter._id);
          if (filter.tenantId && filter.tenantId.$exists === false) return !Object.hasOwn(doc, "tenantId");
          if (filter.tenantId) return String(doc.tenantId) === String(filter.tenantId);
          return true;
        }).sort((x, y) => String(x._id).localeCompare(String(y._id)));
        return {
          sort() { return this; },
          async *[Symbol.asyncIterator]() { for (const doc of selected) yield doc; }
        };
      }
    })
  };
  const storage = {
    async putObject({ key, body }) {
      const chunks = [];
      for await (const chunk of body) chunks.push(Buffer.from(chunk));
      objectStore.set(key, Buffer.concat(chunks));
      return { uploaded: true };
    },
    async getObject({ key }) {
      const value = objectStore.get(key);
      return value ? { found: true, body: Readable.from([value]) } : { found: false };
    },
    async deleteObject({ key }) {
      const existed = objectStore.delete(key);
      return existed ? { deleted: true } : { alreadyAbsent: true };
    }
  };
  const provider = createLogicalArchiveProvider({
    mongoUri: "mongodb://test.invalid/mastermind_test",
    databaseName: "mastermind_test",
    db, storage,
    quiesceWrites: async () => async () => { released += 1; }
  });

  const tenantBackup = await provider.createBackup({ tenantId: String(tenantA), backupBatchId: "batch-0123456789abcdef0123" });
  assert.deepEqual(tenantBackup.tenantIdsIncluded, [String(tenantA)]);
  assert.equal(tenantBackup.partitionKind, "tenant");
  const tenantKey = [...objectStore.keys()].find((key) => key.endsWith(tenantBackup.backupRef + ".jsonl.gz"));
  const tenantRecords = gunzipSync(objectStore.get(tenantKey)).toString("utf8").trim().split("\n").map((line) => JSON.parse(line));
  const tenantProducts = tenantRecords.filter((item) => item.kind === "document" && item.collection === "products");
  assert.equal(tenantProducts.length, 1);
  assert.equal(tenantProducts[0].document.productKey, "a-product");
  assert.equal(tenantRecords.some((item) => item.kind === "document" && item.collection === "tenants" && String(item.document._id.$oid).toLowerCase() === String(tenantB).toLowerCase()), false);

  const platformBackup = await provider.createBackup({ platformOnly: true, backupBatchId: "batch-0123456789abcdef0123" });
  assert.deepEqual(platformBackup.tenantIdsIncluded, []);
  assert.equal(platformBackup.partitionKind, "platform");
  const platformKey = [...objectStore.keys()].find((key) => key.endsWith(platformBackup.backupRef + ".jsonl.gz"));
  const platformRecords = gunzipSync(objectStore.get(platformKey)).toString("utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(platformRecords.some((item) => item.kind === "document" && item.collection === "tenants"), false);
  assert.equal(platformRecords.some((item) => item.kind === "document" && item.collection === "products"), false);
  assert.equal(platformRecords.some((item) => item.kind === "document" && item.collection === "audit_logs" && item.document.action === "tenant-a"), false);
  assert.equal(platformRecords.some((item) => item.kind === "document" && item.collection === "audit_logs" && item.document.action === "platform-event"), true);
  assert.equal(released, 2, "write gate must be released after each partition");
  const evidence = await provider.verifyBackup({ backupRef: tenantBackup.backupRef, databaseName: "mastermind_test" });
  assert.equal(evidence.exists, true);
  assert.equal(evidence.checksum, tenantBackup.checksum);
});

test("logical archive provider performs a tenant-scoped isolated restore with virtual MongoDB", async () => {
  const tenantId = new ObjectId();
  const names = [
    "tenants", "memberships", "stores", "store_settings", "theme_configs", "products",
    "categories", "inventory", "stock_movements", "customers", "orders", "subscriptions",
    "payment_records", "integrations", "sync_jobs", "media_assets", "media_usage", "audit_logs",
    "outbox_events", "background_jobs", "retention_cases"
  ];
  const sourceRows = Object.fromEntries(names.map((name) => [name, []]));
  sourceRows.tenants.push({ _id: tenantId, status: "active" });
  sourceRows.products.push({ _id: new ObjectId(), tenantId, sku: "VIRTUAL-RESTORE-1", title: "Test product" });
  const objects = new Map();
  const sourceDb = {
    listCollections: () => ({ toArray: async () => names.map((name) => ({ name, type: "collection" })) }),
    collection: (name) => ({
      findOne: async (filter) => sourceRows[name].find((row) => String(row._id) === String(filter._id)) ?? null,
      listIndexes: () => ({ toArray: async () => name === "products"
        ? [{ name: "_id_", key: { _id: 1 } }, { name: "sku_1", key: { sku: 1 }, unique: true }]
        : [{ name: "_id_", key: { _id: 1 } }] }),
      find: (filter = {}) => ({
        sort() { return this; },
        async *[Symbol.asyncIterator]() {
          const docs = sourceRows[name].filter((row) => name === "tenants"
            ? String(row._id) === String(filter._id)
            : String(row.tenantId) === String(filter.tenantId));
          docs.sort((a, b) => String(a._id).localeCompare(String(b._id)));
          for (const doc of docs) yield doc;
        }
      })
    })
  };
  const storage = {
    putObject: async ({ key, body }) => {
      const chunks = [];
      for await (const chunk of body) chunks.push(Buffer.from(chunk));
      objects.set(key, Buffer.concat(chunks));
      return { uploaded: true };
    },
    getObject: async ({ key }) => objects.has(key)
      ? { found: true, body: Readable.from([objects.get(key)]) }
      : { found: false },
    deleteObject: async ({ key }) => ({ deleted: objects.delete(key) })
  };
  const restored = new Map();
  let dropped = false;
  let restoredProductSku = null;
  const targetDb = {
    dropDatabase: async () => { dropped = true; restored.clear(); },
    listCollections: () => ({ toArray: async () => [...restored.keys()].map((name) => ({ name })) }),
    createCollection: async (name) => {
      if (restored.has(name)) throw new Error("namespace_exists");
      restored.set(name, { documents: [], indexes: [{ name: "_id_", key: { _id: 1 } }] });
      return {};
    },
    collection: (name) => {
      const state = restored.get(name);
      if (!state) throw new Error("namespace_missing:" + name);
      return {
        insertMany: async (documents) => { state.documents.push(...documents); if (name === "products") restoredProductSku = documents[0]?.sku ?? restoredProductSku; return { insertedCount: documents.length }; },
        createIndex: async (key, options = {}) => {
          state.indexes.push({ name: options.name ?? Object.keys(key).join("_"), key });
          return options.name;
        },
        countDocuments: async () => state.documents.length,
        listIndexes: () => ({ toArray: async () => state.indexes }),
        find: () => ({
          sort() { return this; },
          async *[Symbol.asyncIterator]() {
            const docs = [...state.documents].sort((a, b) => String(a._id).localeCompare(String(b._id)));
            for (const doc of docs) yield doc;
          },
          toArray: async () => [...state.documents]
        })
      };
    }
  };
  const mongoClientFactory = () => ({
    connect: async () => {},
    db: () => targetDb,
    close: async () => {}
  });
  const provider = createLogicalArchiveProvider({
    mongoUri: "mongodb://virtual.invalid/mastermind_test",
    databaseName: "mastermind_test",
    db: sourceDb,
    storage,
    mongoClientFactory,
    quiesceWrites: async () => async () => {}
  });
  const backup = await provider.createBackup({
    tenantId: String(tenantId),
    backupBatchId: "batch-0123456789abcdef0123"
  });
  const result = await provider.verifyRestore({
    backupRef: backup.backupRef,
    sourceDatabaseName: "mastermind_test",
    targetDatabaseName: "phase9_restore_virtual",
    tenantIdsIncluded: [String(tenantId)],
    expectedChecksum: backup.checksum,
    expectedCollectionCounts: backup.collectionCounts,
    expectedIndexes: backup.indexNames,
    expectedCollectionDigests: backup.collectionDigests
  });
  assert.equal(result.passed, true);
  assert.equal(result.collectionCount, names.length);
  assert.equal(dropped, true, "isolated restore database must be dropped after verification");
  assert.equal(restoredProductSku, "VIRTUAL-RESTORE-1");
});

test("logical archive provider fails closed when a collection has no declared tenant ownership", async () => {
  let gateCalls = 0;
  let uploads = 0;
  const tenantId = new ObjectId();
  const provider = createLogicalArchiveProvider({
    mongoUri: "mongodb://test.invalid",
    databaseName: "mastermind_test",
    db: {
      listCollections: () => ({ toArray: async () => [
        "tenants", "memberships", "stores", "store_settings", "theme_configs", "products",
        "categories", "inventory", "stock_movements", "customers", "orders", "subscriptions",
        "payment_records", "integrations", "sync_jobs", "media_assets", "media_usage", "audit_logs",
        "outbox_events", "background_jobs", "retention_cases", "unknown_customer_data"
      ].map((name) => ({ name, type: "collection" })) }),
      collection: () => ({ findOne: async () => ({ _id: tenantId, status: "active" }) })
    },
    storage: {
      putObject: async () => { uploads += 1; },
      getObject: async () => ({ found: false }),
      deleteObject: async () => ({ alreadyAbsent: true })
    },
    quiesceWrites: async () => { gateCalls += 1; return async () => {}; }
  });
  await assert.rejects(
    provider.createBackup({ tenantId: String(tenantId), backupBatchId: "batch-0123456789abcdef0123" }),
    /backup_collection_ownership_unclassified:unknown_customer_data/
  );
  assert.equal(gateCalls, 0, "unknown collections must fail before pausing application writes");
  assert.equal(uploads, 0, "unknown collections must never be omitted from a successful backup");
});

test("logical archive provider releases the write gate after object upload failure", async () => {
  const tenantId = new ObjectId();
  let released = false;
  const provider = createLogicalArchiveProvider({
    mongoUri: "mongodb://test.invalid",
    databaseName: "mastermind_test",
    db: {
      listCollections: () => ({ toArray: async () => [
        "tenants", "memberships", "stores", "store_settings", "theme_configs", "products",
        "categories", "inventory", "stock_movements", "customers", "orders", "subscriptions",
        "payment_records", "integrations", "sync_jobs", "media_assets", "media_usage", "audit_logs",
        "outbox_events", "background_jobs", "retention_cases"
      ].map((name) => ({ name, type: "collection" })) }),
      collection: () => ({
        findOne: async () => ({ _id: tenantId, status: "active" }),
        listIndexes: () => ({ toArray: async () => [{ name: "_id_", key: { _id: 1 } }] }),
        find: () => ({ async *[Symbol.asyncIterator]() { yield { _id: tenantId, status: "active" }; } })
      })
    },
    storage: {
      putObject: async () => { throw new Error("simulated_upload_failure"); },
      getObject: async () => ({ found: false }),
      deleteObject: async () => ({ alreadyAbsent: true })
    },
    quiesceWrites: async () => async () => { released = true; }
  });
  await assert.rejects(provider.createBackup({ tenantId: String(tenantId), backupBatchId: "batch-0123456789abcdef0123" }), /simulated_upload_failure/);
  assert.equal(released, true);
  assert.throws(() => createLogicalArchiveProvider({
    mongoUri: "mongodb://test.invalid", databaseName: "mastermind_test",
    db: { collection: () => ({}) },
    storage: { putObject: async () => ({}), getObject: async () => ({ found: false }), deleteObject: async () => ({ alreadyAbsent: true }) },
    quiesceWrites: undefined
  }), /backup_write_quiescence_adapter_required/);
});

test("retention runtime reconciles tombstones but does not start destructive purge worker by default", async () => {
  let jobWrites = 0;
  const db = {
    client: { startSession: () => { throw new Error("unexpected_transaction"); } },
    collection: () => ({
      find: () => ({ toArray: async () => [] }),
      findOne: async () => null,
      insertOne: async () => { jobWrites += 1; return { insertedId: new ObjectId() }; },
      deleteMany: async () => ({ deletedCount: 0 })
    })
  };
  const runtime = createRetentionRuntime({
    db,
    r2Config: {
      ...r2Config,
      fetchImpl: async () => new Response(
        "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>",
        { status: 200, headers: { "content-type": "application/xml" } }
      )
    },
    log,
    workerId: "phase9-disabled-worker"
  });
  const started = await runtime.start();
  assert.equal(started.started, true);
  assert.equal(started.purgeEnabled, false);
  assert.deepEqual(started.restoreReconciliation, {
    examined: 0, reconciled: 0, alreadyConsistent: 0, legalHoldsRestored: 0, legalHoldsReleasedRestored: 0, pending: []
  });
  assert.equal(jobWrites, 0, "no retention sweep job may be enqueued while purge is disabled");
  assert.equal(await runtime.stop(), true);
});



test("retention restore reconciliation and purge are blocked until a verified backup is ready", async () => {
  const tenantId = new ObjectId();
  const now = new Date("2026-12-10T12:00:00.000Z");
  const calls = [];
  const queue = { enqueue: async (job) => { calls.push(job); return { duplicate: false }; } };
  const dueCase = {
    tenantId,
    lifecycleKey: "phase9-backup-gated-retention",
    batchSequence: 1,
    legalHoldUpdatedAt: now,
    retentionEndsAt: new Date(now.getTime() - 1)
  };
  const db = {
    collection: () => ({
      find: () => ({ toArray: async () => [dueCase] }),
      findOne: async () => dueCase
    })
  };
  let reconciled = 0;
  let cleaned = 0;
  let purged = 0;
  const retention = {
    reconcileRestoredTenants: async () => { reconciled += 1; return { pending: [] }; },
    cleanupExpiredTombstones: async () => { cleaned += 1; return { examined: 0, removed: 0 }; },
    purgeBatch: async () => { purged += 1; return { completed: true }; }
  };
  const handlers = createRetentionJobHandlers({
    db, queue, retention, now: () => now, backupReady: () => ({ ready: false })
  });
  assert.deepEqual(await handlers.scheduleDueRetentionCases(now), { due: 0, enqueued: 0, blocked: true });
  assert.deepEqual(
    await handlers["tenant.retention.purge"]({ lifecycleKey: dueCase.lifecycleKey }, { tenantId: String(tenantId) }),
    { state: "blocked", reason: "backup_readiness_required" }
  );
  const sweep = await handlers["tenant.retention.sweep"]();
  assert.equal(sweep.reconciliation.blocked, true);
  assert.equal(sweep.tombstoneCleanup.blocked, true);
  assert.equal(reconciled, 0);
  assert.equal(cleaned, 0);
  assert.equal(purged, 0);
  assert.equal(calls.length, 1, "only the next non-destructive sweep may be scheduled");
});


test("R2 HEAD verifies archive metadata without downloading the object", async () => {
  const calls = [];
  const storage = createR2ObjectStorage({
    ...r2Config,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response(null, {
        status: 200,
        headers: {
          etag: '"archive-etag"',
          "content-length": "4096",
          "x-amz-meta-sha256": "a".repeat(64),
          "x-amz-meta-backup-ref": "logical-archive-probe-12345678"
        }
      });
    }
  });
  const result = await storage.headObject({ key: "backups/probe.archive.gz" });
  assert.equal(calls[0].init.method, "HEAD");
  assert.equal(result.found, true);
  assert.equal(result.contentLength, 4096);
  assert.equal(result.metadata.sha256, "a".repeat(64));
});

test("R2 media object adapter streams downloads and treats repeated deletion as idempotent", async () => {
  const calls = [];
  const payload = Buffer.from("virtual-media-payload");
  const storage = createR2ObjectStorage({
    ...r2Config,
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init.method });
      if (init.method === "GET") return new Response(Readable.toWeb(Readable.from([payload])), {
        status: 200,
        headers: { "content-length": String(payload.length), etag: '"media-etag"' }
      });
      if (init.method === "DELETE" && calls.filter((item) => item.method === "DELETE").length === 1) {
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    }
  });
  const downloaded = await storage.getObject({ key: "tenants/0123456789abcdef01234567/media/abcdef0123456789abcdef01/original" });
  assert.equal(downloaded.found, true);
  const chunks = [];
  for await (const chunk of downloaded.body) chunks.push(Buffer.from(chunk));
  assert.deepEqual(Buffer.concat(chunks), payload);
  assert.deepEqual(
    await storage.deleteObject({ key: "tenants/0123456789abcdef01234567/media/abcdef0123456789abcdef01/original" }),
    { deleted: true, alreadyAbsent: false }
  );
  assert.deepEqual(
    await storage.deleteObject({ key: "tenants/0123456789abcdef01234567/media/abcdef0123456789abcdef01/original" }),
    { deleted: false, alreadyAbsent: true }
  );
  assert.deepEqual(calls.map((item) => item.method), ["GET", "DELETE", "DELETE"]);
});
