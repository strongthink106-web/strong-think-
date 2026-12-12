import { createHash, randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";

const PLANS = Object.freeze({
  standard: Object.freeze({ bytes: 1024 ** 3, images: 110, videos: 10 }),
  premium: Object.freeze({ bytes: 3 * 1024 ** 3, images: 300, videos: 40 })
});
const MIME = Object.freeze({
  "image/jpeg": { kind: "image", extensions: [".jpg", ".jpeg"] },
  "image/png": { kind: "image", extensions: [".png"] },
  "image/webp": { kind: "image", extensions: [".webp"] },
  "video/mp4": { kind: "video", extensions: [".mp4"] },
  "video/webm": { kind: "video", extensions: [".webm"] }
});
const MAX_VIDEO_SECONDS = 120;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES = 256 * 1024 * 1024;
const VERSION = 1;

export class MediaError extends Error {
  constructor(code, statusCode = 400) {
    super(code);
    this.name = "MediaError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

function objectId(value) {
  if (value instanceof ObjectId) return value;
  if (typeof value === "string" && /^[a-f0-9]{24}$/i.test(value)) return new ObjectId(value);
  throw new MediaError("invalid_tenant_id");
}

function inspectSignature(buffer, mimeType) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  if (mimeType === "image/jpeg") return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (mimeType === "image/png") return buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  if (mimeType === "image/webp") return buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP";
  if (mimeType === "video/mp4") return buffer.toString("ascii", 4, 8) === "ftyp";
  if (mimeType === "video/webm") return buffer.subarray(0, 4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3]));
  return false;
}

function safeName(value) {
  if (typeof value !== "string" || value.length > 180) throw new MediaError("invalid_file_name");
  const name = value.normalize("NFKC").replaceAll("/", "").replaceAll("\\", "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!name || name === "." || name === "..") throw new MediaError("invalid_file_name");
  return name;
}

function normalizePlan(value) {
  const plan = String(value ?? "").toLowerCase();
  if (!Object.hasOwn(PLANS, plan)) throw new MediaError("media_plan_unavailable", 403);
  return plan;
}

function quotaError(usage, limits, kind, bytes) {
  if (usage.usedBytes + usage.reservedBytes + bytes > limits.bytes) return "storage_quota_exceeded";
  if (kind === "image" && usage.imageCount + usage.reservedImages + 1 > limits.images) return "image_count_quota_exceeded";
  if (kind === "video" && usage.videoCount + usage.reservedVideos + 1 > limits.videos) return "video_count_quota_exceeded";
  return null;
}

export function createMediaService({ db, storage, processor, onQuotaThreshold = async () => {}, now = () => new Date(), maxImageBytes = MAX_IMAGE_BYTES, maxVideoBytes = MAX_VIDEO_BYTES }) {
  if (!db || typeof db.collection !== "function") throw new TypeError("media_database_required");
  if (!storage || typeof storage.putObject !== "function" || typeof storage.getObject !== "function" || typeof storage.deleteObject !== "function") throw new TypeError("media_object_storage_required");
  if (!processor || typeof processor.processImage !== "function" || typeof processor.inspectVideo !== "function") throw new TypeError("media_processor_required");
  const assets = db.collection("media_assets");
  const usageCollection = db.collection("media_usage");

  async function ensureUsage(tenant) {
    await usageCollection.updateOne(
      { tenantId: tenant },
      { $setOnInsert: { tenantId: tenant, usedBytes: 0, reservedBytes: 0, imageCount: 0, videoCount: 0, reservedImages: 0, reservedVideos: 0, createdAt: now(), updatedAt: now(), schemaVersion: VERSION } },
      { upsert: true }
    );
  }

  async function reserve({ tenantId, plan, kind, bytes }) {
    const tenant = objectId(tenantId);
    const normalizedPlan = normalizePlan(plan);
    const limits = PLANS[normalizedPlan];
    await ensureUsage(tenant);
    const current = await usageCollection.findOne({ tenantId: tenant });
    if (!current) throw new MediaError("media_usage_unavailable", 503);
    const reason = quotaError(current, limits, kind, bytes);
    if (reason) throw new MediaError(reason, 413);
    const filter = {
      tenantId: tenant,
      $expr: { $and: [
        { $lte: [{ $add: ["$usedBytes", "$reservedBytes", bytes] }, limits.bytes] },
        ...(kind === "image" ? [{ $lt: [{ $add: ["$imageCount", "$reservedImages"] }, limits.images] }] : []),
        ...(kind === "video" ? [{ $lt: [{ $add: ["$videoCount", "$reservedVideos"] }, limits.videos] }] : [])
      ] }
    };
    const update = { $inc: { reservedBytes: bytes, ...(kind === "image" ? { reservedImages: 1 } : { reservedVideos: 1 }) }, $set: { updatedAt: now() } };
    const result = await usageCollection.findOneAndUpdate(filter, update, { returnDocument: "after" });
    if (!result) throw new MediaError("media_quota_race_lost", 413);
    return { tenant, kind, bytes, reservationId: randomUUID() };
  }

  async function release(reservation, commit = false, session) {
    const inc = {
      reservedBytes: -reservation.bytes,
      ...(reservation.kind === "image" ? { reservedImages: -1 } : { reservedVideos: -1 })
    };
    if (commit) {
      inc.usedBytes = reservation.bytes;
      inc[reservation.kind === "image" ? "imageCount" : "videoCount"] = 1;
    }
    const result = await usageCollection.updateOne({
      tenantId: reservation.tenant,
      reservedBytes: { $gte: reservation.bytes },
      ...(reservation.kind === "image" ? { reservedImages: { $gte: 1 } } : { reservedVideos: { $gte: 1 } })
    }, { $inc: inc, $set: { updatedAt: now() } }, session ? { session } : {});
    if (result.matchedCount !== 1) throw new MediaError("media_reservation_reconciliation_required", 503);
  }

  async function upload({ tenantId, plan, fileName, mimeType, body }) {
    const name = safeName(fileName);
    const descriptor = MIME[mimeType];
    if (!descriptor || !Buffer.isBuffer(body) || !inspectSignature(body, mimeType)) throw new MediaError("unsupported_or_invalid_media");
    const maxBytes = descriptor.kind === "image" ? maxImageBytes : maxVideoBytes;
    if (body.length < 1 || body.length > maxBytes) throw new MediaError("media_file_size_invalid", 413);

    let processed;
    if (descriptor.kind === "image") {
      try {
        processed = await processor.processImage({ body, mimeType, maxBytes });
      } catch {
        throw new MediaError("image_processing_failed", 422);
      }
      if (!processed || !Buffer.isBuffer(processed.body) || !Array.isArray(processed.derived ?? [])) throw new MediaError("image_processing_failed", 422);
    } else {
      let inspected;
      try {
        inspected = await processor.inspectVideo({ body, mimeType, maxDurationSeconds: MAX_VIDEO_SECONDS });
      } catch {
        throw new MediaError("video_duration_invalid", 422);
      }
      if (!inspected || !Number.isFinite(inspected.durationSeconds) || inspected.durationSeconds <= 0 || inspected.durationSeconds > MAX_VIDEO_SECONDS) {
        throw new MediaError("video_duration_invalid", 422);
      }
      processed = { body, mimeType, derived: [], durationSeconds: inspected.durationSeconds };
    }

    const variants = [{ body: processed.body, mimeType: processed.mimeType ?? mimeType, suffix: "original" }, ...(processed.derived ?? [])];
    if (variants.length > 101 || variants.some((item) =>
      !Buffer.isBuffer(item.body) ||
      !Object.hasOwn(MIME, item.mimeType) ||
      MIME[item.mimeType].kind !== (descriptor.kind === "video" ? "video" : "image") ||
      !inspectSignature(item.body, item.mimeType) ||
      typeof item.suffix !== "string" ||
      !/^[a-z0-9_-]{1,32}$/.test(item.suffix)
    )) {
      throw new MediaError("media_processing_output_invalid", 422);
    }
    if (descriptor.kind === "video" && (variants.length !== 1 || variants[0].mimeType !== mimeType)) {
      throw new MediaError("media_processing_output_invalid", 422);
    }
    const totalBytes = variants.reduce((sum, item) => sum + item.body.length, 0);
    const reservation = await reserve({ tenantId, plan, kind: descriptor.kind, bytes: totalBytes });
    const id = new ObjectId();
    const root = "tenants/" + reservation.tenant.toHexString() + "/media/" + id.toHexString();
    const uploadedKeys = [];
    let assetInserted = false;
    try {
      for (const item of variants) {
        const key = root + "/" + item.suffix;
        const sha256 = createHash("sha256").update(item.body).digest("hex");
        await storage.putObject({ key, body: item.body, contentLength: item.body.length, contentType: item.mimeType, sha256, metadata: { "tenant-id": reservation.tenant.toHexString(), "asset-id": id.toHexString(), "sha256": sha256 }, ifNoneMatch: "*" });
        uploadedKeys.push(key);
      }
      const createdAt = now();
      const extensionIndex = name.lastIndexOf(".");
      const storedFileName = descriptor.kind === "image"
        ? (extensionIndex > 0 ? name.slice(0, extensionIndex) : name) + ".webp"
        : name;
      const document = {
        _id: id, tenantId: reservation.tenant, fileName: storedFileName, kind: descriptor.kind,
        mimeType: variants[0].mimeType, bytes: totalBytes, originalBytes: variants[0].body.length, objectKey: uploadedKeys[0],
        derivedObjectKeys: uploadedKeys.slice(1), sha256: createHash("sha256").update(processed.body).digest("hex"),
        ...(processed.durationSeconds ? { durationSeconds: processed.durationSeconds } : {}),
        status: "active", createdAt, updatedAt: createdAt, schemaVersion: VERSION
      };
      const session = db.client?.startSession?.();
      if (!session) throw new MediaError("media_database_transaction_unavailable", 503);
      try {
        await session.withTransaction(async () => {
          await assets.insertOne(document, { session });
          await release(reservation, true, session);
        });
        assetInserted = true;
      } finally {
        await session.endSession();
      }
      await publishUsageThreshold({ tenantId: reservation.tenant, plan }).catch(() => {});
      return { id: id.toHexString(), fileName: storedFileName, kind: descriptor.kind, mimeType: document.mimeType, bytes: totalBytes, durationSeconds: document.durationSeconds ?? null, createdAt };
    } catch (error) {
      if (!assetInserted) {
        for (const key of uploadedKeys.reverse()) {
          try { await storage.deleteObject({ key }); } catch { /* retained for orphan reconciliation */ }
        }
        try { await release(reservation, false); } catch { /* reservation reconciliation is surfaced by monitoring */ }
      }
      throw error;
    }
  }

  async function list({ tenantId, limit = 50, cursor } = {}) {
    const tenant = objectId(tenantId);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new MediaError("invalid_media_page_size");
    const filter = { tenantId: tenant, status: "active" };
    if (cursor) {
      if (!/^[a-f0-9]{24}$/i.test(cursor)) throw new MediaError("invalid_media_cursor");
      filter._id = { $lt: new ObjectId(cursor) };
    }
    const items = await assets.find(filter).sort({ _id: -1 }).limit(limit + 1).toArray();
    const hasMore = items.length > limit;
    return { items: items.slice(0, limit).map(({ _id, fileName, kind, mimeType, bytes, durationSeconds, createdAt }) => ({ id: _id.toHexString(), fileName, kind, mimeType, bytes, durationSeconds: durationSeconds ?? null, createdAt })), nextCursor: hasMore ? items[limit - 1]._id.toHexString() : null };
  }

  async function usage({ tenantId, plan }) {
    const tenant = objectId(tenantId);
    const normalizedPlan = normalizePlan(plan);
    const limits = PLANS[normalizedPlan];
    const current = await usageCollection.findOne({ tenantId: tenant }) ?? { usedBytes: 0, imageCount: 0, videoCount: 0, reservedBytes: 0, reservedImages: 0, reservedVideos: 0 };
    return {
      plan: normalizedPlan,
      usedBytes: current.usedBytes,
      reservedBytes: current.reservedBytes,
      imageCount: current.imageCount,
      videoCount: current.videoCount,
      limits,
      percent: Math.min(100, Math.floor(((current.usedBytes + current.reservedBytes) / limits.bytes) * 100)),
      alertLevel: ((current.usedBytes + current.reservedBytes) / limits.bytes) * 100 >= 100 ? "blocked" : ((current.usedBytes + current.reservedBytes) / limits.bytes) * 100 >= 90 ? "strong_warning" : ((current.usedBytes + current.reservedBytes) / limits.bytes) * 100 >= 80 ? "warning" : ((current.usedBytes + current.reservedBytes) / limits.bytes) * 100 >= 50 ? "dashboard" : "normal",
      thresholds: { dashboard: 50, warning: 80, strongWarning: 90, blockUploads: 100 }
    };
  }

  async function publishUsageThreshold({ tenantId, plan }) {
    const tenant = objectId(tenantId);
    const currentUsage = await usage({ tenantId: tenant, plan });
    const previous = await usageCollection.findOne({ tenantId: tenant });
    if (previous?.alertLevel === currentUsage.alertLevel) return currentUsage;
    if (currentUsage.alertLevel !== "normal") {
      try {
        await onQuotaThreshold({
          tenantId: tenant,
          level: currentUsage.alertLevel,
          percent: currentUsage.percent,
          usedBytes: currentUsage.usedBytes,
          reservedBytes: currentUsage.reservedBytes,
          limitBytes: currentUsage.limits.bytes,
          imageCount: currentUsage.imageCount,
          videoCount: currentUsage.videoCount
        });
      } catch {
        // Keep the previous persisted level so a later operation retries the
        // idempotent outbox enqueue instead of permanently losing the alert.
        return currentUsage;
      }
    }
    await usageCollection.updateOne(
      { tenantId: tenant, alertLevel: previous?.alertLevel ?? { $exists: false } },
      { $set: { alertLevel: currentUsage.alertLevel, updatedAt: now() } }
    );
    return currentUsage;
  }

  async function get({ tenantId, assetId }) {
    const tenant = objectId(tenantId);
    if (typeof assetId !== "string" || !/^[a-f0-9]{24}$/i.test(assetId)) throw new MediaError("invalid_media_id");
    const asset = await assets.findOne({ _id: new ObjectId(assetId), tenantId: tenant, status: "active" });
    if (!asset) throw new MediaError("media_not_found", 404);
    if (typeof asset.objectKey !== "string" || !asset.objectKey.startsWith("tenants/" + tenant.toHexString() + "/media/")) throw new MediaError("media_object_scope_invalid", 503);
    const object = await storage.getObject({ key: asset.objectKey });
    if (!object?.found || !object.body) throw new MediaError("media_object_unavailable", 503);
    return { body: object.body, fileName: asset.fileName, contentType: asset.mimeType, contentLength: asset.originalBytes ?? asset.bytes, id: asset._id.toHexString() };
  }

  async function remove({ tenantId, assetId, plan }) {
    const tenant = objectId(tenantId);
    if (typeof assetId !== "string" || !/^[a-f0-9]{24}$/i.test(assetId)) throw new MediaError("invalid_media_id");
    const asset = await assets.findOne({ _id: new ObjectId(assetId), tenantId: tenant, status: { $in: ["active", "deleting"] } });
    if (!asset) throw new MediaError("media_not_found", 404);
    if (asset.status === "active") {
      const claimed = await assets.updateOne(
        { _id: asset._id, tenantId: tenant, status: "active" },
        { $set: { status: "deleting", updatedAt: now() } }
      );
      if (claimed.matchedCount !== 1) throw new MediaError("media_delete_race", 409);
    }
    const keys = [asset.objectKey, ...(asset.derivedObjectKeys ?? [])];
    for (const key of keys) {
      if (!key.startsWith("tenants/" + tenant.toHexString() + "/media/")) throw new MediaError("media_object_scope_invalid", 503);
      const result = await storage.deleteObject({ key });
      if (result?.deleted !== true && result?.alreadyAbsent !== true) throw new MediaError("media_delete_unconfirmed", 503);
    }
    if (!db.client || typeof db.client.startSession !== "function") throw new MediaError("media_delete_transaction_unavailable", 503);
    const session = db.client.startSession();
    try {
      await session.withTransaction(async () => {
        const usageResult = await usageCollection.updateOne(
          { tenantId: tenant, usedBytes: { $gte: asset.bytes }, ...(asset.kind === "image" ? { imageCount: { $gte: 1 } } : { videoCount: { $gte: 1 } }) },
          { $inc: { usedBytes: -asset.bytes, [asset.kind === "image" ? "imageCount" : "videoCount"]: -1 }, $set: { updatedAt: now() } },
          { session }
        );
        if (usageResult.matchedCount !== 1) throw new MediaError("media_usage_reconciliation_required", 503);
        const result = await assets.updateOne(
          { _id: asset._id, tenantId: tenant, status: "deleting" },
          { $set: { status: "deleted", deletedAt: now(), updatedAt: now() } },
          { session }
        );
        if (result.matchedCount !== 1) throw new MediaError("media_delete_finalize_required", 503);
      });
    } finally {
      await session.endSession();
    }
    if (plan) await publishUsageThreshold({ tenantId: tenant, plan }).catch(() => {});
    return { deleted: true, id: assetId };
  }

  return Object.freeze({ upload, list, usage, get, remove, publishUsageThreshold });
}
