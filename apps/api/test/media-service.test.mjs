import test from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import { createMediaService, MediaError } from "../src/media/service.js";

function fixture({ usage = {}, processor, onQuotaThreshold } = {}) {
  const tenantId = new ObjectId();
  const rows = [];
  const state = { usedBytes: 0, reservedBytes: 0, imageCount: 0, videoCount: 0, reservedImages: 0, reservedVideos: 0, ...usage };
  const matchesStatus = (actual, expected) => expected && expected.$in ? expected.$in.includes(actual) : actual === expected;
  const db = {
    client: { startSession: () => ({ withTransaction: async (fn) => fn(), endSession: async () => {} }) },
    collection(name) {
      if (name === "media_usage") return {
        updateOne: async (filter, update) => {
          if (filter.usedBytes?.$gte !== undefined && state.usedBytes < filter.usedBytes.$gte) return { matchedCount: 0 };
          if (filter.imageCount?.$gte !== undefined && state.imageCount < filter.imageCount.$gte) return { matchedCount: 0 };
          if (filter.videoCount?.$gte !== undefined && state.videoCount < filter.videoCount.$gte) return { matchedCount: 0 };
          if (update.$setOnInsert) for (const [key, value] of Object.entries(update.$setOnInsert)) if (state[key] === undefined) state[key] = value;
          if (update.$inc) for (const [key, value] of Object.entries(update.$inc)) state[key] = (state[key] ?? 0) + value;
          if (update.$set) Object.assign(state, update.$set);
          return { matchedCount: 1 };
        },
        findOne: async () => ({ ...state }),
        findOneAndUpdate: async (filter, update) => {
          const expr = filter.$expr?.$and ?? [];
          const byteCheck = expr.find((entry) => entry.$lte);
          if (byteCheck) {
            const args = byteCheck.$lte[0];
            const maximum = byteCheck.$lte[1];
            if (state.usedBytes + state.reservedBytes + args.$add[2] > maximum) return null;
          }
          const imageCheck = expr.find((entry) => entry.$lt && entry.$lt[0]?.$add?.includes("$imageCount"));
          if (imageCheck && state.imageCount + state.reservedImages >= imageCheck.$lt[1]) return null;
          const videoCheck = expr.find((entry) => entry.$lt && entry.$lt[0]?.$add?.includes("$videoCount"));
          if (videoCheck && state.videoCount + state.reservedVideos >= videoCheck.$lt[1]) return null;
          for (const [key, value] of Object.entries(update.$inc)) state[key] = (state[key] ?? 0) + value;
          return { ...state };
        }
      };
      return {
        insertOne: async (doc) => { rows.push(doc); return { insertedId: doc._id }; },
        findOne: async (filter) => rows.find((row) => row._id.equals(filter._id) && row.tenantId.equals(filter.tenantId) && matchesStatus(row.status, filter.status)) ?? null,
        find: (filter) => ({
          sort() { return this; },
          limit() { return this; },
          toArray: async () => rows.filter((row) => row.tenantId.equals(filter.tenantId) && matchesStatus(row.status, filter.status))
        }),
        updateOne: async (filter, update) => {
          const row = rows.find((item) => item._id.equals(filter._id) && item.tenantId.equals(filter.tenantId) && matchesStatus(item.status, filter.status));
          if (!row) return { matchedCount: 0 };
          Object.assign(row, update.$set);
          return { matchedCount: 1 };
        }
      };
    }
  };
  const objects = new Map();
  const storage = {
    putObject: async ({ key, body }) => { if (objects.has(key)) throw new Error("exists"); objects.set(key, Buffer.from(body)); return { etag: "etag" }; },
    getObject: async ({ key }) => objects.has(key) ? { found: true, body: objects.get(key) } : { found: false },
    deleteObject: async ({ key }) => { const deleted = objects.delete(key); return { deleted, alreadyAbsent: !deleted }; }
  };
  const imageProcessor = processor ?? {
    processImage: async ({ body, mimeType }) => ({ body, mimeType, derived: [] }),
    inspectVideo: async () => ({ durationSeconds: 10 })
  };
  return { tenantId, rows, state, objects, storage, service: createMediaService({ db, storage, processor: imageProcessor, onQuotaThreshold }) };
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

test("100 percent storage usage blocks all new uploads without deleting existing media", async () => {
  const { service, tenantId, objects } = fixture({ usage: { usedBytes: 1024 ** 3 } });
  await assert.rejects(
    service.upload({ tenantId, plan: "standard", fileName: "full.png", mimeType: "image/png", body: png }),
    (error) => error.code === "storage_quota_exceeded"
  );
  assert.equal(objects.size, 0);
});

test("Premium image and video file-count limits are enforced independently", async () => {
  const imageFixture = fixture({ usage: { imageCount: 300 } });
  await assert.rejects(
    imageFixture.service.upload({ tenantId: imageFixture.tenantId, plan: "premium", fileName: "extra.png", mimeType: "image/png", body: png }),
    (error) => error.code === "image_count_quota_exceeded"
  );
  const videoFixture = fixture({ usage: { videoCount: 40 } });
  const mp4 = Buffer.concat([Buffer.alloc(4), Buffer.from("ftyp"), Buffer.alloc(8)]);
  await assert.rejects(
    videoFixture.service.upload({ tenantId: videoFixture.tenantId, plan: "premium", fileName: "extra.mp4", mimeType: "video/mp4", body: mp4 }),
    (error) => error.code === "video_count_quota_exceeded"
  );
});

test("processor failures return bounded validation errors rather than internal errors", async () => {
  const { service, tenantId } = fixture({ processor: {
    processImage: async () => { throw new Error("private decoder stack"); },
    inspectVideo: async () => { throw new Error("private parser stack"); }
  } });
  await assert.rejects(
    service.upload({ tenantId, plan: "standard", fileName: "bad.png", mimeType: "image/png", body: png }),
    (error) => error.code === "image_processing_failed" && error.statusCode === 422
  );
  const mp4 = Buffer.concat([Buffer.alloc(4), Buffer.from("ftyp"), Buffer.alloc(8)]);
  await assert.rejects(
    service.upload({ tenantId, plan: "standard", fileName: "bad.mp4", mimeType: "video/mp4", body: mp4 }),
    (error) => error.code === "video_duration_invalid" && error.statusCode === 422
  );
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

test("valid MP4 video is stored with its inspected duration and video quota count", async () => {
  const { service, tenantId, state, objects } = fixture({ processor: {
    processImage: async ({ body, mimeType }) => ({ body, mimeType, derived: [] }),
    inspectVideo: async () => ({ durationSeconds: 30 })
  } });
  const mp4 = Buffer.concat([Buffer.alloc(4), Buffer.from("ftyp"), Buffer.alloc(8)]);
  const uploaded = await service.upload({ tenantId, plan: "standard", fileName: "clip.mp4", mimeType: "video/mp4", body: mp4 });
  assert.equal(uploaded.kind, "video");
  assert.equal(uploaded.durationSeconds, 30);
  assert.equal(state.videoCount, 1);
  assert.equal(objects.size, 1);
});

test("derived image variants are included in quota bytes while download length is original-only", async () => {
  const { service, tenantId, state } = fixture({ processor: {
    processImage: async ({ body, mimeType }) => ({ body, mimeType, derived: [{ body: Buffer.concat([body, Buffer.from([1])]), mimeType, suffix: "thumbnail" }] }),
    inspectVideo: async () => ({ durationSeconds: 10 })
  } });
  const uploaded = await service.upload({ tenantId, plan: "standard", fileName: "catalog.png", mimeType: "image/png", body: png });
  const download = await service.get({ tenantId, assetId: uploaded.id });
  assert.equal(state.usedBytes, png.length * 2 + 1);
  assert.equal(download.contentLength, png.length);
});

test("tenant cannot list or delete another tenant's media asset", async () => {
  const { service, tenantId, rows } = fixture();
  const otherTenant = new ObjectId();
  const uploaded = await service.upload({ tenantId, plan: "standard", fileName: "catalog.png", mimeType: "image/png", body: png });
  assert.deepEqual((await service.list({ tenantId: otherTenant })).items, []);
  await assert.rejects(service.remove({ tenantId: otherTenant, assetId: uploaded.id }), (error) => error.code === "media_not_found");
  assert.equal(rows[0].status, "active");
});

test("concurrent uploads cannot exceed the Standard image-count quota", async () => {
  const { service, tenantId, state } = fixture({ usage: { imageCount: 109 } });
  const results = await Promise.allSettled([
    service.upload({ tenantId, plan: "standard", fileName: "one.png", mimeType: "image/png", body: png }),
    service.upload({ tenantId, plan: "standard", fileName: "two.png", mimeType: "image/png", body: png })
  ]);
  assert.equal(results.filter((item) => item.status === "fulfilled").length, 1);
  assert.equal(results.filter((item) => item.status === "rejected").length, 1);
  assert.equal(state.imageCount, 110);
  assert.equal(state.reservedImages, 0);
});

test("processor cannot return an unsafe or mismatched output content type", async () => {
  const { service, tenantId, objects } = fixture({ processor: {
    processImage: async ({ body }) => ({ body, mimeType: "text/html", derived: [] }),
    inspectVideo: async () => ({ durationSeconds: 10 })
  } });
  await assert.rejects(service.upload({ tenantId, plan: "standard", fileName: "catalog.png", mimeType: "image/png", body: png }), (error) => error.code === "media_processing_output_invalid");
  assert.equal(objects.size, 0);
});

test("media deletion removes object, marks metadata deleted and releases quota atomically", async () => {
  const { service, tenantId, state, rows, objects } = fixture();
  const uploaded = await service.upload({ tenantId, plan: "standard", fileName: "catalog.png", mimeType: "image/png", body: png });
  const result = await service.remove({ tenantId, assetId: uploaded.id });
  assert.equal(result.deleted, true);
  assert.equal(rows[0].status, "deleted");
  assert.equal(state.usedBytes, 0);
  assert.equal(state.imageCount, 0);
  assert.equal(objects.size, 0);
});

test("partial object deletion can be retried without double-releasing quota", async () => {
  const { service, tenantId, state, rows, storage } = fixture();
  const uploaded = await service.upload({ tenantId, plan: "standard", fileName: "catalog.png", mimeType: "image/png", body: png });
  const originalDelete = storage.deleteObject;
  let failOnce = true;
  storage.deleteObject = async ({ key }) => {
    if (failOnce) {
      failOnce = false;
      throw new Error("simulated object storage outage");
    }
    return originalDelete({ key });
  };
  await assert.rejects(service.remove({ tenantId, assetId: uploaded.id }));
  assert.equal(rows[0].status, "deleting");
  assert.equal(state.usedBytes, png.length);
  assert.equal(state.imageCount, 1);
  await service.remove({ tenantId, assetId: uploaded.id });
  assert.equal(rows[0].status, "deleted");
  assert.equal(state.usedBytes, 0);
  assert.equal(state.imageCount, 0);
});

test("failed multi-object upload cleans prior objects and releases reserved quota", async () => {
  const { service, tenantId, state, objects, storage } = fixture({ processor: {
    processImage: async ({ body, mimeType }) => ({ body, mimeType, derived: [{ body, mimeType, suffix: "thumbnail" }] }),
    inspectVideo: async () => ({ durationSeconds: 10 })
  } });
  const originalPut = storage.putObject;
  let calls = 0;
  storage.putObject = async (args) => {
    calls += 1;
    if (calls === 2) throw new Error("simulated second-object upload failure");
    return originalPut(args);
  };
  await assert.rejects(service.upload({ tenantId, plan: "standard", fileName: "catalog.png", mimeType: "image/png", body: png }));
  assert.equal(objects.size, 0);
  assert.equal(state.usedBytes, 0);
  assert.equal(state.reservedBytes, 0);
  assert.equal(state.reservedImages, 0);
});


test("media usage exposes the correct quota warning level without deleting files", async () => {
  const { service, tenantId, state } = fixture({ usage: { usedBytes: Math.ceil(1024 ** 3 * 0.9), imageCount: 1 } });
  const usage = await service.usage({ tenantId, plan: "standard" });
  assert.equal(usage.alertLevel, "strong_warning");
  assert.equal(state.imageCount, 1);
});

test("media usage threshold transition emits one notification event and persists the alert level", async () => {
  const events = [];
  const { service, tenantId, state } = fixture({
    usage: { usedBytes: Math.ceil(1024 ** 3 * 0.5) },
    onQuotaThreshold: async (event) => events.push(event)
  });
  await service.upload({ tenantId, plan: "standard", fileName: "catalog.png", mimeType: "image/png", body: png });
  assert.equal(state.alertLevel, "dashboard");
  assert.equal(events.length, 1);
  assert.equal(events[0].level, "dashboard");
  await service.publishUsageThreshold({ tenantId, plan: "standard" });
  assert.equal(events.length, 1);
});

test("quota alert enqueue failure is retried and cannot turn a committed upload into an error", async () => {
  let attempts = 0;
  const threshold = Math.ceil(1024 ** 3 * 0.5);
  const { service, tenantId, state, rows } = fixture({
    usage: { usedBytes: threshold - png.length },
    onQuotaThreshold: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("temporary_outbox_failure");
    }
  });
  const uploaded = await service.upload({
    tenantId, plan: "standard", fileName: "threshold.png", mimeType: "image/png", body: png
  });
  assert.ok(uploaded.id);
  assert.equal(rows.length, 1, "the media transaction must remain committed");
  assert.equal(state.alertLevel, undefined, "failed enqueue must not mark the threshold as delivered");
  assert.equal(attempts, 1);

  await service.publishUsageThreshold({ tenantId, plan: "standard" });
  assert.equal(attempts, 2, "the next attempt must retry the failed outbox enqueue");
  assert.equal(state.alertLevel, "dashboard");
});
test("media download is tenant-scoped and returns the stored object only for active metadata", async () => {
  const { service, tenantId } = fixture();
  const uploaded = await service.upload({ tenantId, plan: "standard", fileName: "catalog.png", mimeType: "image/png", body: png });
  const download = await service.get({ tenantId, assetId: uploaded.id });
  assert.equal(download.contentType, "image/png");
  assert.equal(download.contentLength, png.length);
  const downloaded = Buffer.isBuffer(download.body) ? download.body : await (async () => { const chunks = []; for await (const chunk of download.body) chunks.push(Buffer.from(chunk)); return Buffer.concat(chunks); })();
  assert.deepEqual(downloaded, png);
  await assert.rejects(service.get({ tenantId: new ObjectId(), assetId: uploaded.id }), (error) => error.code === "media_not_found");
});
