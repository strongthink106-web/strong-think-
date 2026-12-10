import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";

const ACTION_PATTERN = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
const FORBIDDEN_KEY = /password|secret|token|authorization|cookie|credential|otp|email|phone|address|uri|body|content|message/i;
const SENSITIVE_VALUE_PATTERNS = [
  /\\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}\\b/i,
  /(?:\\+?\\d[\\d\\s().-]{7,}\\d)/,
  /(?:https?:\\/\\/|www\\.)\\S+/i,
  /\\b(?:bearer\\s+|eyJ[A-Za-z0-9_-]{10,}\\.)/i
];

function objectIdOrNull(value, field) {
  if (value === undefined || value === null || value === "") return undefined;
  if (value instanceof ObjectId) return value;
  if (typeof value !== "string" || !/^[a-f0-9]{24}$/i.test(value)) {
    throw new TypeError(field + " must be a MongoDB ObjectId");
  }
  return new ObjectId(value);
}

export function sanitizeAuditMetadata(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Audit metadata must be an object");
  }
  const entries = Object.entries(input);
  if (entries.length > 30) throw new TypeError("Audit metadata has too many fields");
  const output = {};
  for (const [key, value] of entries) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,49}$/.test(key) || FORBIDDEN_KEY.test(key)) {
      throw new TypeError("Audit metadata contains a prohibited field");
    }
    if (typeof value === "string") {
      if (value.length > 200) throw new TypeError("Audit metadata value is too long");
      if (
        !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value) ||
        /^\\d{7,}$/.test(value) ||
        SENSITIVE_VALUE_PATTERNS.some((pattern) => pattern.test(value))
      ) {
        throw new TypeError("Audit metadata contains a prohibited sensitive value or non-machine string");
      }
      output[key] = value;
    } else if (typeof value === "number" && Number.isFinite(value)) {
      output[key] = value;
    } else if (typeof value === "boolean" || value === null) {
      output[key] = value;
    } else {
      throw new TypeError("Audit metadata supports only short scalar values");
    }
  }
  return output;
}

export function createAuditService({ db, now = () => new Date() }) {
  if (!db || typeof db.collection !== "function") throw new TypeError("Audit service requires MongoDB");
  const auditLogs = db.collection("audit_logs");
  const outbox = db.collection("outbox_events");

  async function append({
    actorType = "system", actorId, tenantId, action, targetType, targetId,
    reason, metadata = {}, requestId, session
  }) {
    if (!["system", "user", "owner"].includes(actorType)) throw new TypeError("Invalid audit actor type");
    if (typeof action !== "string" || !ACTION_PATTERN.test(action) || action.length > 100) {
      throw new TypeError("Invalid audit action");
    }
    const safeTopLevel = {
      targetType: (value) => /^[a-z][a-z0-9_.-]{0,49}$/.test(value),
      targetId: (value) => /^[a-f0-9]{24}$/i.test(value),
      reason: (value) => /^[a-z][a-z0-9_.-]{0,119}$/.test(value),
      requestId: (value) => /^[a-zA-Z0-9._:-]{1,100}$/.test(value)
    };
    for (const [field, value] of Object.entries({ targetType, targetId, reason, requestId })) {
      if (value !== undefined && (typeof value !== "string" || !safeTopLevel[field](value))) {
        throw new TypeError("Invalid audit " + field);
      }
    }
    const createdAt = now();
    const document = {
      actorType,
      action,
      metadata: sanitizeAuditMetadata(metadata),
      createdAt,
      schemaVersion: 1
    };
    const actor = objectIdOrNull(actorId, "actorId");
    const tenant = objectIdOrNull(tenantId, "tenantId");
    if (actor) document.actorId = actor;
    if (tenant) document.tenantId = tenant;
    if (targetType !== undefined) document.targetType = targetType;
    if (targetId !== undefined) document.targetId = targetId;
    if (reason !== undefined) document.reason = reason;
    if (requestId !== undefined) document.requestId = requestId;
    const result = await auditLogs.insertOne(document, session ? { session } : {});
    return { id: String(result.insertedId), createdAt };
  }

  async function recordEvent({
    eventType, tenantId, actorId, payload = {}, dedupeKey, availableAt, session
  }) {
    if (typeof eventType !== "string" || !ACTION_PATTERN.test(eventType) || eventType.length > 100) {
      throw new TypeError("Invalid outbox event type");
    }
    if (dedupeKey !== undefined && (typeof dedupeKey !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(dedupeKey))) {
      throw new TypeError("Invalid outbox deduplication key");
    }
    if (availableAt !== undefined && (!(availableAt instanceof Date) || !Number.isFinite(availableAt.getTime()))) {
      throw new TypeError("Invalid outbox availableAt");
    }
    const createdAt = now();
    const document = {
      eventId: randomUUID(),
      eventType,
      state: "pending",
      payload: sanitizeAuditMetadata(payload),
      attempts: 0,
      maxAttempts: 8,
      availableAt: availableAt instanceof Date ? availableAt : createdAt,
      createdAt,
      schemaVersion: 1
    };
    const tenant = objectIdOrNull(tenantId, "tenantId");
    const actor = objectIdOrNull(actorId, "actorId");
    if (tenant) document.tenantId = tenant;
    if (actor) document.actorId = actor;
    if (dedupeKey) document.dedupeKey = dedupeKey;
    try {
      const result = await outbox.insertOne(document, session ? { session } : {});
      return { id: String(result.insertedId), eventId: document.eventId, duplicate: false };
    } catch (error) {
      // A duplicate-key error aborts a MongoDB transaction. Do not attempt a
      // read in that failed transaction; let the caller retry/handle it safely.
      if (error?.code !== 11000 || !dedupeKey || session) throw error;
      const tenantScope = tenant ? { tenantId: tenant } : { tenantId: { $exists: false } };
      const existing = await outbox.findOne({ ...tenantScope, dedupeKey });
      if (!existing) throw error;
      return { id: String(existing._id), eventId: existing.eventId, duplicate: true };
    }
  }

  return Object.freeze({ append, recordEvent });
}
