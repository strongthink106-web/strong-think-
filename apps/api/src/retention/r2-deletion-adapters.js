import { createHash } from "node:crypto";

const SAFE_LIFECYCLE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,159}$/;
const SAFE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function validateTombstone(entry) {
  if (!entry || typeof entry !== "object") throw new TypeError("Invalid deletion tombstone");
  if (typeof entry.tenantId !== "string" || !/^[a-f0-9]{24}$/i.test(entry.tenantId)) throw new TypeError("Invalid tombstone tenantId");
  if (typeof entry.tenantSlug !== "string" || !SAFE_SLUG.test(entry.tenantSlug)) throw new TypeError("Invalid tombstone tenantSlug");
  if (typeof entry.lifecycleKey !== "string" || !SAFE_LIFECYCLE.test(entry.lifecycleKey)) throw new TypeError("Invalid tombstone lifecycleKey");
  for (const field of ["deletedAt", "backupRetentionEndsAt"]) {
    if (!(entry[field] instanceof Date) || !Number.isFinite(entry[field].getTime())) throw new TypeError("Invalid tombstone " + field);
  }
}

async function readText(stream, maxBytes = 32_768) {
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
    const normalized = {
      tenantId: entry.tenantId.toLowerCase(),
      tenantSlug: entry.tenantSlug,
      lifecycleKey: entry.lifecycleKey,
      deletedAt: entry.deletedAt.toISOString(),
      backupRetentionEndsAt: entry.backupRetentionEndsAt.toISOString()
    };
    const body = Buffer.from(JSON.stringify(normalized));
    const key = prefix + "/" + normalized.tenantId + "/" + encodeURIComponent(normalized.lifecycleKey) + ".json";
    await storage.putObject({
      key,
      body,
      contentLength: body.length,
      contentType: "application/json",
      sha256: createHash("sha256").update(body).digest("hex"),
      metadata: { "record-type": "tenant-deletion-tombstone", "tenant-id": normalized.tenantId }
    });
    return { recorded: true, key };
  }

  async function list() {
    const entries = [];
    const tenantIds = new Set();
    let continuationToken;
    do {
      const page = await storage.listObjects({ prefix: prefix + "/", continuationToken });
      if (!page || !Array.isArray(page.keys)) throw new Error("deletion_tombstone_listing_failed");
      for (const key of page.keys) {
        if (!key.startsWith(prefix + "/") || !key.endsWith(".json")) continue;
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
          backupRetentionEndsAt: new Date(parsed.backupRetentionEndsAt)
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

  return Object.freeze({ write, list, remove });
}

export function createR2MediaDeletionAdapter({ storage, concurrency = 5 }) {
  if (!storage || typeof storage.deleteObject !== "function") throw new TypeError("R2 media deletion storage is incomplete");
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 20) throw new TypeError("Invalid deletion concurrency");
  return async function deleteMediaObjects({ objectKeys }) {
    if (!Array.isArray(objectKeys) || objectKeys.some((key) => typeof key !== "string" || key.length < 1 || key.length > 1024)) {
      throw new TypeError("Invalid media object keys");
    }
    const deletedObjectKeys = [];
    let next = 0;
    const workers = Array.from({ length: Math.min(concurrency, objectKeys.length) }, async () => {
      while (next < objectKeys.length) {
        const index = next++;
        const result = await storage.deleteObject({ key: objectKeys[index] });
        if (result?.deleted === true || result?.alreadyAbsent === true) deletedObjectKeys.push(objectKeys[index]);
      }
    });
    await Promise.all(workers);
    return { deletedObjectKeys };
  };
}
