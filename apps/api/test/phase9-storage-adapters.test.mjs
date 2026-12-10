import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { ObjectId } from "mongodb";
import { createRetentionJobHandlers } from "../src/retention/runtime.js";
import { createR2ObjectStorage } from "../src/storage/r2-object-storage.js";
import { createR2DeletionTombstoneStore, createR2MediaDeletionAdapter } from "../src/retention/r2-deletion-adapters.js";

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
  const result = await storage.putObject({ key: "backups/test.archive.gz", body, contentLength: body.length, sha256: (await import("node:crypto")).createHash("sha256").update(body).digest("hex") });
  assert.equal(result.etag, '"probe"');
  assert.equal(calls[0].init.method, "PUT");
  assert.match(calls[0].url, /mastermind-backups\/backups\/test\.archive\.gz$/);
  assert.match(calls[0].init.headers.authorization, /^AWS4-HMAC-SHA256 Credential=TESTACCESSKEY123\//);
  assert.ok(calls[0].init.headers.authorization.includes("SignedHeaders="));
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
    putObject: async ({ key, body }) => { objects.set(key, Buffer.from(body)); return { etag: "test" }; },
    getObject: async ({ key }) => {
      const body = objects.get(key);
      return body ? { found: true, body: Readable.from([body]) } : { found: false, body: null };
    },
    listObjects: async ({ prefix }) => ({ keys: [...objects.keys()].filter((key) => key.startsWith(prefix)), nextContinuationToken: null })
  };
  const tombstones = createR2DeletionTombstoneStore({ storage });
  const entry = {
    tenantId: "6b1ac850fdd4b6775b1454f9",
    tenantSlug: "phase9-deleted-store",
    lifecycleKey: "phase9-lifecycle-123",
    deletedAt: new Date("2026-12-10T12:00:00.000Z"),
    backupRetentionEndsAt: new Date("2027-01-09T12:00:00.000Z")
  };
  assert.equal((await tombstones.write(entry)).recorded, true);
  const listed = await tombstones.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].tenantId, entry.tenantId);
  assert.equal(listed[0].tenantSlug, entry.tenantSlug);
  assert.equal(listed[0].deletedAt.toISOString(), entry.deletedAt.toISOString());
  await assert.rejects(tombstones.write({ ...entry, tenantSlug: "../unsafe" }), /Invalid tombstone tenantSlug/);
});

test("R2 media deletion adapter is bounded and treats already-absent objects as deleted", async () => {
  const seen = [];
  const adapter = createR2MediaDeletionAdapter({
    concurrency: 2,
    storage: {
      deleteObject: async ({ key }) => {
        seen.push(key);
        return key === "media/missing.jpg" ? { alreadyAbsent: true } : { deleted: true };
      }
    }
  });
  const keys = ["media/a.jpg", "media/b.jpg", "media/missing.jpg"];
  const result = await adapter({ objectKeys: keys });
  assert.deepEqual(new Set(result.deletedObjectKeys), new Set(keys));
  assert.equal(seen.length, 3);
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

test("retention sweep schedules the next daily sweep", async () => {
  const now = new Date("2026-12-10T12:00:00.000Z");
  const calls = [];
  const queue = { enqueue: async (job) => { calls.push(job); return { duplicate: false }; } };
  const db = { collection: () => ({ find: () => ({ toArray: async () => [] }) }) };
  const handlers = createRetentionJobHandlers({ db, queue, retention: { purgeBatch: async () => ({ completed: true }) }, now: () => now });
  assert.deepEqual(await handlers["tenant.retention.sweep"](), { due: 0, enqueued: 0 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].jobType, "tenant.retention.sweep");
  assert.equal(calls[0].runAt.toISOString(), "2026-12-11T12:00:00.000Z");
});
