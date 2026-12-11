import test from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import { createMediaService, MediaError } from "../src/media/service.js";

function fixture({ usage = {}, processor } = {}) {
  const tenantId = new ObjectId();
  const rows = [];
  const state = { usedBytes: 0, reservedBytes: 0, imageCount: 0, videoCount: 0, reservedImages: 0, reservedVideos: 0, ...usage };
  const db = { collection(name) {
    if (name === "media_usage") return {
      updateOne: async (filter, update) => {
        if (update.$setOnInsert) for (const [key, value] of Object.entries(update.$setOnInsert)) if (state[key] === undefined) state[key] = value;
        if (update.$inc) for (const [key, value] of Object.entries(update.$inc)) state[key] = (state[key] ?? 0) + value;
        return { matchedCount: 1 };
      },
      findOne: async () => ({ ...state }),
      findOneAndUpdate: async (_filter, update) => {
        for (const [key, value] of Object.entries(update.$inc)) state[key] = (state[key] ?? 0) + value;
        return { ...state };
      }
    };
    return {
      insertOne: async (doc) => { rows.push(doc); return { insertedId: doc._id }; },
      findOne: async (filter) => rows.find((row) => row._id.equals(filter._id) && row.tenantId.equals(filter.tenantId) && row.status === filter.status) ?? null,
      find: (filter) => ({
        sort() { return this; },
        limit() { return this; },
        toArray: async () => rows.filter((row) => row.tenantId.equals(filter.tenantId) && row.status === filter.status)
      }),
      updateOne: async (filter, update) => {
        const row = rows.find((item) => item._id.equals(filter._id) && item.tenantId.equals(filter.tenantId) && item.status === filter.status);
        if (!row) return { matchedCount: 0 };
        Object.assign(row, update.$set);
        return { matchedCount: 1 };
      }
    };
  }};
  const objects = new Map();
  const storage = {
    putObject: async ({ key, body }) => { if (objects.has(key)) throw new Error("exists"); objects.set(key, Buffer.from(body)); return { etag: "etag" }; },
    getObject: async ({ key }) => objects.has(key) ? { found: true, body: objects.get(key) } : { found: false },
    deleteObject: async ({ key }) => ({ deleted: objects.delete(key), alreadyAbsent: !objects.has(key) })
  };
  const imageProcessor = processor ?? {
    processImage: async ({ body, mimeType }) => ({ body, mimeType, derived: [] }),
    inspectVideo: async () => ({ durationSeconds: 10 })
  };
  return { tenantId, rows, state, objects, service: createMediaService({ db, storage, processor: imageProcessor }) };
}

const png = Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), Buffer.alloc(32)]);

test("media upload validates actual file signature, not only extension or MIME label", async () => {
  const { service, tenantId } = fixture();
  await assert.rejects(service.upload({ tenantId, plan: "standard", fileName: "fake.png", mimeType: "image/png", body: Buffer.from("not a png file") }), (error) => error instanceof MediaError && error.code === "unsupported_or_invalid_media");
});

test("media upload writes tenant-prefixed object and tracks quota", async () => {
  const { service, tenantId, rows, state, objects } = fixture();
  const result = await service.upload({ tenantId, plan: "standard", fileName: "catalog.png", mimeType: "image/png", body: png });
  assert.equal(result.kind, "image");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tenantId.toHexString(), tenantId.toHexString());
  assert.ok(rows[0].objectKey.startsWith("tenants/" + tenantId.toHexString() + "/media/"));
  assert.equal(state.usedBytes, png.length);
  assert.equal(state.imageCount, 1);
  assert.equal(state.reservedBytes, 0);
  assert.equal(objects.size, 1);
});

test("media upload rejects exhausted plan image count before object storage", async () => {
  const { service, tenantId, objects } = fixture({ usage: { imageCount: 110 } });
  await assert.rejects(service.upload({ tenantId, plan: "standard", fileName: "extra.png", mimeType: "image/png", body: png }), (error) => error.code === "image_count_quota_exceeded");
  assert.equal(objects.size, 0);
});

test("video duration above two minutes is rejected before storage", async () => {
  const { service, tenantId, objects } = fixture({ processor: {
    processImage: async ({ body, mimeType }) => ({ body, mimeType, derived: [] }),
    inspectVideo: async () => ({ durationSeconds: 120.01 })
  } });
  const mp4 = Buffer.concat([Buffer.alloc(4), Buffer.from("ftyp"), Buffer.alloc(8)]);
  await assert.rejects(service.upload({ tenantId, plan: "standard", fileName: "clip.mp4", mimeType: "video/mp4", body: mp4 }), (error) => error.code === "video_duration_invalid");
  assert.equal(objects.size, 0);
});

test("tenant cannot list or delete another tenant's media asset", async () => {
  const { service, tenantId, rows } = fixture();
  const otherTenant = new ObjectId();
  const uploaded = await service.upload({ tenantId, plan: "standard", fileName: "catalog.png", mimeType: "image/png", body: png });
  assert.deepEqual((await service.list({ tenantId: otherTenant })).items, []);
  await assert.rejects(service.remove({ tenantId: otherTenant, assetId: uploaded.id }), (error) => error.code === "media_not_found");
  assert.equal(rows[0].status, "active");
});
