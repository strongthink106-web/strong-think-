import { createHash } from "node:crypto";

const SAFE_LIFECYCLE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,159}$/;
const SAFE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const SAFE_REASON = /^[a-z0-9][a-z0-9._:-]{0,63}$/i;

function validateLegalHoldMarker(entry) {
  if (!entry || typeof entry !== "object") throw new TypeError("Invalid legal-hold marker");
  if (typeof entry.tenantId !== "string" || !/^[a-f0-9]{24}$/i.test(entry.tenantId)) throw new TypeError("Invalid legal-hold tenantId");
  if (typeof entry.tenantSlug !== "string" || !SAFE_SLUG.test(entry.tenantSlug)) throw new TypeError("Invalid legal-hold tenantSlug");
  if (typeof entry.lifecycleKey !== "string" || !SAFE_LIFECYCLE.test(entry.lifecycleKey)) throw new TypeError("Invalid legal-hold lifecycleKey");
  if (typeof entry.reasonCode !== "string" || !SAFE_REASON.test(entry.reasonCode)) throw new TypeError("Invalid legal-hold reasonCode");
  if (entry.state !== undefined && !["active", "released"].includes(entry.state)) throw new TypeError("Invalid legal-hold state");
  for (const field of ["suspendedAt", "retentionEndsAt", "backupRetentionEndsAt", "placedAt"]) {
    if (!(entry[field] instanceof Date) || !Number.isFinite(entry[field].getTime())) throw new TypeError("Invalid legal-hold " + field);
  }
  if (entry.state === "released" && (!(entry.releasedAt instanceof Date) || !Number.isFinite(entry.releasedAt.getTime()))) {
    throw new TypeError("Invalid legal-hold releasedAt");
  }
}

function validateTombstone(entry) {
  if (!entry || typeof entry !== "object") throw new TypeError("Invalid deletion tombstone");
  if (typeof entry.tenantId !== "string" || !/^[a-f0-9]{24}$/i.test(entry.tenantId)) throw new TypeError("Invalid tombstone tenantId");
  if (typeof entry.tenantSlug !== "string" || !SAFE_SLUG.test(entry.tenantSlug)) throw new TypeError("Invalid tombstone tenantSlug");
  if (typeof entry.lifecycleKey !== "string" || !SAFE_LIFECYCLE.test(entry.lifecycleKey)) throw new TypeError("Invalid tombstone lifecycleKey");
  for (const field of ["deletedAt", "backupRetentionEndsAt"]) {
    if (!(entry[field] instanceof Date) || !Number.isFinite(entry[field].getTime())) throw new TypeError("Invalid tombstone " + field);
  }
  if (entry.backupRetentionEndsAt < entry.deletedAt) throw new TypeError("Invalid tombstone retention window");
  const mediaKeys = entry.retainedMediaObjectKeys ?? [];
  if (!Array.isArray(mediaKeys) || mediaKeys.length > 5000 || mediaKeys.some((key) => typeof key !== "string" || key.length < 1 || key.length > 1024) || new Set(mediaKeys).size !== mediaKeys.length) throw new TypeError("Invalid tombstone retained media keys");
}

async function readText(stream, maxBytes = 1_048_576) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new Error("deletion_tombstone_too_large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function createR2DeletionTombstoneStore({ storage, prefix = "strong-think-mastermind/deletion-tombstones" }) {
  if (!storage || typeof storage.putObject !== "function" || typeof storage.getObject !== "function" ||
      typeof storage.listObjects !== "function" || typeof storage.deleteObject !== "function") {
    throw new TypeError("R2 tombstone storage adapter is incomplete");
  }
  if (typeof prefix !== "string" || !/^[a-z0-9][a-z0-9/-]{2,180}$/i.test(prefix) || prefix.endsWith("/")) throw new TypeError("Invalid tombstone prefix");

  async function write(entry) {
    validateTombstone(entry);
    const key = prefix + "/" + entry.tenantId.toLowerCase() + "/" + encodeURIComponent(entry.lifecycleKey) + ".json";
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const existingObject = await storage.getObject({ key });
      let normalized = {
        tenantId: entry.tenantId.toLowerCase(),
        tenantSlug: entry.tenantSlug,
        lifecycleKey: entry.lifecycleKey,
        deletedAt: entry.deletedAt,
        backupRetentionEndsAt: entry.backupRetentionEndsAt,
        retainedMediaObjectKeys: [...(entry.retainedMediaObjectKeys ?? [])]
      };
      let condition;
      if (existingObject?.found && existingObject.body) {
        let parsed;
        try { parsed = JSON.parse(await readText(existingObject.body)); }
        catch { throw new Error("deletion_tombstone_invalid_json"); }
        const existing = {
          tenantId: parsed.tenantId,
          tenantSlug: parsed.tenantSlug,
          lifecycleKey: parsed.lifecycleKey,
          deletedAt: new Date(parsed.deletedAt),
          backupRetentionEndsAt: new Date(parsed.backupRetentionEndsAt),
          retainedMediaObjectKeys: parsed.retainedMediaObjectKeys ?? []
        };
        validateTombstone(existing);
        if (existing.tenantId.toLowerCase() !== normalized.tenantId || existing.lifecycleKey !== normalized.lifecycleKey) throw new Error("deletion_tombstone_identity_conflict");
        if (typeof existingObject.etag !== "string" || !existingObject.etag) throw new Error("deletion_tombstone_etag_unavailable");
        normalized = {
          ...normalized,
          deletedAt: existing.deletedAt > normalized.deletedAt ? existing.deletedAt : normalized.deletedAt,
          backupRetentionEndsAt: existing.backupRetentionEndsAt > normalized.backupRetentionEndsAt ? existing.backupRetentionEndsAt : normalized.backupRetentionEndsAt,
          retainedMediaObjectKeys: [...new Set([...existing.retainedMediaObjectKeys, ...normalized.retainedMediaObjectKeys])]
        };
        condition = { ifMatch: existingObject.etag };
      } else {
        condition = { ifNoneMatch: "*" };
      }
      validateTombstone(normalized);
      const body = Buffer.from(JSON.stringify({
        ...normalized,
        deletedAt: normalized.deletedAt.toISOString(),
        backupRetentionEndsAt: normalized.backupRetentionEndsAt.toISOString()
      }));
      try {
        await storage.putObject({
          key,
          body,
          contentLength: body.length,
          contentType: "application/json",
          sha256: createHash("sha256").update(body).digest("hex"),
          metadata: { "record-type": "tenant-deletion-tombstone", "tenant-id": normalized.tenantId },
          ...condition
        });
        return { recorded: true, key, retainedMediaObjectCount: normalized.retainedMediaObjectKeys.length };
      } catch (error) {
        if (error?.message !== "r2_conditional_write_conflict" || attempt === 7) {
          if (error?.message === "r2_conditional_write_conflict") throw new Error("deletion_tombstone_concurrent_update");
          throw error;
        }
      }
    }
    throw new Error("deletion_tombstone_concurrent_update");
  }

  async function list() {
    const entries = [];
    const tenantIds = new Set();
    let continuationToken;
    do {
      const page = await storage.listObjects({ prefix: prefix + "/", continuationToken });
      if (!page || !Array.isArray(page.keys)) throw new Error("deletion_tombstone_listing_failed");
      for (const key of page.keys) {
        if (!key.startsWith(prefix + "/") || key.startsWith(prefix + "/legal-holds/") || !key.endsWith(".json")) continue;
        const object = await storage.getObject({ key });
        if (!object?.found || !object.body) throw new Error("deletion_tombstone_object_missing");
        let parsed;
        try { parsed = JSON.parse(await readText(object.body)); }
        catch { throw new Error("deletion_tombstone_invalid_json"); }
        const tombstone = {
          tenantId: parsed.tenantId,
          tenantSlug: parsed.tenantSlug,
          lifecycleKey: parsed.lifecycleKey,
          deletedAt: new Date(parsed.deletedAt),
          backupRetentionEndsAt: new Date(parsed.backupRetentionEndsAt),
          retainedMediaObjectKeys: parsed.retainedMediaObjectKeys ?? []
        };
        validateTombstone(tombstone);
        const expectedKey = prefix + "/" + tombstone.tenantId.toLowerCase() + "/" + encodeURIComponent(tombstone.lifecycleKey) + ".json";
        if (key !== expectedKey) throw new Error("deletion_tombstone_key_mismatch");
        const normalizedTenantId = tombstone.tenantId.toLowerCase();
        if (tenantIds.has(normalizedTenantId)) throw new Error("deletion_tombstone_duplicate_tenant");
        tenantIds.add(normalizedTenantId);
        entries.push(tombstone);
        if (entries.length > 100_000) throw new Error("deletion_tombstone_limit_exceeded");
      }
      continuationToken = page.nextContinuationToken ?? null;
    } while (continuationToken);
    return entries;
  }

  async function remove({ tenantId, lifecycleKey }) {
    if (typeof tenantId !== "string" || !/^[a-f0-9]{24}$/i.test(tenantId)) throw new TypeError("Invalid tombstone tenantId");
    if (typeof lifecycleKey !== "string" || !SAFE_LIFECYCLE.test(lifecycleKey)) throw new TypeError("Invalid tombstone lifecycleKey");
    const key = prefix + "/" + tenantId.toLowerCase() + "/" + encodeURIComponent(lifecycleKey) + ".json";
    const result = await storage.deleteObject({ key });
    if (!result || (result.deleted !== true && result.alreadyAbsent !== true)) throw new Error("deletion_tombstone_removal_unconfirmed");
    return { deleted: result.deleted === true, alreadyAbsent: result.alreadyAbsent === true };
  }

  async function writeLegalHold(entry) {
    validateLegalHoldMarker(entry);
    const normalized = {
      tenantId: entry.tenantId.toLowerCase(),
      tenantSlug: entry.tenantSlug,
      lifecycleKey: entry.lifecycleKey,
      reasonCode: entry.reasonCode,
      state: "active",
      suspendedAt: entry.suspendedAt.toISOString(),
      retentionEndsAt: entry.retentionEndsAt.toISOString(),
      backupRetentionEndsAt: entry.backupRetentionEndsAt.toISOString(),
      placedAt: entry.placedAt.toISOString()
    };
    const key = prefix + "/legal-holds/" + normalized.tenantId + "/" + encodeURIComponent(normalized.lifecycleKey) + ".json";
    const body = Buffer.from(JSON.stringify(normalized));
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const existingObject = await storage.getObject({ key });
      let condition;
      if (existingObject?.found && existingObject.body) {
        let existing;
        try { existing = JSON.parse(await readText(existingObject.body)); }
        catch { throw new Error("legal_hold_marker_invalid_json"); }
        const existingMarker = {
          ...existing,
          suspendedAt: new Date(existing.suspendedAt),
          retentionEndsAt: new Date(existing.retentionEndsAt),
          backupRetentionEndsAt: new Date(existing.backupRetentionEndsAt),
          placedAt: new Date(existing.placedAt),
          ...(existing.releasedAt ? { releasedAt: new Date(existing.releasedAt) } : {})
        };
        validateLegalHoldMarker(existingMarker);
        if (existingMarker.tenantId.toLowerCase() !== normalized.tenantId ||
            existingMarker.lifecycleKey !== normalized.lifecycleKey) {
          throw new Error("legal_hold_marker_identity_mismatch");
        }
        if ((existingMarker.state === "released" && existingMarker.releasedAt >= entry.placedAt) ||
            (existingMarker.state !== "released" && existingMarker.placedAt > entry.placedAt)) {
          throw new Error("stale_legal_hold_marker_write");
        }
        if (typeof existingObject.etag !== "string" || !existingObject.etag) {
          throw new Error("legal_hold_marker_etag_unavailable");
        }
        condition = { ifMatch: existingObject.etag };
      } else {
        condition = { ifNoneMatch: "*" };
      }
      try {
        await storage.putObject({
          key,
          body,
          contentLength: body.length,
          contentType: "application/json",
          sha256: createHash("sha256").update(body).digest("hex"),
          metadata: { "record-type": "tenant-legal-hold", "tenant-id": normalized.tenantId },
          ...condition
        });
        return { recorded: true, key };
      } catch (error) {
        if (error?.message !== "r2_conditional_write_conflict" || attempt === 7) {
          if (error?.message === "r2_conditional_write_conflict") throw new Error("legal_hold_marker_concurrent_update");
          throw error;
        }
      }
    }
    throw new Error("legal_hold_marker_concurrent_update");
  }

  async function listLegalHoldMarkers() {
    const entries = [];
    const identities = new Set();
    const tenantIds = new Set();
    let continuationToken;
    do {
      const page = await storage.listObjects({ prefix: prefix + "/legal-holds/", continuationToken });
      if (!page || !Array.isArray(page.keys)) throw new Error("legal_hold_listing_failed");
      for (const key of page.keys) {
        if (!key.startsWith(prefix + "/legal-holds/") || !key.endsWith(".json")) continue;
        const object = await storage.getObject({ key });
        if (!object?.found || !object.body) throw new Error("legal_hold_marker_missing");
        let parsed;
        try { parsed = JSON.parse(await readText(object.body)); }
        catch { throw new Error("legal_hold_marker_invalid_json"); }
        const marker = {
          tenantId: parsed.tenantId,
          tenantSlug: parsed.tenantSlug,
          lifecycleKey: parsed.lifecycleKey,
          reasonCode: parsed.reasonCode,
          state: parsed.state ?? "active",
          suspendedAt: new Date(parsed.suspendedAt),
          retentionEndsAt: new Date(parsed.retentionEndsAt),
          backupRetentionEndsAt: new Date(parsed.backupRetentionEndsAt),
          placedAt: new Date(parsed.placedAt),
          ...(parsed.releasedAt ? { releasedAt: new Date(parsed.releasedAt) } : {})
        };
        validateLegalHoldMarker(marker);
        const expectedKey = prefix + "/legal-holds/" + marker.tenantId.toLowerCase() + "/" + encodeURIComponent(marker.lifecycleKey) + ".json";
        if (key !== expectedKey) throw new Error("legal_hold_marker_key_mismatch");
        const normalizedTenantId = marker.tenantId.toLowerCase();
        const identity = normalizedTenantId + ":" + marker.lifecycleKey;
        if (identities.has(identity) || tenantIds.has(normalizedTenantId)) throw new Error("legal_hold_marker_duplicate");
        identities.add(identity);
        tenantIds.add(normalizedTenantId);
        entries.push(marker);
        if (entries.length > 100_000) throw new Error("legal_hold_marker_limit_exceeded");
      }
      continuationToken = page.nextContinuationToken ?? null;
    } while (continuationToken);
    return entries;
  }

  async function listLegalHolds() {
    return (await listLegalHoldMarkers()).filter((marker) => marker.state === "active");
  }

  async function removeLegalHold({ tenantId, lifecycleKey, releasedAt = new Date() }) {
    if (typeof tenantId !== "string" || !/^[a-f0-9]{24}$/i.test(tenantId)) throw new TypeError("Invalid legal-hold tenantId");
    if (typeof lifecycleKey !== "string" || !SAFE_LIFECYCLE.test(lifecycleKey)) throw new TypeError("Invalid legal-hold lifecycleKey");
    if (!(releasedAt instanceof Date) || !Number.isFinite(releasedAt.getTime())) throw new TypeError("Invalid legal-hold releasedAt");
    const key = prefix + "/legal-holds/" + tenantId.toLowerCase() + "/" + encodeURIComponent(lifecycleKey) + ".json";
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const object = await storage.getObject({ key });
      if (!object?.found || !object.body) return { alreadyAbsent: true };
      let existing;
      try { existing = JSON.parse(await readText(object.body)); }
      catch { throw new Error("legal_hold_marker_invalid_json"); }
      const existingMarker = {
        ...existing,
        suspendedAt: new Date(existing.suspendedAt),
        retentionEndsAt: new Date(existing.retentionEndsAt),
        backupRetentionEndsAt: new Date(existing.backupRetentionEndsAt),
        placedAt: new Date(existing.placedAt),
        ...(existing.releasedAt ? { releasedAt: new Date(existing.releasedAt) } : {})
      };
      validateLegalHoldMarker(existingMarker);
      if (existingMarker.tenantId.toLowerCase() !== tenantId.toLowerCase() ||
          existingMarker.lifecycleKey !== lifecycleKey) {
        throw new Error("legal_hold_marker_identity_mismatch");
      }
      if (existingMarker.state === "released") return { alreadyAbsent: true };
      if (existingMarker.placedAt > releasedAt) return { active: true };
      if (typeof object.etag !== "string" || !object.etag) throw new Error("legal_hold_marker_etag_unavailable");
      const released = { ...existing, state: "released", releasedAt: releasedAt.toISOString() };
      const body = Buffer.from(JSON.stringify(released));
      try {
        await storage.putObject({
          key,
          body,
          contentLength: body.length,
          contentType: "application/json",
          sha256: createHash("sha256").update(body).digest("hex"),
          metadata: { "record-type": "tenant-legal-hold-release", "tenant-id": tenantId.toLowerCase() },
          ifMatch: object.etag
        });
        return { released: true };
      } catch (error) {
        if (error?.message !== "r2_conditional_write_conflict" || attempt === 7) {
          if (error?.message === "r2_conditional_write_conflict") throw new Error("legal_hold_marker_concurrent_update");
          throw error;
        }
      }
    }
    throw new Error("legal_hold_marker_concurrent_update");
  }

  return Object.freeze({ write, list, remove, writeLegalHold, listLegalHolds, listLegalHoldMarkers, removeLegalHold });
}

export function createR2MediaDeletionAdapter({ storage, concurrency = 5 }) {
  if (!storage || typeof storage.deleteObject !== "function" ||
      (typeof storage.headObject !== "function" && typeof storage.getObject !== "function")) {
    throw new TypeError("R2 media retention storage is incomplete");
  }
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 20) throw new TypeError("Invalid deletion concurrency");
  return async function deleteMediaObjects({ objectKeys, permanently = false }) {
    if (!Array.isArray(objectKeys) || objectKeys.length > 5000 ||
        objectKeys.some((key) => typeof key !== "string" || key.length < 1 || key.length > 1024) ||
        new Set(objectKeys).size !== objectKeys.length) throw new TypeError("Invalid media object keys");
    const deletedObjectKeys = [];
    const retainedObjectKeys = [];
    let next = 0;
    const workers = Array.from({ length: Math.min(concurrency, objectKeys.length) }, async () => {
      while (next < objectKeys.length) {
        const key = objectKeys[next++];
        if (permanently) {
          const result = await storage.deleteObject({ key });
          if (result?.deleted === true || result?.alreadyAbsent === true) deletedObjectKeys.push(key);
          continue;
        }
        let exists = false;
        if (typeof storage.headObject === "function") {
          exists = (await storage.headObject({ key }))?.found === true;
        } else {
          const result = await storage.getObject({ key });
          exists = result?.found === true;
          result?.body?.destroy?.();
        }
        deletedObjectKeys.push(key);
        if (exists) retainedObjectKeys.push(key);
      }
    });
    await Promise.all(workers);
    return permanently ? { deletedObjectKeys } : { deletedObjectKeys, retainedObjectKeys };
  };
}
