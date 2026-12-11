import { ObjectId } from "mongodb";
import { randomUUID } from "node:crypto";
import { createAuditService } from "../audit/service.js";

const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$/;
const SAFE_DB = /^[A-Za-z0-9_-]{1,38}$/;
const MAX_BACKUP_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function validDate(value, name) {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new TypeError(name + " must be a valid Date");
  return value;
}

function normalizeTenantIds(values) {
  if (!Array.isArray(values) || values.length > 50_000) {
    throw new TypeError("tenantIdsIncluded must be a bounded array");
  }
  const ids = values.map((value) => {
    if (value instanceof ObjectId) return value;
    if (typeof value !== "string" || !/^[a-f0-9]{24}$/i.test(value)) throw new TypeError("Invalid tenantIdsIncluded entry");
    return new ObjectId(value);
  });
  const unique = new Map(ids.map((id) => [id.toHexString(), id]));
  if (unique.size !== ids.length) throw new TypeError("tenantIdsIncluded must not contain duplicates");
  return ids;
}

function validateCollectionManifest(collectionCounts = {}, indexNames = {}, collectionDigests = {}) {
  if (!collectionCounts || typeof collectionCounts !== "object" || Array.isArray(collectionCounts) ||
      !indexNames || typeof indexNames !== "object" || Array.isArray(indexNames) ||
      !collectionDigests || typeof collectionDigests !== "object" || Array.isArray(collectionDigests)) {
    throw new TypeError("Invalid backup collection manifest");
  }
  const names = Object.keys(collectionCounts).sort();
  if (names.length < 1 || names.length > 2_000 || names.some((name) => !/^[A-Za-z0-9_-]{1,120}$/.test(name))) {
    throw new TypeError("Backup manifest must describe at least one valid collection");
  }
  if (JSON.stringify(names) !== JSON.stringify(Object.keys(indexNames).sort())) throw new TypeError("Backup index manifest must match collections");
  if (JSON.stringify(names) !== JSON.stringify(Object.keys(collectionDigests).sort())) throw new TypeError("Backup content digests must match collections");
  for (const name of names) {
    if (!Number.isSafeInteger(collectionCounts[name]) || collectionCounts[name] < 0) throw new TypeError("Invalid backup collection count");
    if (!Array.isArray(indexNames[name]) || indexNames[name].length < 1 || indexNames[name].length > 100 ||
        indexNames[name].some((index) => typeof index !== "string" || index.length < 1 || index.length > 128) ||
        new Set(indexNames[name]).size !== indexNames[name].length) {
      throw new TypeError("Invalid backup index names");
    }
    if (typeof collectionDigests[name] !== "string" || !/^[a-f0-9]{64}$/i.test(collectionDigests[name])) {
      throw new TypeError("Invalid backup collection content digest");
    }
  }
  return {
    collectionCounts: Object.fromEntries(names.map((name) => [name, collectionCounts[name]])),
    indexNames: Object.fromEntries(names.map((name) => [name, [...indexNames[name]].sort()])),
    collectionDigests: Object.fromEntries(names.map((name) => [name, collectionDigests[name].toLowerCase()]))
  };
}

export function createBackupService({ db, now = () => new Date(), verifyBackup, verifyRestore, deleteProviderBackup, listLegalHolds, listDeletionTombstones }) {
  if (!db || typeof db.collection !== "function" || !db.client?.startSession) throw new TypeError("Backup service requires transactional MongoDB");
  if (verifyBackup !== undefined && typeof verifyBackup !== "function") throw new TypeError("verifyBackup must be a function");
  if (verifyRestore !== undefined && typeof verifyRestore !== "function") throw new TypeError("verifyRestore must be a function");
  if (deleteProviderBackup !== undefined && typeof deleteProviderBackup !== "function") throw new TypeError("deleteProviderBackup must be a function");
  const manifests = db.collection("backup_manifests");
  const retentionCases = db.collection("retention_cases");
  const audit = createAuditService({ db, now });

  async function assertNoActiveLegalHold(tenantIds) {
    if (typeof listLegalHolds !== "function") throw new Error("legal_hold_marker_store_not_configured");
    const markers = await listLegalHolds();
    if (!Array.isArray(markers)) throw new Error("legal_hold_marker_list_invalid");
    const tenantSet = new Set((tenantIds ?? []).map((value) => String(value).toLowerCase()));
    const marker = markers.find((item) => tenantSet.has(String(item.tenantId).toLowerCase()));
    if (marker) throw new Error("legal_hold_marker_reconciliation_required");
  }

  async function assertTenantBackupRetentionElapsed(tenantIds, at, session) {
    if (!Array.isArray(tenantIds) || tenantIds.length === 0) return;
    const retained = await retentionCases.findOne({
      tenantId: { $in: tenantIds },
      state: { $in: ["retaining", "deleting", "finalizing", "deleted"] },
      $or: [
        { backupRetentionEndsAt: { $gt: at } },
        { backupRetentionEndsAt: { $exists: false } }
      ]
    }, {
      ...(session ? { session } : {}),
      projection: { _id: 1, tenantId: 1, backupRetentionEndsAt: 1 }
    });
    if (retained) throw new Error("backup_retention_window_active");
    if (typeof listDeletionTombstones === "function") {
      const tombstones = await listDeletionTombstones();
      if (!Array.isArray(tombstones)) throw new Error("deletion_tombstone_list_invalid");
      const included = new Set(tenantIds.map((value) => String(value).toLowerCase()));
      for (const tombstone of tombstones) {
        if (!included.has(String(tombstone.tenantId).toLowerCase())) continue;
        if (!(tombstone.backupRetentionEndsAt instanceof Date) ||
            !Number.isFinite(tombstone.backupRetentionEndsAt.getTime()) ||
            tombstone.backupRetentionEndsAt > at) {
          throw new Error("backup_retention_window_active");
        }
      }
    }
  }

  async function register({ provider, backupRef, databaseName, tenantIdsIncluded, partitionKind, backupBatchId, collectionCounts = {}, indexNames = {}, collectionDigests = {}, createdAt = now(), expiresAt }) {
    if (provider !== "mongodb-atlas" && provider !== "logical-archive") throw new TypeError("Unsupported backup provider");
    if (typeof backupRef !== "string" || !SAFE_REF.test(backupRef)) throw new TypeError("backupRef must be an opaque provider reference");
    if (typeof databaseName !== "string" || !SAFE_DB.test(databaseName)) throw new TypeError("Invalid databaseName");
    if (!(createdAt instanceof Date) || !Number.isFinite(createdAt.getTime()) || !(expiresAt instanceof Date) || !Number.isFinite(expiresAt.getTime())) throw new TypeError("Backup timestamps must be valid Dates");
    if (expiresAt <= createdAt || expiresAt.getTime() > createdAt.getTime() + MAX_BACKUP_RETENTION_MS) throw new TypeError("Backup retention must not exceed 30 days");
    const tenantIds = normalizeTenantIds(tenantIdsIncluded);
    if (!["tenant", "platform"].includes(partitionKind) || (partitionKind === "tenant" && tenantIds.length !== 1) || (partitionKind === "platform" && tenantIds.length !== 0)) throw new Error("backup_partition_manifest_scope_invalid");
    if (typeof backupBatchId !== "string" || !/^batch-[A-Za-z0-9-]{20,80}$/.test(backupBatchId)) throw new Error("backup_batch_id_invalid");
    const collectionManifest = validateCollectionManifest(collectionCounts, indexNames, collectionDigests);
    const document = { provider, backupRef, databaseName, tenantIdsIncluded: tenantIds, partitionKind, backupBatchId, legalHoldFence: 0, ...collectionManifest, state: "registered", createdAt, expiresAt, schemaVersion: 1 };
    try {
      const inserted = await manifests.insertOne(document);
      return { id: String(inserted.insertedId), state: document.state, duplicate: false };
    } catch (error) {
      if (error?.code !== 11000) throw error;
      const existing = await manifests.findOne({ provider, backupRef });
      const sameTenants = existing && existing.tenantIdsIncluded?.map(String).sort().join(",") === tenantIds.map(String).sort().join(",");
      const sameCollections = existing && JSON.stringify(existing.collectionCounts ?? {}) === JSON.stringify(collectionManifest.collectionCounts) &&
        JSON.stringify(existing.indexNames ?? {}) === JSON.stringify(collectionManifest.indexNames) &&
        JSON.stringify(existing.collectionDigests ?? {}) === JSON.stringify(collectionManifest.collectionDigests);
      if (!existing || existing.databaseName !== databaseName || existing.partitionKind !== partitionKind || existing.backupBatchId !== backupBatchId || !sameTenants || !sameCollections || existing.createdAt.getTime() !== createdAt.getTime() || existing.expiresAt.getTime() !== expiresAt.getTime()) throw new Error("backup_manifest_conflict");
      return { id: String(existing._id), state: existing.state, duplicate: true };
    }
  }

  async function confirmProviderBackup({ backupRef, checksum, at = now() }) {
    validDate(at, "at");
    if (typeof backupRef !== "string" || !SAFE_REF.test(backupRef)) throw new TypeError("Invalid backupRef");
    if (typeof checksum !== "string" || !/^[a-f0-9]{64}$/i.test(checksum)) throw new TypeError("checksum must be a SHA-256 hex digest");
    const manifest = await manifests.findOne({ backupRef, state: "registered" });
    if (!manifest) {
      const existing = await manifests.findOne({ backupRef });
      if (existing && ["provider_confirmed", "restore_verified", "expiry_eligible", "deletion_in_progress", "deleted"].includes(existing.state) &&
          existing.checksum === checksum.toLowerCase()) {
        return { state: existing.state, duplicate: true };
      }
      throw new Error("backup_manifest_not_confirmable");
    }
    if (typeof verifyBackup !== "function") throw new Error("backup_verifier_not_configured");
    const evidence = await verifyBackup({ provider: manifest.provider, backupRef, databaseName: manifest.databaseName, expectedChecksum: checksum.toLowerCase() });
    if (!evidence || evidence.exists !== true || typeof evidence.checksum !== "string" || evidence.checksum.toLowerCase() !== checksum.toLowerCase()) {
      throw new Error("provider_backup_verification_failed");
    }
    const result = await manifests.updateOne(
      { _id: manifest._id, state: "registered" },
      { $set: { state: "provider_confirmed", checksum: checksum.toLowerCase(), providerConfirmedAt: at } }
    );
    if (result.matchedCount !== 1) throw new Error("backup_manifest_state_changed");
    await audit.append({ actorType: "system", action: "backup.provider_confirmed", metadata: { provider: "backup", backupRef } });
    return { state: "provider_confirmed", duplicate: false };
  }

  async function recordRestoreVerification({ backupRef, restoreCheckId, isolatedDatabaseName, at = now() }) {
    validDate(at, "at");
    if (typeof backupRef !== "string" || !SAFE_REF.test(backupRef)) throw new TypeError("Invalid backupRef");
    if (typeof restoreCheckId !== "string" || !SAFE_REF.test(restoreCheckId)) throw new TypeError("Invalid restoreCheckId");
    if (typeof isolatedDatabaseName !== "string" || !SAFE_DB.test(isolatedDatabaseName)) throw new TypeError("Invalid isolatedDatabaseName");
    const manifest = await manifests.findOne({ backupRef, state: "provider_confirmed" });
    if (!manifest) {
      const existing = await manifests.findOne({ backupRef });
      if (existing && ["restore_verified", "expiry_eligible", "deletion_in_progress", "deleted"].includes(existing.state) &&
          existing.restoreCheckId === restoreCheckId && existing.isolatedDatabaseName === isolatedDatabaseName) {
        return { state: existing.state, duplicate: true };
      }
      throw new Error("provider_confirmed_backup_required");
    }
    if (typeof verifyRestore !== "function") throw new Error("restore_verifier_not_configured");
    if (isolatedDatabaseName === manifest.databaseName) throw new Error("restore_must_use_isolated_database");
    const evidence = await verifyRestore({
      backupRef,
      sourceDatabaseName: manifest.databaseName,
      targetDatabaseName: isolatedDatabaseName,
      tenantIdsIncluded: manifest.tenantIdsIncluded.map(String),
      expectedChecksum: manifest.checksum,
      expectedCollectionCounts: manifest.collectionCounts ?? {},
      expectedIndexes: manifest.indexNames ?? {},
      expectedCollectionDigests: manifest.collectionDigests ?? {}
    });
    if (!evidence || evidence.passed !== true || evidence.sourceBackupRef !== backupRef || evidence.targetDatabaseName !== isolatedDatabaseName || !Number.isInteger(evidence.collectionCount) || evidence.collectionCount < 1 || typeof evidence.integrityDigest !== "string" || !/^[a-f0-9]{64}$/i.test(evidence.integrityDigest)) {
      throw new Error("restore_integrity_check_failed");
    }
    const result = await manifests.updateOne(
      { _id: manifest._id, state: "provider_confirmed" },
      { $set: { state: "restore_verified", restoreVerifiedAt: at, restoreCheckId, isolatedDatabaseName, restoreEvidence: { collectionCount: evidence.collectionCount, integrityDigest: evidence.integrityDigest.toLowerCase() } } }
    );
    if (result.modifiedCount !== 1) throw new Error("backup_manifest_state_changed");
    await audit.append({ actorType: "system", action: "backup.restore_verified", metadata: { provider: "backup", restoreCheckId } });
    return { state: "restore_verified" };
  }

  async function markExpiryEligible({ backupRef, at = now() }) {
    if (typeof backupRef !== "string" || !SAFE_REF.test(backupRef)) throw new TypeError("Invalid backupRef");
    if (!(at instanceof Date) || !Number.isFinite(at.getTime())) throw new TypeError("at must be a valid Date");
    let duplicate = false;
    const initialManifest = await manifests.findOne({ backupRef });
    if (!initialManifest) throw new Error("backup_manifest_not_found");
    if (["provider_confirmed", "restore_verified"].includes(initialManifest.state)) {
      await assertNoActiveLegalHold(initialManifest.tenantIdsIncluded);
    }
    const session = db.client.startSession();
    try {
      await session.withTransaction(async () => {
        const manifest = await manifests.findOne({
          backupRef,
          state: { $in: ["provider_confirmed", "restore_verified"] },
          expiresAt: { $lte: at }
        }, { session });
        if (!manifest) {
          const existing = await manifests.findOne({ backupRef, state: "expiry_eligible", expiresAt: { $lte: at } }, { session });
          if (existing) { duplicate = true; return; }
          throw new Error("backup_not_expired_or_not_confirmed");
        }
        if (!Array.isArray(manifest.tenantIdsIncluded)) {
          throw new Error("backup_manifest_tenant_scope_missing");
        }
        const held = await retentionCases.findOne({
          tenantId: { $in: manifest.tenantIdsIncluded },
          legalHold: true,
          state: { $in: ["retaining", "deleting"] }
        }, { session, projection: { _id: 1, tenantId: 1 } });
        if (held) throw new Error("legal_hold_blocks_backup_expiry");
        await assertTenantBackupRetentionElapsed(manifest.tenantIdsIncluded, at, session);
        const legalHoldFenceFilter = manifest.legalHoldFence === undefined
          ? { $or: [{ legalHoldFence: { $exists: false } }, { legalHoldFence: 0 }] }
          : { legalHoldFence: manifest.legalHoldFence };
        const result = await manifests.updateOne(
          { _id: manifest._id, state: manifest.state, expiresAt: { $lte: at }, ...legalHoldFenceFilter },
          { $set: { state: "expiry_eligible", expiryEligibleAt: at } },
          { session }
        );
        if (result.modifiedCount !== 1) throw new Error("backup_manifest_state_changed");
        await audit.append({
          actorType: "system",
          action: "backup.expiry_eligible",
          metadata: { provider: "backup", backupRef },
          session
        });
      });
    } finally {
      await session.endSession();
    }
    return { state: "expiry_eligible", duplicate };
  }

  async function deleteExpiredBackup({ backupRef, at = now() }) {
    if (typeof backupRef !== "string" || !SAFE_REF.test(backupRef)) throw new TypeError("Invalid backupRef");
    if (typeof deleteProviderBackup !== "function") throw new Error("backup_deletion_adapter_not_configured");
    if (!(at instanceof Date) || !Number.isFinite(at.getTime())) throw new TypeError("at must be a valid Date");

    const initialManifest = await manifests.findOne({ backupRef });
    if (initialManifest && initialManifest.state !== "deleted") {
      await assertNoActiveLegalHold(initialManifest.tenantIdsIncluded);
    }
    const claimToken = randomUUID();
    const leaseUntil = new Date(at.getTime() + 5 * 60 * 1000);
    let claimedManifest;
    const claimSession = db.client.startSession();
    try {
      await claimSession.withTransaction(async () => {
        const manifest = await manifests.findOne({
          backupRef,
          state: { $in: ["expiry_eligible", "deletion_in_progress"] },
          expiresAt: { $lte: at }
        }, { session: claimSession });
        if (!manifest) {
          const existing = await manifests.findOne({ backupRef, state: "deleted" }, { session: claimSession });
          if (existing) {
            claimedManifest = { alreadyDeleted: true };
            return;
          }
          throw new Error("backup_not_expiry_eligible");
        }
        if (manifest.state === "deletion_in_progress" && manifest.deletionLeaseUntil instanceof Date && manifest.deletionLeaseUntil > at) {
          throw new Error("backup_deletion_already_in_progress");
        }
        const held = await retentionCases.findOne({
          tenantId: { $in: manifest.tenantIdsIncluded ?? [] },
          legalHold: true,
          state: { $in: ["retaining", "deleting"] }
        }, { session: claimSession, projection: { _id: 1 } });
        if (held) throw new Error("legal_hold_blocks_backup_expiry");
        await assertTenantBackupRetentionElapsed(manifest.tenantIdsIncluded ?? [], at, claimSession);
        const changed = await manifests.updateOne(
          {
            _id: manifest._id,
            state: manifest.state,
            legalHoldFence: manifest.legalHoldFence ?? 0,
            ...(manifest.state === "deletion_in_progress" ? { deletionLeaseUntil: { $lte: at } } : {})
          },
          {
            $set: {
              state: "deletion_in_progress",
              deletionStartedAt: manifest.deletionStartedAt ?? at,
              deletionLeaseToken: claimToken,
              deletionLeaseUntil: leaseUntil
            }
          },
          { session: claimSession }
        );
        if (changed.modifiedCount !== 1) throw new Error("backup_manifest_state_changed");
        claimedManifest = { ...manifest, _id: manifest._id, deletionLeaseToken: claimToken };
      });
    } finally {
      await claimSession.endSession();
    }
    if (claimedManifest?.alreadyDeleted) return { state: "deleted", duplicate: true };
    if (!claimedManifest) throw new Error("backup_deletion_claim_failed");

    // The manifest is leased before the external call. Legal-hold placement updates
    // the same manifest documents in its MongoDB transaction, so it either wins
    // before this claim or is rejected while provider deletion is in progress.
    await assertNoActiveLegalHold(claimedManifest.tenantIdsIncluded);
    const providerResult = await deleteProviderBackup({
      provider: claimedManifest.provider,
      backupRef,
      databaseName: claimedManifest.databaseName,
      idempotencyKey: "backup-delete:" + backupRef
    });
    if (!providerResult || (providerResult.deleted !== true && providerResult.alreadyAbsent !== true)) {
      throw new Error("provider_backup_deletion_unconfirmed");
    }

    const completeSession = db.client.startSession();
    try {
      await completeSession.withTransaction(async () => {
        const changed = await manifests.updateOne(
          { _id: claimedManifest._id, state: "deletion_in_progress", deletionLeaseToken: claimToken },
          { $set: { state: "deleted", deletedAt: at }, $unset: { deletionLeaseToken: "", deletionLeaseUntil: "" } },
          { session: completeSession }
        );
        if (changed.modifiedCount !== 1) {
          const existing = await manifests.findOne({ _id: claimedManifest._id, state: "deleted" }, { session: completeSession });
          if (!existing) throw new Error("backup_manifest_state_changed");
        }
        await audit.append({
          actorType: "system",
          action: "backup.deleted",
          metadata: { provider: "backup", backupRef },
          session: completeSession
        });
      });
    } finally {
      await completeSession.endSession();
    }
    return { state: "deleted", duplicate: false };
  }

  return Object.freeze({ register, confirmProviderBackup, recordRestoreVerification, markExpiryEligible, deleteExpiredBackup });
}
