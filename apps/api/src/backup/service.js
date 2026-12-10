import { createAuditService } from "../audit/service.js";

const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$/;
const SAFE_DB = /^[A-Za-z0-9_-]{1,64}$/;
const MIN_BACKUP_RETENTION_MS = 60 * 24 * 60 * 60 * 1000;

export function createBackupService({ db, now = () => new Date() }) {
  if (!db || typeof db.collection !== "function" || !db.client?.startSession) throw new TypeError("Backup service requires transactional MongoDB");
  const manifests = db.collection("backup_manifests");
  const retentionCases = db.collection("retention_cases");
  const audit = createAuditService({ db, now });

  async function register({ provider, backupRef, databaseName, createdAt = now(), expiresAt }) {
    if (provider !== "mongodb-atlas") throw new TypeError("Unsupported backup provider");
    if (typeof backupRef !== "string" || !SAFE_REF.test(backupRef)) throw new TypeError("backupRef must be an opaque provider reference");
    if (typeof databaseName !== "string" || !SAFE_DB.test(databaseName)) throw new TypeError("Invalid databaseName");
    if (!(createdAt instanceof Date) || !Number.isFinite(createdAt.getTime()) || !(expiresAt instanceof Date) || !Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() < createdAt.getTime() + MIN_BACKUP_RETENTION_MS) throw new TypeError("Backup retention must be at least 60 days");
    const document = { provider, backupRef, databaseName, state: "registered", createdAt, expiresAt, schemaVersion: 1 };
    try {
      const inserted = await manifests.insertOne(document);
      return { id: String(inserted.insertedId), state: document.state, duplicate: false };
    } catch (error) {
      if (error?.code !== 11000) throw error;
      const existing = await manifests.findOne({ provider, backupRef });
      if (!existing || existing.databaseName !== databaseName || existing.createdAt.getTime() !== createdAt.getTime() || existing.expiresAt.getTime() !== expiresAt.getTime()) throw new Error("backup_manifest_conflict");
      return { id: String(existing._id), state: existing.state, duplicate: true };
    }
  }

  async function confirmProviderBackup({ backupRef, checksum, at = now() }) {
    if (typeof backupRef !== "string" || !SAFE_REF.test(backupRef)) throw new TypeError("Invalid backupRef");
    if (typeof checksum !== "string" || !/^[a-f0-9]{64}$/i.test(checksum)) throw new TypeError("checksum must be a SHA-256 hex digest");
    const result = await manifests.updateOne({ provider: "mongodb-atlas", backupRef, state: "registered" }, { $set: { state: "provider_confirmed", checksum: checksum.toLowerCase(), providerConfirmedAt: at } });
    if (result.matchedCount !== 1) throw new Error("backup_manifest_not_confirmable");
    await audit.append({ actorType: "system", action: "backup.provider_confirmed", metadata: { provider: "mongodb-atlas", backupRef } });
    return { state: "provider_confirmed" };
  }

  async function recordRestoreVerification({ backupRef, restoreCheckId, isolatedDatabaseName, dataIntegrityPassed, at = now() }) {
    if (typeof backupRef !== "string" || !SAFE_REF.test(backupRef)) throw new TypeError("Invalid backupRef");
    if (typeof restoreCheckId !== "string" || !SAFE_REF.test(restoreCheckId)) throw new TypeError("Invalid restoreCheckId");
    if (typeof isolatedDatabaseName !== "string" || !SAFE_DB.test(isolatedDatabaseName)) throw new TypeError("Invalid isolatedDatabaseName");
    if (typeof dataIntegrityPassed !== "boolean") throw new TypeError("dataIntegrityPassed must be boolean");
    const manifest = await manifests.findOne({ provider: "mongodb-atlas", backupRef, state: "provider_confirmed" });
    if (!manifest) throw new Error("provider_confirmed_backup_required");
    if (isolatedDatabaseName === manifest.databaseName) throw new Error("restore_must_use_isolated_database");
    if (!dataIntegrityPassed) throw new Error("restore_integrity_check_failed");
    const result = await manifests.updateOne({ _id: manifest._id, state: "provider_confirmed" }, { $set: { state: "restore_verified", restoreVerifiedAt: at, restoreCheckId, isolatedDatabaseName } });
    if (result.modifiedCount !== 1) throw new Error("backup_manifest_state_changed");
    await audit.append({ actorType: "system", action: "backup.restore_verified", metadata: { provider: "mongodb-atlas" } });
    return { state: "restore_verified" };
  }

  async function markExpiryEligible({ backupRef, at = now() }) {
    if (typeof backupRef !== "string" || !SAFE_REF.test(backupRef)) throw new TypeError("Invalid backupRef");
    const manifest = await manifests.findOne({ provider: "mongodb-atlas", backupRef, state: { $in: ["provider_confirmed", "restore_verified"] }, expiresAt: { $lte: at } });
    if (!manifest) throw new Error("backup_not_expired_or_not_confirmed");
    const held = await retentionCases.findOne({ legalHold: true, state: { $in: ["retaining", "deleting"] } }, { projection: { _id: 1 } });
    if (held) throw new Error("legal_hold_blocks_backup_expiry");
    const result = await manifests.updateOne({ _id: manifest._id, state: manifest.state, expiresAt: { $lte: at } }, { $set: { state: "expiry_eligible", expiryEligibleAt: at } });
    if (result.modifiedCount !== 1) throw new Error("backup_manifest_state_changed");
    await audit.append({ actorType: "system", action: "backup.expiry_eligible", metadata: { provider: "mongodb-atlas" } });
    return { state: "expiry_eligible" };
  }

  return Object.freeze({ register, confirmProviderBackup, recordRestoreVerification, markExpiryEligible });
}