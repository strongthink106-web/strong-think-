import { ObjectId } from "mongodb";
import { createHash } from "node:crypto";
import { createAuditService } from "../audit/service.js";

const PURGE_COLLECTIONS = Object.freeze([
  "products", "categories", "inventory", "stock_movements", "orders", "customers",
  "subscriptions", "integrations", "sync_jobs", "theme_configs", "store_settings",
  "stores", "memberships", "media_assets", "media_usage", "outbox_events", "background_jobs",
  "audit_logs", "payment_records"
]);
const DAY_MS = 24 * 60 * 60 * 1000;
function retentionEventDedupeKey(kind, lifecycleKey, generation) {
  const digest = createHash("sha256").update(lifecycleKey).digest("hex");
  return "retention-" + kind + ":" + digest + (generation === undefined ? "" : ":" + generation);
}
const PRESERVED_AUDIT_ACTIONS = Object.freeze([
  "tenant.retention.started",
  "tenant.retention.batch_deleted",
  "tenant.retention.completed",
  "tenant.retention.cancelled",
  "tenant.legal_hold.placed",
  "tenant.legal_hold.released",
  "tenant.legal_hold.reconciled"
]);

function purgeFilter(collectionName, tenant) {
  if (collectionName === "audit_logs") return { tenantId: tenant, action: { $nin: PRESERVED_AUDIT_ACTIONS } };
  if (collectionName === "background_jobs") return { tenantId: tenant, jobType: { $not: /^tenant\.retention\./ } };
  if (collectionName === "outbox_events") return { tenantId: tenant, eventType: { $not: /^tenant\.retention\./ } };
  if (collectionName === "payment_records") return {
    tenantId: tenant,
    $or: [
      { legalRetentionRequired: { $ne: true } },
      { legalRetentionRequired: true, accountingSanitizedAt: { $exists: false } }
    ]
  };
  return { tenantId: tenant };
}

async function countRemainingTenantRecords(db, tenant, session) {
  let remaining = 0;
  for (const name of PURGE_COLLECTIONS) {
    remaining += await db.collection(name).countDocuments(purgeFilter(name, tenant), session ? { session } : {});
  }
  return remaining;
}

function objectId(value) {
  if (value instanceof ObjectId) return value;
  if (typeof value !== "string" || !/^[a-f0-9]{24}$/i.test(value)) throw new TypeError("Invalid tenantId");
  return new ObjectId(value);
}

function validDate(value, name) {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new TypeError(name + " must be a valid Date");
  return value;
}

function mediaKeys(asset) {
  const keys = [asset.objectKey];
  if (Array.isArray(asset.derivedObjectKeys)) {
    if (asset.derivedObjectKeys.length > 100) throw new Error("media_derived_object_limit_exceeded");
    keys.push(...asset.derivedObjectKeys);
  }
  if (keys.some((key) => typeof key !== "string" || key.length < 1 || key.length > 1024)) {
    throw new Error("media_object_key_invalid");
  }
  return [...new Set(keys)];
}

export function createRetentionService({ db, now = () => new Date(), batchSize = 100, deleteMediaObjects, tombstoneStore }) {
  if (!db || typeof db.collection !== "function" || !db.client?.startSession) throw new TypeError("Retention service requires transactional MongoDB");
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 500) throw new TypeError("batchSize must be 1–500");
  if (deleteMediaObjects !== undefined && typeof deleteMediaObjects !== "function") throw new TypeError("deleteMediaObjects must be a function");
  if (tombstoneStore !== undefined && (!tombstoneStore || typeof tombstoneStore.write !== "function" || typeof tombstoneStore.list !== "function")) throw new TypeError("tombstoneStore must implement write and list");
  const tenants = db.collection("tenants");
  const cases = db.collection("retention_cases");
  const backupManifests = db.collection("backup_manifests");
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
        const subscription = await db.collection("subscriptions").findOne(
          { tenantId: tenant },
          { sort: { expiresAt: -1, createdAt: -1 }, session }
        );
        if (!subscription) throw new Error("tenant_subscription_record_required");
        if (!(subscription.expiresAt instanceof Date) || !Number.isFinite(subscription.expiresAt.getTime())) {
          throw new Error("tenant_subscription_expiry_missing");
        }
        if (subscription.expiresAt > at) throw new Error("tenant_subscription_still_active");
        const expectedGraceEndsAt = new Date(subscription.expiresAt.getTime() + 7 * DAY_MS);
        if (expectedGraceEndsAt.getTime() !== graceEndsAt.getTime()) throw new Error("tenant_grace_boundary_mismatch");
        const retentionEndsAt = new Date(at.getTime() + 30 * DAY_MS);
        const backupRetentionEndsAt = new Date(retentionEndsAt.getTime() + 30 * DAY_MS);
        const document = {
          tenantId: tenant, lifecycleKey, state: "retaining", suspendedAt: at,
          retentionEndsAt, backupRetentionEndsAt, legalHold: false, collectionIndex: 0, restoreGeneration: 0,
          createdAt: at, updatedAt: at, schemaVersion: 1
        };
        const inserted = await cases.insertOne(document, { session });
        const changed = await tenants.updateOne(
          { _id: tenant, status: "active" },
          { $set: { status: "suspended", suspendedAt: at, retentionEndsAt, backupRetentionEndsAt, updatedAt: at } },
          { session }
        );
        if (changed.modifiedCount !== 1) throw new Error("tenant_state_changed");
        const metadata = { retentionDays: 30, backupRetentionDays: 30 };
        await audit.append({ actorType: "system", tenantId: tenant, action: "tenant.retention.started", metadata, session });
        await audit.recordEvent({ eventType: "tenant.retention.started", tenantId: tenant, payload: metadata, dedupeKey: retentionEventDedupeKey("start", lifecycleKey), session });
        result = { id: String(inserted.insertedId), duplicate: false, state: "retaining", retentionEndsAt, backupRetentionEndsAt };
      });
    } finally { await session.endSession(); }
    return result;
  }

  async function placeLegalHold({ tenantId, lifecycleKey, held, reasonCode, at = now() }) {
    const tenant = objectId(tenantId);
    validDate(at, "at");
    if (typeof held !== "boolean") throw new TypeError("held must be boolean");
    if (typeof reasonCode !== "string" || !/^[a-z0-9_.-]{3,80}$/i.test(reasonCode)) throw new TypeError("Invalid reasonCode");

    if (!held && typeof tombstoneStore?.removeLegalHold !== "function") {
      throw new Error("legal_hold_marker_store_not_configured");
    }
    let markerWritten = false;
    let markerWasAlreadyHeld = false;
    if (held) {
      if (typeof tombstoneStore?.writeLegalHold !== "function") throw new Error("legal_hold_marker_store_not_configured");
      const currentCase = await cases.findOne({ tenantId: tenant, lifecycleKey, state: { $in: ["retaining", "deleting", "finalizing"] } });
      if (!currentCase) throw new Error("retention_case_not_found");
      if (currentCase.mediaDeletionPending) throw new Error("media_deletion_in_progress_legal_hold_rejected");
      const currentTenant = await tenants.findOne({ _id: tenant });
      if (!currentTenant?.slug) throw new Error("legal_hold_tenant_not_found");
      markerWasAlreadyHeld = currentCase.legalHold === true;
      await tombstoneStore.writeLegalHold({
        tenantId: String(tenant),
        tenantSlug: currentTenant.slug,
        lifecycleKey,
        reasonCode,
        suspendedAt: currentCase.suspendedAt,
        retentionEndsAt: currentCase.retentionEndsAt,
        backupRetentionEndsAt: currentCase.backupRetentionEndsAt,
        placedAt: at
      });
      markerWritten = true;
    }

    try {
      const session = db.client.startSession();
      try {
        await session.withTransaction(async () => {
          const record = await cases.findOne({ tenantId: tenant, lifecycleKey, state: { $in: ["retaining", "deleting", "finalizing"] } }, { session });
          if (!record) throw new Error("retention_case_not_found");
          if (!held && record.legalHoldMarkerPlacedAt instanceof Date && record.legalHoldMarkerPlacedAt > at) {
            throw new Error("newer_legal_hold_exists");
          }
          if (held && record.legalHoldMarkerReleasedAt instanceof Date && record.legalHoldMarkerReleasedAt >= at) {
            throw new Error("stale_legal_hold_request");
          }
          if (held && record.mediaDeletionPending) throw new Error("media_deletion_in_progress_legal_hold_rejected");
          if (held) {
            const deletionInProgress = await backupManifests.findOne(
              { tenantIdsIncluded: tenant, state: "deletion_in_progress" },
              { session, projection: { _id: 1 } }
            );
            if (deletionInProgress) throw new Error("backup_deletion_in_progress_legal_hold_rejected");
          }
          await backupManifests.updateMany(
            { tenantIdsIncluded: tenant, state: { $ne: "deleted" } },
            { $inc: { legalHoldFence: 1 }, $set: { legalHoldUpdatedAt: at } },
            { session }
          );
          const holdChanged = await cases.updateOne(
            { _id: record._id, tenantId: tenant, state: { $in: ["retaining", "deleting", "finalizing"] } },
            { $set: {
            legalHold: held,
            legalHoldReasonCode: reasonCode,
            legalHoldUpdatedAt: at,
            updatedAt: at,
            ...(held ? { legalHoldMarkerPlacedAt: at } : { legalHoldMarkerReleasedAt: at })
          } },
            { session }
          );
          if (holdChanged.modifiedCount !== 1) throw new Error("retention_case_state_changed");
          await audit.append({ actorType: "system", tenantId: tenant, action: held ? "tenant.legal_hold.placed" : "tenant.legal_hold.released", metadata: { reasonCode }, session });
        });
      } finally { await session.endSession(); }
    } catch (error) {
      if (markerWritten && !markerWasAlreadyHeld) {
        try { await tombstoneStore.removeLegalHold({ tenantId: String(tenant), lifecycleKey, releasedAt: at }); }
        catch { throw new Error("legal_hold_marker_cleanup_failed"); }
      }
      throw error;
    }

    if (!held) {
      if (typeof tombstoneStore?.removeLegalHold !== "function") throw new Error("legal_hold_marker_store_not_configured");
      const removed = await tombstoneStore.removeLegalHold({ tenantId: String(tenant), lifecycleKey, releasedAt: at });
      if (!removed || (removed.released !== true && removed.alreadyAbsent !== true)) throw new Error("legal_hold_marker_release_failed");
    }
    return { legalHold: held };
  }

  async function cancelForRenewal({ tenantId, lifecycleKey, renewalSubscriptionId, reasonCode, at = now() }) {
    const tenant = objectId(tenantId);
    const renewalId = objectId(renewalSubscriptionId);
    validDate(at, "at");
    if (typeof reasonCode !== "string" || !/^[a-z0-9_.-]{3,80}$/i.test(reasonCode)) throw new TypeError("Invalid reasonCode");
    const session = db.client.startSession();
    try {
      await session.withTransaction(async () => {
        const record = await cases.findOne({ tenantId: tenant, lifecycleKey, state: "retaining", retentionEndsAt: { $gt: at }, legalHold: false }, { session });
        if (!record) throw new Error("retention_case_not_cancellable");
        const renewal = await db.collection("subscriptions").findOne(
          { _id: renewalId, tenantId: tenant, status: "active", expiresAt: { $gt: at } },
          { session }
        );
        if (!renewal || !(renewal.renewedAt instanceof Date) || renewal.renewedAt < record.suspendedAt) {
          throw new Error("verified_renewal_subscription_required");
        }
        const changed = await tenants.updateOne(
          { _id: tenant, status: "suspended" },
          { $set: { status: "active", updatedAt: at }, $unset: { suspendedAt: "", retentionEndsAt: "", backupRetentionEndsAt: "" } },
          { session }
        );
        if (changed.modifiedCount !== 1) throw new Error("tenant_not_suspended");
        await cases.updateOne({ _id: record._id, state: "retaining" }, { $set: { state: "cancelled", cancelledAt: at, cancellationReasonCode: reasonCode, updatedAt: at } }, { session });
        const metadata = { reasonCode };
        await audit.append({ actorType: "system", tenantId: tenant, action: "tenant.retention.cancelled", metadata, session });
        await audit.recordEvent({ eventType: "tenant.retention.cancelled", tenantId: tenant, payload: metadata, dedupeKey: retentionEventDedupeKey("cancel", lifecycleKey), session });
      });
    } finally { await session.endSession(); }
    return { state: "cancelled" };
  }

  async function purgeBatch({ tenantId, lifecycleKey, at = now() }) {
    const tenant = objectId(tenantId);
    validDate(at, "at");
    if (typeof lifecycleKey !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,159}$/.test(lifecycleKey)) throw new TypeError("Invalid lifecycleKey");
    if (typeof tombstoneStore?.write !== "function") throw new Error("deletion_tombstone_store_not_configured");
    if (typeof tombstoneStore?.listLegalHolds !== "function") throw new Error("legal_hold_marker_store_not_configured");
    if (typeof tombstoneStore.listLegalHolds === "function") {
      const markers = await tombstoneStore.listLegalHolds();
      if (!Array.isArray(markers)) throw new Error("legal_hold_marker_list_invalid");
      const marker = markers.find((item) =>
        String(item.tenantId).toLowerCase() === String(tenant).toLowerCase() && item.lifecycleKey === lifecycleKey
      );
      if (marker) {
        const currentCase = await cases.findOne({ tenantId: tenant, lifecycleKey });
        if (!currentCase || currentCase.state === "deleted") {
          throw new Error("legal_hold_marker_conflict");
        }
        if (currentCase.legalHold !== true ||
            !(currentCase.legalHoldMarkerPlacedAt instanceof Date) ||
            currentCase.legalHoldMarkerPlacedAt < marker.placedAt) {
          throw new Error("legal_hold_marker_reconciliation_required");
        }
      }
    }
    const session = db.client.startSession();
    let outcome;
    try {
      await session.withTransaction(async () => {
        const record = await cases.findOne({ tenantId: tenant, lifecycleKey }, { session });
        if (!record) throw new Error("retention_case_not_found");
        if (record.state === "deleted") {
          const tenantState = await tenants.findOne({ _id: tenant }, { session, projection: { status: 1, backupRetentionEndsAt: 1 } });
          if (!tenantState) throw new Error("retention_case_state_inconsistent");
          if (tenantState.status !== "deleted") throw new Error("restore_reconciliation_required");
          const remaining = await countRemainingTenantRecords(db, tenant, session);
          if (remaining !== 0) throw new Error("restore_reconciliation_required");
          outcome = { state: "deleted", deletedCount: 0, completed: true, duplicate: true, backupRetentionEndsAt: tenantState.backupRetentionEndsAt };
          return;
        }
        if (!["retaining", "deleting", "finalizing"].includes(record.state)) throw new Error("retention_case_not_purgeable");
        if (record.legalHold) throw new Error("legal_hold_blocks_deletion");
        if (record.retentionEndsAt > at) throw new Error("tenant_retention_period_active");
        const current = await tenants.findOne({ _id: tenant, status: "suspended" }, { session });
        if (!current) throw new Error("suspended_tenant_required");
        if (!tombstoneStore || typeof tombstoneStore.write !== "function") {
          throw new Error("deletion_tombstone_store_not_configured");
        }
        if (typeof deleteMediaObjects !== "function") {
          const mediaCount = await db.collection("media_assets").countDocuments({ tenantId: tenant }, { session });
          if (mediaCount > 0) throw new Error("media_deletion_adapter_required");
        }
        if (record.mediaDeletionPending) {
          outcome = { state: "deleting", collection: "media_assets", completed: false, resumeMediaDeletion: record.mediaDeletionPending };
          return;
        }

        const index = record.collectionIndex ?? 0;
        if (index >= PURGE_COLLECTIONS.length) {
          const remaining = await countRemainingTenantRecords(db, tenant, session);
          if (remaining !== 0) throw new Error("tenant_purge_incomplete");
          const backupRetentionEndsAt = new Date(Math.max(
            record.backupRetentionEndsAt instanceof Date ? record.backupRetentionEndsAt.getTime() : 0,
            at.getTime() + 30 * DAY_MS
          ));
          if (record.state !== "finalizing") {
            const finalizing = await cases.updateOne(
              { _id: record._id, state: "deleting", legalHold: false, collectionIndex: PURGE_COLLECTIONS.length },
              { $set: { state: "finalizing", deletionFinalizationStartedAt: at, backupRetentionEndsAt, updatedAt: at } },
              { session }
            );
            if (finalizing.modifiedCount !== 1) throw new Error("retention_case_state_changed");
          }
          outcome = {
            state: "finalizing",
            deletedCount: 0,
            completed: false,
            finalizeDeletion: true,
            tombstone: {
              tenantId: String(tenant),
              tenantSlug: current.slug,
              lifecycleKey,
              deletedAt: at,
              backupRetentionEndsAt,
              retainedMediaObjectKeys: record.retainedMediaObjectKeys ?? []
            }
          };
          return;
        }

        const transition = await cases.updateOne(
          { _id: record._id, state: record.state, legalHold: false, collectionIndex: index },
          { $set: { state: "deleting", deletionStartedAt: record.deletionStartedAt ?? at, updatedAt: at }, $inc: { batchSequence: 1 } },
          { session }
        );
        if (transition.matchedCount !== 1) throw new Error("retention_case_state_changed");

        const collectionName = PURGE_COLLECTIONS[index];
        const collection = db.collection(collectionName);
        const batchFilter = purgeFilter(collectionName, tenant);
        const ids = await collection.find(batchFilter, { session, projection: { _id: 1 }, sort: { _id: 1 }, limit: batchSize + 1 }).toArray();
        const hasMore = ids.length > batchSize;
        const batchIds = ids.slice(0, batchSize);
        if (!batchIds.length) {
          await cases.updateOne({ _id: record._id, legalHold: false, collectionIndex: index }, { $inc: { collectionIndex: 1 }, $set: { updatedAt: at } }, { session });
          outcome = { state: "deleting", collection: collectionName, deletedCount: 0, completed: false };
          return;
        }

        if (collectionName === "media_assets") {
          if (typeof deleteMediaObjects !== "function") throw new Error("media_deletion_adapter_required");
          const assets = await collection.find({ tenantId: tenant, _id: { $in: batchIds.map((item) => item._id) } }, { session }).toArray();
          const objectKeys = [...new Set(assets.flatMap(mediaKeys))];
          if (objectKeys.length > 1_000) throw new Error("media_deletion_batch_object_limit_exceeded");
          const pending = {
            assetIds: assets.map((asset) => asset._id),
            assets: assets.map((asset) => ({ id: String(asset._id), objectKey: asset.objectKey, derivedObjectKeys: asset.derivedObjectKeys ?? [] })),
            objectKeys,
            idempotencyKey: lifecycleKey + ":media:" + index + ":" + String(ids[0]._id),
            hasMore,
            startedAt: at
          };
          const marked = await cases.updateOne(
            { _id: record._id, state: "deleting", legalHold: false, collectionIndex: index, mediaDeletionPending: { $exists: false } },
            { $set: { mediaDeletionPending: pending, updatedAt: at } },
            { session }
          );
          if (marked.modifiedCount !== 1) throw new Error("media_deletion_state_changed");
          outcome = { state: "deleting", collection: "media_assets", completed: false, resumeMediaDeletion: pending };
          return;
        }

        if (collectionName === "payment_records") {
          const records = await collection.find({ tenantId: tenant, _id: { $in: batchIds.map((item) => item._id) } }, { session }).toArray();
          let deletedCount = 0;
          let retainedCount = 0;
          for (const payment of records) {
            if (payment.legalRetentionRequired === true) {
              const minimal = {
                _id: payment._id,
                tenantId: tenant,
                paymentReference: payment.paymentReference,
                amountMinor: payment.amountMinor,
                currency: payment.currency ?? "BDT",
                plan: payment.plan,
                status: payment.status,
                createdAt: payment.createdAt,
                updatedAt: at,
                approvedAt: payment.approvedAt,
                retentionReasonCode: payment.legalRetentionReasonCode,
                legalRetentionRequired: true,
                accountingSanitizedAt: at,
                schemaVersion: payment.schemaVersion ?? 1
              };
              await collection.replaceOne({ _id: payment._id, tenantId: tenant }, minimal, { session });
              retainedCount += 1;
            } else {
              const removed = await collection.deleteOne({ _id: payment._id, tenantId: tenant }, { session });
              deletedCount += removed.deletedCount;
            }
          }
          await audit.append({ actorType: "system", tenantId: tenant, action: "tenant.retention.batch_deleted", metadata: { collectionIndex: index, deletedCount, retainedCount }, session });
          if (!hasMore) {
            await cases.updateOne({ _id: record._id, legalHold: false, collectionIndex: index }, { $inc: { collectionIndex: 1 }, $set: { updatedAt: at } }, { session });
          }
          outcome = { state: "deleting", collection: collectionName, deletedCount, retainedCount, completed: false };
          return;
        }

        const filter = { ...batchFilter, _id: { $in: batchIds.map((item) => item._id) } };
        const deleted = await collection.deleteMany(filter, { session });
        await audit.append({ actorType: "system", tenantId: tenant, action: "tenant.retention.batch_deleted", metadata: { collectionIndex: index, deletedCount: deleted.deletedCount }, session });
        if (!hasMore) {
          await cases.updateOne({ _id: record._id, legalHold: false, collectionIndex: index }, { $inc: { collectionIndex: 1 }, $set: { updatedAt: at } }, { session });
        }
        outcome = { state: "deleting", collection: collectionName, deletedCount: deleted.deletedCount, completed: false };
      });
    } finally { await session.endSession(); }

    if (outcome?.resumeMediaDeletion) {
      const pending = outcome.resumeMediaDeletion;
      if (!Array.isArray(pending.assetIds) || !Array.isArray(pending.objectKeys) || !Array.isArray(pending.assets) ||
          typeof pending.idempotencyKey !== "string" || typeof pending.hasMore !== "boolean") {
        throw new Error("media_deletion_pending_record_invalid");
      }
      const deletion = await deleteMediaObjects({
        tenantId: String(tenant),
        assets: pending.assets,
        objectKeys: pending.objectKeys,
        idempotencyKey: pending.idempotencyKey
      });
      const retainedObjectKeys = Array.isArray(deletion?.retainedObjectKeys) ? [...new Set(deletion.retainedObjectKeys)] : [];
      if (!deletion || !Array.isArray(deletion.deletedObjectKeys) || pending.objectKeys.some((key) => !deletion.deletedObjectKeys.includes(key)) || retainedObjectKeys.some((key) => !pending.objectKeys.includes(key))) {
        throw new Error("media_deletion_incomplete");
      }
      const mediaSession = db.client.startSession();
      try {
        await mediaSession.withTransaction(async () => {
          const currentCase = await cases.findOne({
            tenantId: tenant,
            lifecycleKey,
            state: "deleting",
            legalHold: false,
            "mediaDeletionPending.idempotencyKey": pending.idempotencyKey
          }, { session: mediaSession });
          if (!currentCase) {
            const latestCase = await cases.findOne({ tenantId: tenant, lifecycleKey }, { session: mediaSession });
            const stillPresent = await db.collection("media_assets").countDocuments(
              { tenantId: tenant, _id: { $in: pending.assetIds } },
              { session: mediaSession }
            );
            if (latestCase && !latestCase.mediaDeletionPending && stillPresent === 0) {
              outcome = { state: "deleting", collection: "media_assets", deletedCount: 0, completed: false, duplicate: true };
              return;
            }
            throw new Error("media_deletion_state_changed");
          }
          const removed = await db.collection("media_assets").deleteMany(
            { tenantId: tenant, _id: { $in: pending.assetIds } },
            { session: mediaSession }
          );
          const stillPresent = await db.collection("media_assets").countDocuments(
            { tenantId: tenant, _id: { $in: pending.assetIds } },
            { session: mediaSession }
          );
          if (stillPresent !== 0) throw new Error("media_metadata_deletion_incomplete");
          const update = { $unset: { mediaDeletionPending: "" }, $set: { updatedAt: at } };
          if (retainedObjectKeys.length) update.$addToSet = { retainedMediaObjectKeys: { $each: retainedObjectKeys } };
          if (!pending.hasMore) update.$inc = { collectionIndex: 1 };
          const changed = await cases.updateOne(
            { _id: currentCase._id, state: "deleting", legalHold: false, "mediaDeletionPending.idempotencyKey": pending.idempotencyKey },
            update,
            { session: mediaSession }
          );
          if (changed.modifiedCount !== 1) throw new Error("media_deletion_state_changed");
          await audit.append({
            actorType: "system",
            tenantId: tenant,
            action: "tenant.retention.batch_deleted",
            metadata: { collectionIndex: PURGE_COLLECTIONS.indexOf("media_assets"), deletedCount: removed.deletedCount },
            session: mediaSession
          });
          outcome = { state: "deleting", collection: "media_assets", deletedCount: removed.deletedCount, completed: false };
        });
      } finally {
        await mediaSession.endSession();
      }
    }

    if (outcome?.finalizeDeletion) {
      if (!tombstoneStore || typeof tombstoneStore.write !== "function") throw new Error("deletion_tombstone_store_not_configured");
      const tombstone = await tombstoneStore.write(outcome.tombstone);
      if (!tombstone || tombstone.recorded !== true) throw new Error("deletion_tombstone_not_confirmed");

      const finalizeSession = db.client.startSession();
      try {
        await finalizeSession.withTransaction(async () => {
          const currentCase = await cases.findOne({
            tenantId: tenant,
            lifecycleKey,
            state: "finalizing",
            legalHold: false,
            collectionIndex: PURGE_COLLECTIONS.length
          }, { session: finalizeSession });
          if (!currentCase) {
            const alreadyDeletedCase = await cases.findOne({ tenantId: tenant, lifecycleKey, state: "deleted" }, { session: finalizeSession });
            const alreadyDeletedTenant = await tenants.findOne({ _id: tenant, status: "deleted" }, { session: finalizeSession });
            if (alreadyDeletedCase && alreadyDeletedTenant) {
              outcome = { state: "deleted", deletedCount: 0, completed: true, duplicate: true, backupRetentionEndsAt: alreadyDeletedTenant.backupRetentionEndsAt };
              return;
            }
            throw new Error("retention_case_not_finalizable");
          }
          const currentTenant = await tenants.findOne({ _id: tenant, status: "suspended" }, { session: finalizeSession });
          if (!currentTenant) throw new Error("suspended_tenant_required");
          const remaining = await countRemainingTenantRecords(db, tenant, finalizeSession);
          if (remaining !== 0) throw new Error("tenant_purge_incomplete");
          const backupRetentionEndsAt = new Date(Math.max(
            currentCase.backupRetentionEndsAt instanceof Date ? currentCase.backupRetentionEndsAt.getTime() : 0,
            at.getTime() + 30 * DAY_MS
          ));
          const changed = await tenants.updateOne(
            { _id: tenant, status: "suspended" },
            { $set: { status: "deleted", deletedAt: at, backupRetentionEndsAt, updatedAt: at } },
            { session: finalizeSession }
          );
          if (changed.modifiedCount !== 1) throw new Error("tenant_state_changed");
          const caseChanged = await cases.updateOne(
            { _id: currentCase._id, state: "finalizing", legalHold: false },
            {
              $set: {
                state: "deleted", deletedAt: at, backupRetentionEndsAt,
                retainedMediaObjectCount: currentCase.retainedMediaObjectKeys?.length ?? 0,
                retainedMediaObjectsRetainedAt: at,
                updatedAt: at
              },
              $unset: { retainedMediaObjectKeys: "", mediaDeletionPending: "" }
            },
            { session: finalizeSession }
          );
          if (caseChanged.modifiedCount !== 1) throw new Error("retention_case_state_changed");
          const metadata = { deletedCollections: PURGE_COLLECTIONS.length, backupRetentionDays: 30 };
          await audit.append({ actorType: "system", tenantId: tenant, action: "tenant.retention.completed", metadata, session: finalizeSession });
          const restoreGeneration = Number.isInteger(currentCase.restoreGeneration) ? currentCase.restoreGeneration : 0;
          await audit.recordEvent({
            eventType: "tenant.retention.completed",
            tenantId: tenant,
            payload: metadata,
            dedupeKey: retentionEventDedupeKey("complete", lifecycleKey, restoreGeneration),
            session: finalizeSession
          });
          outcome = { state: "deleted", deletedCount: 0, completed: true, backupRetentionEndsAt };
        });
      } finally {
        await finalizeSession.endSession();
      }
    }
    return outcome;
  }

  async function reconcileRestoredTenants({ at = now(), maxBatchesPerTenant = 10_000 } = {}) {
    validDate(at, "at");
    if (!tombstoneStore || typeof tombstoneStore.list !== "function") throw new Error("deletion_tombstone_store_not_configured");
    if (!Number.isInteger(maxBatchesPerTenant) || maxBatchesPerTenant < 1 || maxBatchesPerTenant > 10_000) throw new TypeError("maxBatchesPerTenant must be 1–10000");
    if (typeof tombstoneStore?.listLegalHoldMarkers !== "function") {
      throw new Error("legal_hold_marker_store_not_configured");
    }
    const legalHoldMarkers = await tombstoneStore.listLegalHoldMarkers();
    if (!Array.isArray(legalHoldMarkers)) throw new Error("legal_hold_marker_list_invalid");
    const tombstones = await tombstoneStore.list();
    if (!Array.isArray(tombstones)) throw new Error("deletion_tombstone_list_invalid");
    const summary = {
      examined: 0,
      reconciled: 0,
      alreadyConsistent: 0,
      legalHoldsRestored: 0,
      legalHoldsReleasedRestored: 0,
      pending: []
    };

    for (const marker of legalHoldMarkers) {
      const tenant = objectId(marker.tenantId);
      validDate(marker.suspendedAt, "legalHold.suspendedAt");
      validDate(marker.retentionEndsAt, "legalHold.retentionEndsAt");
      validDate(marker.backupRetentionEndsAt, "legalHold.backupRetentionEndsAt");
      validDate(marker.placedAt, "legalHold.placedAt");
      if (marker.state === "released") {
        validDate(marker.releasedAt, "legalHold.releasedAt");
        const releaseSession = db.client.startSession();
        try {
          await releaseSession.withTransaction(async () => {
            const record = await cases.findOne({ tenantId: tenant, lifecycleKey: marker.lifecycleKey }, { session: releaseSession });
            if (!record || ["finalizing", "deleted"].includes(record.state)) return;
            const newerHoldExists = record.legalHoldMarkerPlacedAt instanceof Date && record.legalHoldMarkerPlacedAt > marker.releasedAt;
            if (newerHoldExists) return;
            const releaseAlreadyApplied = record.legalHoldMarkerReleasedAt instanceof Date && record.legalHoldMarkerReleasedAt >= marker.releasedAt;
            if (!releaseAlreadyApplied) {
              const changed = await cases.updateOne(
                { _id: record._id, state: { $nin: ["finalizing", "deleted"] } },
                { $set: { legalHold: false, legalHoldMarkerReleasedAt: marker.releasedAt, updatedAt: at } },
                { session: releaseSession }
              );
              if (changed.modifiedCount !== 1) throw new Error("legal_hold_release_reconciliation_conflict");
              if (record.legalHold === true) {
                await audit.append({
                  actorType: "system",
                  tenantId: tenant,
                  action: "tenant.legal_hold.released_reconciled",
                  metadata: { reasonCode: marker.reasonCode },
                  session: releaseSession
                });
              }
              await backupManifests.updateMany(
                { tenantIdsIncluded: tenant, state: { $ne: "deleted" } },
                { $inc: { legalHoldFence: 1 }, $set: { legalHoldUpdatedAt: marker.releasedAt } },
                { session: releaseSession }
              );
            }
          });
        } finally {
          await releaseSession.endSession();
        }
        summary.legalHoldsReleasedRestored += 1;
        continue;
      }
      if (marker.state !== "active") throw new Error("legal_hold_marker_state_invalid");
      const currentCase = await cases.findOne({ tenantId: tenant, lifecycleKey: marker.lifecycleKey });
      if (currentCase?.legalHoldMarkerReleasedAt instanceof Date && currentCase.legalHoldMarkerReleasedAt >= marker.placedAt) {
        const released = await tombstoneStore.removeLegalHold({
          tenantId: String(tenant),
          lifecycleKey: marker.lifecycleKey,
          releasedAt: currentCase.legalHoldMarkerReleasedAt
        });
        if (!released || (released.released !== true && released.alreadyAbsent !== true)) {
          throw new Error("legal_hold_marker_release_reconciliation_failed");
        }
        summary.legalHoldsReleasedRestored += 1;
        continue;
      }
      const backupDeletionConflict = await backupManifests.findOne({
        tenantIdsIncluded: tenant,
        $or: [
          { state: "deletion_in_progress" },
          { state: "deleted", deletedAt: { $gte: marker.placedAt } }
        ]
      }, { projection: { _id: 1 } });
      if (backupDeletionConflict || currentCase?.mediaDeletionPending || ["finalizing", "deleted"].includes(currentCase?.state)) {
        summary.pending.push({ tenantId: String(tenant), lifecycleKey: marker.lifecycleKey, reason: "legal_hold_marker_conflict" });
        continue;
      }
      let staleMarker = false;
      const holdSession = db.client.startSession();
      try {
        await holdSession.withTransaction(async () => {
          const currentTenant = await tenants.findOne({ _id: tenant }, { session: holdSession });
          const record = await cases.findOne({ tenantId: tenant, lifecycleKey: marker.lifecycleKey }, { session: holdSession });
          if (record?.legalHoldMarkerReleasedAt instanceof Date && record.legalHoldMarkerReleasedAt >= marker.placedAt) {
            staleMarker = true;
            return;
          }
          if (!currentTenant) {
            await tenants.insertOne({
              _id: tenant,
              slug: marker.tenantSlug,
              status: "suspended",
              suspendedAt: marker.suspendedAt,
              retentionEndsAt: marker.retentionEndsAt,
              backupRetentionEndsAt: marker.backupRetentionEndsAt,
              createdAt: marker.suspendedAt,
              updatedAt: at,
              schemaVersion: 1
            }, { session: holdSession });
          } else {
            await tenants.updateOne(
              { _id: tenant },
              { $set: { status: "suspended", suspendedAt: marker.suspendedAt, retentionEndsAt: marker.retentionEndsAt, backupRetentionEndsAt: marker.backupRetentionEndsAt, updatedAt: at } },
              { session: holdSession }
            );
          }
          let needsRestore = false;
          if (!record) {
            await cases.insertOne({
              tenantId: tenant,
              lifecycleKey: marker.lifecycleKey,
              state: "retaining",
              suspendedAt: marker.suspendedAt,
              retentionEndsAt: marker.retentionEndsAt,
              backupRetentionEndsAt: marker.backupRetentionEndsAt,
              legalHold: true,
              legalHoldReasonCode: marker.reasonCode,
              legalHoldUpdatedAt: marker.placedAt,
              legalHoldMarkerPlacedAt: marker.placedAt,
              collectionIndex: 0,
              createdAt: marker.suspendedAt,
              updatedAt: at,
              schemaVersion: 1
            }, { session: holdSession });
            needsRestore = true;
          } else {
            needsRestore = record.state === "cancelled" || record.legalHold !== true ||
              record.legalHoldReasonCode !== marker.reasonCode || currentTenant?.status !== "suspended";
            if (needsRestore) {
              const changed = await cases.updateOne(
                { _id: record._id, state: { $nin: ["finalizing", "deleted"] } },
                { $set: {
                  state: record.state === "cancelled" ? "retaining" : record.state,
                  legalHold: true,
                  legalHoldReasonCode: marker.reasonCode,
                  legalHoldUpdatedAt: marker.placedAt,
                  legalHoldMarkerPlacedAt: marker.placedAt,
                  updatedAt: at
                } },
                { session: holdSession }
              );
              if (changed.modifiedCount !== 1) throw new Error("legal_hold_marker_conflict");
            }
          }
          await backupManifests.updateMany(
            { tenantIdsIncluded: tenant, state: { $ne: "deleted" } },
            { $inc: { legalHoldFence: 1 }, $set: { legalHoldUpdatedAt: marker.placedAt } },
            { session: holdSession }
          );
          if (needsRestore) {
            await audit.append({
              actorType: "system",
              tenantId: tenant,
              action: "tenant.legal_hold.reconciled",
              metadata: { reasonCode: marker.reasonCode },
              session: holdSession
            });
          }
        });
      } finally {
        await holdSession.endSession();
      }
      if (!staleMarker) summary.legalHoldsRestored += 1;
    }

    for (const tombstone of tombstones) {
      summary.examined += 1;
      const tenant = objectId(tombstone.tenantId);
      if (typeof tombstone.lifecycleKey !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,159}$/.test(tombstone.lifecycleKey)) throw new Error("deletion_tombstone_lifecycle_invalid");
      validDate(tombstone.deletedAt, "tombstone.deletedAt");
      validDate(tombstone.backupRetentionEndsAt, "tombstone.backupRetentionEndsAt");

      const current = await tenants.findOne({ _id: tenant });
      const record = await cases.findOne({ tenantId: tenant, lifecycleKey: tombstone.lifecycleKey });
      const remaining = await countRemainingTenantRecords(db, tenant);
      if (current?.status === "deleted" && record?.state === "deleted" && remaining === 0) {
        summary.alreadyConsistent += 1;
        continue;
      }

      const slug = current?.slug ?? tombstone.tenantSlug;
      if (typeof slug !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) throw new Error("deletion_tombstone_slug_invalid");

      if (record?.legalHold === true) {
        const holdSession = db.client.startSession();
        try {
          await holdSession.withTransaction(async () => {
            await tenants.updateOne(
              { _id: tenant },
              {
                $set: { status: "suspended", suspendedAt: tombstone.deletedAt, backupRetentionEndsAt: tombstone.backupRetentionEndsAt, updatedAt: at },
                $setOnInsert: { slug, createdAt: tombstone.deletedAt, schemaVersion: 1 }
              },
              { session: holdSession, upsert: true }
            );
          });
        } finally { await holdSession.endSession(); }
        summary.pending.push({ tenantId: String(tenant), lifecycleKey: tombstone.lifecycleKey, reason: "legal_hold" });
        continue;
      }
      const session = db.client.startSession();
      try {
        await session.withTransaction(async () => {
          const existingTenant = await tenants.findOne({ _id: tenant }, { session });
          if (!existingTenant) {
            await tenants.insertOne({
              _id: tenant,
              slug,
              status: "suspended",
              suspendedAt: tombstone.deletedAt,
              retentionEndsAt: new Date(0),
              backupRetentionEndsAt: tombstone.backupRetentionEndsAt,
              createdAt: tombstone.deletedAt,
              updatedAt: at,
              schemaVersion: 1
            }, { session });
          } else {
            await tenants.updateOne(
              { _id: tenant },
              { $set: { status: "suspended", suspendedAt: tombstone.deletedAt, retentionEndsAt: new Date(0), backupRetentionEndsAt: tombstone.backupRetentionEndsAt, updatedAt: at } },
              { session }
            );
          }
          const existingCase = await cases.findOne({ tenantId: tenant, lifecycleKey: tombstone.lifecycleKey }, { session });
          if (!existingCase) {
            await cases.insertOne({
              tenantId: tenant,
              lifecycleKey: tombstone.lifecycleKey,
              state: "deleting",
              suspendedAt: tombstone.deletedAt,
              retentionEndsAt: new Date(0),
              backupRetentionEndsAt: tombstone.backupRetentionEndsAt,
              legalHold: false,
              collectionIndex: 0,
              restoreGeneration: 1,
              createdAt: tombstone.deletedAt,
              updatedAt: at,
              schemaVersion: 1
            }, { session });
          } else {
            // A tombstone proves the previous purge reached finalization.
            // Only a finalizing case with no resurrected tenant rows may resume;
            // a restored "deleting" case must restart from collection zero.
            const canResumeExistingPurge =
              existingTenant?.status === "suspended" &&
              existingCase.state === "finalizing" &&
              remaining === 0;
            const restoreGeneration = (Number.isInteger(existingCase.restoreGeneration) ? existingCase.restoreGeneration : 0) +
              (canResumeExistingPurge ? 0 : 1);
            const set = {
              state: canResumeExistingPurge ? existingCase.state : "deleting",
              collectionIndex: canResumeExistingPurge ? existingCase.collectionIndex ?? 0 : 0,
              retentionEndsAt: new Date(0),
              updatedAt: at,
              restoreReconciledAt: at,
              restoreGeneration
            };
            const update = { $set: set };
            if (!canResumeExistingPurge) {
              update.$unset = { mediaDeletionPending: "", deletionFinalizationStartedAt: "" };
            }
            const changed = await cases.updateOne(
              { _id: existingCase._id, tenantId: tenant, legalHold: { $ne: true } },
              update,
              { session }
            );
            if (changed.modifiedCount !== 1) throw new Error("legal_hold_blocks_restore_reconciliation");
          }
        });
      } finally {
        await session.endSession();
      }

      let completed = false;
      for (let batch = 0; batch < maxBatchesPerTenant; batch += 1) {
        const result = await purgeBatch({ tenantId: String(tenant), lifecycleKey: tombstone.lifecycleKey, at });
        if (result.completed) { completed = true; break; }
      }
      if (completed) summary.reconciled += 1;
      else summary.pending.push({ tenantId: String(tenant), lifecycleKey: tombstone.lifecycleKey });
    }
    return summary;
  }

  async function cleanupExpiredTombstones({ at = now() } = {}) {
    validDate(at, "at");
    if (typeof tombstoneStore?.remove !== "function") {
      return { examined: 0, removed: 0, skipped: true };
    }
    const tombstones = await tombstoneStore.list();
    if (!Array.isArray(tombstones)) throw new Error("deletion_tombstone_list_invalid");
    const legalHoldMarkers = typeof tombstoneStore.listLegalHoldMarkers === "function"
      ? await tombstoneStore.listLegalHoldMarkers()
      : typeof tombstoneStore.listLegalHolds === "function"
        ? (await tombstoneStore.listLegalHolds()).map((marker) => ({ ...marker, state: "active" }))
        : [];
    if (!Array.isArray(legalHoldMarkers)) throw new Error("legal_hold_marker_list_invalid");
    const markerTenantIds = new Set(legalHoldMarkers.filter((marker) => marker.state !== "released").map((marker) => String(marker.tenantId).toLowerCase()));
    const summary = {
      examined: tombstones.length,
      removed: 0,
      backupManifestsRemoved: 0,
      retentionJobsRemoved: 0,
      retentionOutboxEventsRemoved: 0,
      retainedForBackup: 0,
      retainedForLegalHold: 0,
      retainedForIncompleteDeletion: 0,
      retainedForActiveRetentionJobs: 0,
      mediaObjectsRemoved: 0
    };
    for (const tombstone of tombstones) {
      validDate(tombstone.backupRetentionEndsAt, "tombstone.backupRetentionEndsAt");
      if (tombstone.backupRetentionEndsAt > at) continue;
      const tenant = objectId(tombstone.tenantId);
      if (markerTenantIds.has(String(tenant).toLowerCase())) {
        summary.retainedForLegalHold += 1;
        continue;
      }
      const tenantRecord = await tenants.findOne({ _id: tenant }, { projection: { status: 1 } });
      const retentionRecord = await cases.findOne(
        { tenantId: tenant, lifecycleKey: tombstone.lifecycleKey },
        { projection: { state: 1 } }
      );
      if (tenantRecord?.status !== "deleted" || retentionRecord?.state !== "deleted") {
        summary.retainedForIncompleteDeletion += 1;
        continue;
      }
      const held = await cases.findOne({
        tenantId: tenant,
        legalHold: true,
        state: { $in: ["retaining", "deleting", "finalizing"] }
      }, { projection: { _id: 1 } });
      if (held) {
        summary.retainedForLegalHold += 1;
        continue;
      }
      const retainedBackup = await backupManifests.findOne(
        { tenantIdsIncluded: tenant, state: { $ne: "deleted" } },
        { projection: { _id: 1, state: 1 } }
      );
      if (retainedBackup) {
        summary.retainedForBackup += 1;
        continue;
      }
      const retainedMediaObjectKeys = tombstone.retainedMediaObjectKeys ?? [];
      if (!Array.isArray(retainedMediaObjectKeys) || retainedMediaObjectKeys.length > 5000) throw new Error("deletion_tombstone_media_manifest_invalid");
      if (retainedMediaObjectKeys.length) {
        const sharedMediaReference = await db.collection("media_assets").findOne({
          tenantId: { $ne: tenant },
          $or: [
            { objectKey: { $in: retainedMediaObjectKeys } },
            { derivedObjectKeys: { $in: retainedMediaObjectKeys } }
          ]
        }, { projection: { _id: 1, tenantId: 1 } });
        if (sharedMediaReference) throw new Error("retained_media_shared_reference_conflict");
      }
      const activeRetentionJob = await db.collection("background_jobs").findOne({
        tenantId: tenant,
        jobType: { $regex: /^tenant\.retention\./ },
        state: { $in: ["queued", "running"] }
      }, { projection: { _id: 1 } });
      if (activeRetentionJob) {
        summary.retainedForActiveRetentionJobs += 1;
        continue;
      }
      const jobCleanup = await db.collection("background_jobs").deleteMany({
        tenantId: tenant,
        jobType: { $regex: /^tenant\.retention\./ },
        state: { $in: ["succeeded", "dead", "cancelled"] }
      });
      const outboxCleanup = await db.collection("outbox_events").deleteMany({
        tenantId: tenant,
        eventType: { $regex: /^tenant\.retention\./ }
      });
      summary.retentionJobsRemoved += jobCleanup.deletedCount ?? 0;
      summary.retentionOutboxEventsRemoved += outboxCleanup.deletedCount ?? 0;
      if (retainedMediaObjectKeys.length) {
        if (typeof deleteMediaObjects !== "function") throw new Error("media_deletion_adapter_required");
        const mediaCleanup = await deleteMediaObjects({
          tenantId: String(tenant),
          objectKeys: retainedMediaObjectKeys,
          idempotencyKey: "retained-media-expiry:" + tombstone.lifecycleKey,
          permanently: true
        });
        if (!mediaCleanup || !Array.isArray(mediaCleanup.deletedObjectKeys) ||
            retainedMediaObjectKeys.some((key) => !mediaCleanup.deletedObjectKeys.includes(key))) {
          throw new Error("retained_media_expiry_incomplete");
        }
        summary.mediaObjectsRemoved += retainedMediaObjectKeys.length;
        const mediaAudit = await cases.updateOne(
          { tenantId: tenant, lifecycleKey: tombstone.lifecycleKey, state: "deleted" },
          { $set: { retainedMediaObjectsPurgedAt: at, updatedAt: at }, $unset: { retainedMediaObjectKeys: "" } }
        );
        if (mediaAudit.matchedCount !== 1) throw new Error("retained_media_purge_audit_unconfirmed");
      }
      const result = await tombstoneStore.remove({ tenantId: String(tenant), lifecycleKey: tombstone.lifecycleKey });
      if (!result || (result.deleted !== true && result.alreadyAbsent !== true)) {
        throw new Error("deletion_tombstone_removal_unconfirmed");
      }
      summary.removed += 1;
    }

    const expiredBackupManifests = await backupManifests.deleteMany({
      state: "deleted",
      expiresAt: { $lte: at }
    });
    summary.backupManifestsRemoved = expiredBackupManifests.deletedCount ?? 0;

    return summary;
  }

  return Object.freeze({ createSuspensionCase, placeLegalHold, cancelForRenewal, purgeBatch, reconcileRestoredTenants, cleanupExpiredTombstones, purgeCollections: PURGE_COLLECTIONS });
}
