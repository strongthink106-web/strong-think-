import { ObjectId } from "mongodb";
import { createAuditService } from "../audit/service.js";

const PURGE_COLLECTIONS = Object.freeze(["products", "categories", "inventory", "stock_movements", "customers", "integrations", "sync_jobs", "theme_configs", "store_settings", "stores", "memberships"]);
const DAY_MS = 24 * 60 * 60 * 1000;

function objectId(value) {
  if (value instanceof ObjectId) return value;
  if (typeof value !== "string" || !/^[a-f0-9]{24}$/i.test(value)) throw new TypeError("Invalid tenantId");
  return new ObjectId(value);
}

function validDate(value, name) {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new TypeError(name + " must be a valid Date");
  return value;
}

export function createRetentionService({ db, now = () => new Date(), batchSize = 100 }) {
  if (!db || typeof db.collection !== "function" || !db.client?.startSession) throw new TypeError("Retention service requires transactional MongoDB");
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 500) throw new TypeError("batchSize must be 1–500");
  const tenants = db.collection("tenants");
  const cases = db.collection("retention_cases");
  const audit = createAuditService({ db, now });

  async function createSuspensionCase({ tenantId, lifecycleKey, graceEndsAt, at = now() }) {
    const tenant = objectId(tenantId);
    validDate(graceEndsAt, "graceEndsAt");
    validDate(at, "at");
    if (graceEndsAt > at) throw new Error("tenant_grace_period_not_finished");
    if (typeof lifecycleKey !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,159}$/.test(lifecycleKey)) throw new TypeError("Invalid lifecycleKey");
    const session = db.client.startSession();
    let result;
    try {
      await session.withTransaction(async () => {
        const existing = await cases.findOne({ tenantId: tenant, lifecycleKey }, { session });
        if (existing) { result = { id: String(existing._id), duplicate: true, state: existing.state }; return; }
        const current = await tenants.findOne({ _id: tenant, status: "active" }, { session });
        if (!current) throw new Error("active_tenant_required");
        const retentionEndsAt = new Date(at.getTime() + 30 * DAY_MS);
        const backupRetentionEndsAt = new Date(retentionEndsAt.getTime() + 30 * DAY_MS);
        const document = { tenantId: tenant, lifecycleKey, state: "retaining", suspendedAt: at, retentionEndsAt, backupRetentionEndsAt, legalHold: false, collectionIndex: 0, createdAt: at, updatedAt: at, schemaVersion: 1 };
        const inserted = await cases.insertOne(document, { session });
        const changed = await tenants.updateOne({ _id: tenant, status: "active" }, { $set: { status: "suspended", suspendedAt: at, retentionEndsAt, backupRetentionEndsAt, updatedAt: at } }, { session });
        if (changed.modifiedCount !== 1) throw new Error("tenant_state_changed");
        const metadata = { lifecycleKey, retentionDays: 30, backupRetentionDays: 30 };
        await audit.append({ actorType: "system", tenantId: tenant, action: "tenant.retention.started", metadata, session });
        await audit.recordEvent({ eventType: "tenant.retention.started", tenantId: tenant, payload: metadata, dedupeKey: "retention-start:" + lifecycleKey, session });
        result = { id: String(inserted.insertedId), duplicate: false, state: "retaining", retentionEndsAt, backupRetentionEndsAt };
      });
    } finally { await session.endSession(); }
    return result;
  }

  async function placeLegalHold({ tenantId, lifecycleKey, held, reasonCode, at = now() }) {
    const tenant = objectId(tenantId);
    if (typeof held !== "boolean") throw new TypeError("held must be boolean");
    if (typeof reasonCode !== "string" || !/^[a-z0-9_.-]{3,80}$/i.test(reasonCode)) throw new TypeError("Invalid reasonCode");
    const session = db.client.startSession();
    try {
      await session.withTransaction(async () => {
        const record = await cases.findOne({ tenantId: tenant, lifecycleKey, state: { $in: ["retaining", "deleting"] } }, { session });
        if (!record) throw new Error("retention_case_not_found");
        await cases.updateOne({ _id: record._id, tenantId: tenant }, { $set: { legalHold: held, legalHoldReasonCode: reasonCode, legalHoldUpdatedAt: at, updatedAt: at } }, { session });
        await audit.append({ actorType: "system", tenantId: tenant, action: held ? "tenant.legal_hold.placed" : "tenant.legal_hold.released", metadata: { reasonCode, lifecycleKey }, session });
      });
    } finally { await session.endSession(); }
    return { legalHold: held };
  }

  async function cancelForRenewal({ tenantId, lifecycleKey, reasonCode, at = now() }) {
    const tenant = objectId(tenantId);
    validDate(at, "at");
    if (typeof reasonCode !== "string" || !/^[a-z0-9_.-]{3,80}$/i.test(reasonCode)) throw new TypeError("Invalid reasonCode");
    const session = db.client.startSession();
    try {
      await session.withTransaction(async () => {
        const record = await cases.findOne({ tenantId: tenant, lifecycleKey, state: "retaining", retentionEndsAt: { $gt: at }, legalHold: false }, { session });
        if (!record) throw new Error("retention_case_not_cancellable");
        const changed = await tenants.updateOne({ _id: tenant, status: "suspended" }, { $set: { status: "active", updatedAt: at }, $unset: { suspendedAt: "", retentionEndsAt: "", backupRetentionEndsAt: "" } }, { session });
        if (changed.modifiedCount !== 1) throw new Error("tenant_not_suspended");
        await cases.updateOne({ _id: record._id, state: "retaining" }, { $set: { state: "cancelled", cancelledAt: at, cancellationReasonCode: reasonCode, updatedAt: at } }, { session });
        const metadata = { lifecycleKey, reasonCode };
        await audit.append({ actorType: "system", tenantId: tenant, action: "tenant.retention.cancelled", metadata, session });
        await audit.recordEvent({ eventType: "tenant.retention.cancelled", tenantId: tenant, payload: metadata, dedupeKey: "retention-cancel:" + lifecycleKey, session });
      });
    } finally { await session.endSession(); }
    return { state: "cancelled" };
  }

  async function purgeBatch({ tenantId, lifecycleKey, at = now() }) {
    const tenant = objectId(tenantId);
    validDate(at, "at");
    const session = db.client.startSession();
    let outcome;
    try {
      await session.withTransaction(async () => {
        const record = await cases.findOne({ tenantId: tenant, lifecycleKey, state: { $in: ["retaining", "deleting"] } }, { session });
        if (!record) throw new Error("retention_case_not_found");
        if (record.legalHold) throw new Error("legal_hold_blocks_deletion");
        if (record.retentionEndsAt > at) throw new Error("tenant_retention_period_active");
        const current = await tenants.findOne({ _id: tenant, status: "suspended" }, { session });
        if (!current) throw new Error("suspended_tenant_required");
        const transition = await cases.updateOne(
          { _id: record._id, state: record.state, legalHold: false },
          { $set: { state: "deleting", deletionStartedAt: record.deletionStartedAt ?? at, updatedAt: at }, $inc: { batchSequence: 1 } },
          { session }
        );
        if (transition.matchedCount !== 1) throw new Error("retention_case_state_changed");
        const index = record.collectionIndex ?? 0;
        if (index >= PURGE_COLLECTIONS.length) {
          await tenants.updateOne({ _id: tenant, status: "suspended" }, { $set: { status: "deleted", deletedAt: at, updatedAt: at } }, { session });
          await cases.updateOne({ _id: record._id, legalHold: false }, { $set: { state: "deleted", deletedAt: at, updatedAt: at } }, { session });
          const metadata = { lifecycleKey, deletedCollections: PURGE_COLLECTIONS.length };
          await audit.append({ actorType: "system", tenantId: tenant, action: "tenant.retention.completed", metadata, session });
          await audit.recordEvent({ eventType: "tenant.retention.completed", tenantId: tenant, payload: metadata, dedupeKey: "retention-complete:" + lifecycleKey, session });
          outcome = { state: "deleted", deletedCount: 0, completed: true };
          return;
        }
        const collectionName = PURGE_COLLECTIONS[index];
        const collection = db.collection(collectionName);
        const ids = await collection.find({ tenantId: tenant }, { session, projection: { _id: 1 }, sort: { _id: 1 }, limit: batchSize }).toArray();
        if (!ids.length) {
          await cases.updateOne({ _id: record._id, legalHold: false }, { $inc: { collectionIndex: 1 }, $set: { updatedAt: at } }, { session });
          outcome = { state: "deleting", collection: collectionName, deletedCount: 0, completed: false };
          return;
        }
        const deleted = await collection.deleteMany({ tenantId: tenant, _id: { $in: ids.map((item) => item._id) } }, { session });
        await audit.append({ actorType: "system", tenantId: tenant, action: "tenant.retention.batch_deleted", metadata: { lifecycleKey, collectionIndex: index, deletedCount: deleted.deletedCount }, session });
        outcome = { state: "deleting", collection: collectionName, deletedCount: deleted.deletedCount, completed: false };
      });
    } finally { await session.endSession(); }
    return outcome;
  }

  return Object.freeze({ createSuspensionCase, placeLegalHold, cancelForRenewal, purgeBatch, purgeCollections: PURGE_COLLECTIONS });
}