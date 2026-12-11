import { randomUUID } from "node:crypto";
import { createBackupService } from "./service.js";
import { createLogicalArchiveProvider } from "./logical-archive-provider.js";
import { createR2ObjectStorage } from "../storage/r2-object-storage.js";
import { createR2DeletionTombstoneStore } from "../retention/r2-deletion-adapters.js";

const SCHEDULER_LOCK_ID = "backup-scheduler";
const SCHEDULER_LEASE_MS = 120_000;
const SCHEDULER_HEARTBEAT_MS = 30_000;
const MAX_EXPIRY_BATCH = 100;
const validDate = (value) => value instanceof Date && Number.isFinite(value.getTime());

export function createBackupRuntime({
  db, mongoUri, databaseName, r2Config, storage: suppliedStorage, writeGate, log, workerId,
  now = () => new Date(), backupIntervalHours = 24, expirySweepIntervalHours = 24,
  pollIntervalMs = 60_000, runCommand, onReady, prefix = "strong-think-mastermind/backups"
}) {
  if (!db || typeof db.collection !== "function" || !db.client?.startSession) throw new TypeError("Backup runtime requires transactional MongoDB");
  if (typeof mongoUri !== "string" || !mongoUri.startsWith("mongodb")) throw new TypeError("Backup runtime requires MongoDB URI");
  if (typeof databaseName !== "string" || !/^[A-Za-z0-9_-]{1,38}$/.test(databaseName)) throw new TypeError("Invalid backup database name");
  if (!suppliedStorage && !r2Config) throw new TypeError("Backup runtime requires R2 storage configuration");
  if (!writeGate || typeof writeGate.quiesceWrites !== "function" || typeof writeGate.enterWrite !== "function") throw new TypeError("Backup runtime requires platform write gate");
  if (!log || typeof log.info !== "function" || typeof log.warn !== "function" || typeof log.error !== "function") throw new TypeError("Backup runtime requires logger");
  if (typeof workerId !== "string" || !/^[A-Za-z0-9._:-]{1,100}$/.test(workerId)) throw new TypeError("Invalid backup scheduler identity");
  if (!Number.isInteger(backupIntervalHours) || backupIntervalHours < 6 || backupIntervalHours > 168) throw new TypeError("backupIntervalHours must be 6–168");
  if (!Number.isInteger(expirySweepIntervalHours) || expirySweepIntervalHours < 1 || expirySweepIntervalHours > 168) throw new TypeError("expirySweepIntervalHours must be 1–168");
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 5_000 || pollIntervalMs > 300_000) throw new TypeError("pollIntervalMs must be 5s–5m");

  const storage = suppliedStorage ?? createR2ObjectStorage(r2Config);
  const tombstoneStore = createR2DeletionTombstoneStore({ storage });
  const provider = createLogicalArchiveProvider({
    mongoUri, databaseName, db, storage,
    quiesceWrites: () => writeGate.quiesceWrites(),
    now, prefix, ...(runCommand ? { runCommand } : {})
  });
  const backup = createBackupService({
    db, now, verifyBackup: provider.verifyBackup, verifyRestore: provider.verifyRestore,
    deleteProviderBackup: provider.deleteProviderBackup,
    listLegalHolds: tombstoneStore.listLegalHolds,
    listDeletionTombstones: tombstoneStore.list
  });
  const locks = db.collection("runtime_locks");
  const manifests = db.collection("backup_manifests");
  const token = randomUUID();
  const backupIntervalMs = backupIntervalHours * 60 * 60 * 1000;
  const expirySweepIntervalMs = expirySweepIntervalHours * 60 * 60 * 1000;

  let started = false;
  let leader = false;
  let ready = false;
  let maintenancePromise = null;
  let tickTimer = null;
  let heartbeatTimer = null;
  let lastSuccessfulAt = null;
  let lastBackupRef = null;
  let lastBackupBatchId = null;
  let lastVerifiedAt = null;
  let lastChecksum = null;
  let lastObjectCheckAt = null;
  let nextBackupAt = null;
  let notifiedReadinessKey = null;

  function currentTime() {
    const at = now();
    if (!validDate(at)) throw new TypeError("Backup runtime clock returned invalid Date");
    return at;
  }
  function status() {
    const at = currentTime();
    const fresh = validDate(lastSuccessfulAt) && at.getTime() - lastSuccessfulAt.getTime() <= backupIntervalMs + 60 * 60 * 1000;
    return Object.freeze({ started, leader, ready: ready && fresh, lastSuccessfulAt: validDate(lastSuccessfulAt) ? lastSuccessfulAt : null, lastVerifiedAt: validDate(lastVerifiedAt) ? lastVerifiedAt : null, lastBackupRef, lastBackupBatchId, nextBackupAt: validDate(nextBackupAt) ? nextBackupAt : null });
  }
  function startHeartbeat() {
    if (heartbeatTimer) return;
    heartbeatTimer = setInterval(() => {
      renewLease().catch((error) => {
        leader = false;
        log.error("Backup scheduler lease renewal failed", { errorCode: String(error?.message ?? "backup_scheduler_lease_failed").slice(0, 80) });
      });
    }, SCHEDULER_HEARTBEAT_MS);
    heartbeatTimer.unref?.();
  }
  async function acquireLease() {
    const at = currentTime();
    try {
      const result = await locks.findOneAndUpdate(
        { _id: SCHEDULER_LOCK_ID, $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lte: at } }, { ownerToken: token }] },
        {
          $set: { state: "scheduler", activeWrites: 0, ownerToken: token, leaseUntil: new Date(at.getTime() + SCHEDULER_LEASE_MS), updatedAt: at },
          $setOnInsert: { createdAt: at, schemaVersion: 1 }
        },
        { upsert: true, returnDocument: "after" }
      );
      leader = result?.ownerToken === token;
    } catch (error) {
      if (error?.code === 11000) leader = false;
      else throw error;
    }
    if (leader) startHeartbeat();
    return leader;
  }
  async function renewLease() {
    if (!leader) return false;
    const at = currentTime();
    const result = await locks.updateOne(
      { _id: SCHEDULER_LOCK_ID, ownerToken: token, leaseUntil: { $gt: at } },
      { $set: { leaseUntil: new Date(at.getTime() + SCHEDULER_LEASE_MS), updatedAt: at } }
    );
    if (result.matchedCount !== 1) { leader = false; throw new Error("backup_scheduler_lease_lost"); }
    return true;
  }
  async function releaseLease() {
    if (!leader) return false;
    const at = currentTime();
    const result = await locks.updateOne(
      { _id: SCHEDULER_LOCK_ID, ownerToken: token },
      { $set: { leaseUntil: at, updatedAt: at }, $unset: { ownerToken: "" } }
    );
    leader = false;
    return result.modifiedCount === 1;
  }
  async function persistSchedulerState(values) {
    if (!leader) throw new Error("backup_scheduler_lease_required");
    const at = currentTime();
    const result = await locks.updateOne({ _id: SCHEDULER_LOCK_ID, ownerToken: token }, { $set: { ...values, updatedAt: at } });
    if (result.matchedCount !== 1) { leader = false; ready = false; throw new Error("backup_scheduler_lease_lost"); }
  }
  async function notifyBackupReady() {
    const readinessKey = lastBackupRef + ":" + (validDate(lastVerifiedAt) ? lastVerifiedAt.getTime() : 0);
    if (typeof onReady !== "function" || !ready || !lastBackupRef || notifiedReadinessKey === readinessKey) return;
    try {
      await onReady(status());
      notifiedReadinessKey = readinessKey;
    } catch (error) {
      log.warn("Backup-ready notification failed; it will be retried", {
        errorCode: String(error?.message ?? "backup_ready_notification_failed").slice(0, 80)
      });
    }
  }

  async function performBackup() {
    if (!leader) throw new Error("backup_scheduler_lease_required");
    await renewLease();
    const backupBatchId = "batch-" + randomUUID();
    const tenantRows = await db.collection("tenants").find(
      { status: { $ne: "deleted" } },
      { projection: { _id: 1 }, sort: { _id: 1 } }
    ).toArray();
    const snapshots = [];

    async function registerAndVerify(snapshot) {
      try {
        await backup.register({
          provider: snapshot.provider, backupRef: snapshot.backupRef, databaseName: snapshot.databaseName,
          tenantIdsIncluded: snapshot.tenantIdsIncluded, partitionKind: snapshot.partitionKind,
          backupBatchId: snapshot.backupBatchId, collectionCounts: snapshot.collectionCounts,
          indexNames: snapshot.indexNames, collectionDigests: snapshot.collectionDigests,
          createdAt: snapshot.createdAt, expiresAt: snapshot.expiresAt
        });
      } catch (error) {
        await provider.deleteProviderBackup({ backupRef: snapshot.backupRef, databaseName: snapshot.databaseName }).catch(() => {});
        throw error;
      }
      await backup.confirmProviderBackup({ backupRef: snapshot.backupRef, checksum: snapshot.checksum, at: currentTime() });
      await backup.recordRestoreVerification({
        backupRef: snapshot.backupRef,
        restoreCheckId: "restore-check-" + randomUUID(),
        isolatedDatabaseName: "phase9_restore_" + randomUUID().replaceAll("-", "").slice(0, 20),
        at: currentTime()
      });
      snapshots.push(snapshot);
    }

    for (const tenant of tenantRows) {
      const snapshot = await provider.createBackup({ tenantId: String(tenant._id), backupBatchId });
      await registerAndVerify(snapshot);
    }
    const platformSnapshot = await provider.createBackup({ platformOnly: true, backupBatchId });
    await registerAndVerify(platformSnapshot);

    const verifiedAt = currentTime();
    lastSuccessfulAt = new Date(Math.min(...snapshots.map((snapshot) => snapshot.createdAt.getTime())));
    lastVerifiedAt = verifiedAt;
    lastBackupRef = platformSnapshot.backupRef;
    lastBackupBatchId = backupBatchId;
    lastChecksum = platformSnapshot.checksum;
    lastObjectCheckAt = verifiedAt;
    ready = true;
    nextBackupAt = new Date(lastSuccessfulAt.getTime() + backupIntervalMs);
    await persistSchedulerState({
      lastBackupAt: lastSuccessfulAt, lastBackupVerifiedAt: verifiedAt,
      lastBackupRef: platformSnapshot.backupRef, lastBackupBatchId: backupBatchId, nextBackupAt
    });
    await notifyBackupReady();
    log.info("Tenant-partitioned and platform-only backup batch passed isolated restore verification", {
      backupBatchId, partitionCount: snapshots.length, tenantCount: tenantRows.length,
      collectionCount: snapshots.reduce((sum, snapshot) => sum + Object.keys(snapshot.collectionCounts).length, 0),
      archiveBytes: snapshots.reduce((sum, snapshot) => sum + snapshot.archiveBytes, 0)
    });
    return { backupBatchId, snapshots };
  }
  async function refreshLatestVerifiedBackup() {
    const at = currentTime();
    const latest = await manifests.find(
      { state: "restore_verified", partitionKind: "platform", backupBatchId: { $exists: true }, expiresAt: { $gt: at } },
      { sort: { createdAt: -1 }, limit: 1 }
    ).toArray();
    const platformManifest = latest[0];
    if (!platformManifest || !validDate(platformManifest.createdAt) ||
        !validDate(platformManifest.restoreVerifiedAt) || typeof platformManifest.checksum !== "string") {
      ready = false; lastSuccessfulAt = null; lastVerifiedAt = null; lastBackupRef = null; lastChecksum = null; return false;
    }
    const batch = await manifests.find(
      { backupBatchId: platformManifest.backupBatchId, state: "restore_verified", expiresAt: { $gt: at } }
    ).toArray();
    const currentTenants = await db.collection("tenants").find(
      { status: { $ne: "deleted" } }, { projection: { _id: 1 } }
    ).toArray();
    const expectedTenantIds = currentTenants.map((row) => String(row._id).toLowerCase()).sort();
    const tenantManifests = batch.filter((item) => item.partitionKind === "tenant");
    const actualTenantIds = tenantManifests.flatMap((item) => (item.tenantIdsIncluded ?? []).map((id) => String(id).toLowerCase())).sort();
    const hasPlatformPartition = batch.filter((item) => item.partitionKind === "platform" && (item.tenantIdsIncluded ?? []).length === 0).length === 1;
    if (!hasPlatformPartition || JSON.stringify(actualTenantIds) !== JSON.stringify(expectedTenantIds) ||
        tenantManifests.length !== expectedTenantIds.length || batch.length !== expectedTenantIds.length + 1) {
      ready = false; lastSuccessfulAt = null; lastVerifiedAt = null; lastBackupRef = null; lastChecksum = null; return false;
    }
    for (const manifest of batch) {
      if (!validDate(manifest.createdAt) || !validDate(manifest.restoreVerifiedAt) ||
          typeof manifest.checksum !== "string" || !/^[a-f0-9]{64}$/i.test(manifest.checksum)) {
        ready = false; lastSuccessfulAt = null; lastVerifiedAt = null; lastBackupRef = null; lastChecksum = null; return false;
      }
      const evidence = await provider.verifyBackup({ backupRef: manifest.backupRef, databaseName: manifest.databaseName });
      if (evidence?.exists !== true || evidence.checksum !== manifest.checksum) {
        ready = false; lastSuccessfulAt = null; lastVerifiedAt = null; lastBackupRef = null; lastChecksum = null; return false;
      }
    }
    const oldestCreatedAt = new Date(Math.min(...batch.map((item) => item.createdAt.getTime())));
    const age = at.getTime() - oldestCreatedAt.getTime();
    if (age < 0 || age > backupIntervalMs + 60 * 60 * 1000) {
      ready = false; lastSuccessfulAt = oldestCreatedAt; lastVerifiedAt = null; lastBackupRef = platformManifest.backupRef; lastChecksum = platformManifest.checksum; return false;
    }
    ready = true; lastSuccessfulAt = oldestCreatedAt; lastVerifiedAt = at;
    lastBackupRef = platformManifest.backupRef; lastBackupBatchId = platformManifest.backupBatchId; lastChecksum = platformManifest.checksum;
    lastObjectCheckAt = at; nextBackupAt = new Date(oldestCreatedAt.getTime() + backupIntervalMs);
    await notifyBackupReady();
    return true;
  }
  async function recoverRegisteredBackups(at) {
    const pending = await manifests.find({
      state: { $in: ["registered", "provider_confirmed"] },
      createdAt: { $lte: new Date(at.getTime() - 5 * 60 * 1000) }
    }, { sort: { createdAt: 1 }, limit: 20 }).toArray();
    let recovered = 0;
    for (const manifest of pending) {
      const evidence = await provider.verifyBackup({ backupRef: manifest.backupRef, databaseName: manifest.databaseName });
      if (evidence?.exists !== true || typeof evidence.checksum !== "string") continue;
      if (manifest.state === "registered") {
        await backup.confirmProviderBackup({ backupRef: manifest.backupRef, checksum: evidence.checksum, at });
      } else if (manifest.checksum !== evidence.checksum) {
        throw new Error("backup_recovery_checksum_mismatch");
      }
      await backup.recordRestoreVerification({
        backupRef: manifest.backupRef, restoreCheckId: "restore-recovery-" + randomUUID(),
        isolatedDatabaseName: "phase9_restore_" + randomUUID().replaceAll("-", "").slice(0, 20), at
      });
      recovered += 1;
    }
    return recovered;
  }
  async function sweepExpiredBackups() {
    if (!leader) throw new Error("backup_scheduler_lease_required");
    const releaseWrite = await writeGate.enterWrite();
    if (typeof releaseWrite !== "function") throw new Error("backup_write_gate_unavailable");
    try {
      const at = currentTime();
      const recovered = await recoverRegisteredBackups(at);
      const due = await manifests.find({
        state: { $in: ["provider_confirmed", "restore_verified", "expiry_eligible", "deletion_in_progress"] },
        expiresAt: { $lte: at }
      }, { sort: { expiresAt: 1 }, limit: MAX_EXPIRY_BATCH }).toArray();
      let deleted = 0, held = 0;
      for (const manifest of due) {
        try {
          if (manifest.state !== "expiry_eligible" && manifest.state !== "deletion_in_progress") await backup.markExpiryEligible({ backupRef: manifest.backupRef, at });
          await backup.deleteExpiredBackup({ backupRef: manifest.backupRef, at });
          deleted += 1;
        } catch (error) {
          if (["legal_hold_marker_reconciliation_required", "legal_hold_blocks_backup_expiry", "backup_retention_window_active", "backup_deletion_already_in_progress"].includes(error?.message)) { held += 1; continue; }
          throw error;
        }
      }
      await persistSchedulerState({ lastExpirySweepAt: at, nextExpirySweepAt: new Date(at.getTime() + expirySweepIntervalMs) });
      if (deleted || held || recovered) log.info("Backup expiry sweep completed", { examined: due.length, deleted, held, recovered });
      return { examined: due.length, deleted, held, recovered };
    } finally { await releaseWrite(); }
  }
  async function runMaintenance() {
    if (!started) throw new Error("backup_runtime_not_started");
    if (maintenancePromise) return maintenancePromise;
    maintenancePromise = (async () => {
      if (!leader && !await acquireLease()) { await refreshLatestVerifiedBackup(); return status(); }
      await renewLease();
      await provider.checkTools();
      const at = currentTime();
      if (ready && lastBackupRef && lastChecksum &&
          (!validDate(lastObjectCheckAt) || at.getTime() - lastObjectCheckAt.getTime() >= 60 * 1000)) {
        try {
          const presence = await provider.verifyBackupPresence({ backupRef: lastBackupRef, databaseName, expectedChecksum: lastChecksum });
          lastObjectCheckAt = at;
          if (presence.exists !== true || presence.checksumMatches !== true) {
            ready = false; lastSuccessfulAt = null; lastVerifiedAt = null; lastBackupRef = null; lastChecksum = null;
          }
        } catch (error) {
          ready = false; lastSuccessfulAt = null; lastVerifiedAt = null; lastBackupRef = null; lastChecksum = null;
          throw error;
        }
      }
      const schedulerState = await locks.findOne({ _id: SCHEDULER_LOCK_ID, ownerToken: token });
      const shouldRefresh = !ready || !validDate(lastSuccessfulAt) || at.getTime() - lastSuccessfulAt.getTime() > backupIntervalMs + 60 * 60 * 1000;
      const latestValid = shouldRefresh ? await refreshLatestVerifiedBackup() : ready;
      const backupDue = !latestValid || !validDate(schedulerState?.lastBackupAt) || at.getTime() - schedulerState.lastBackupAt.getTime() >= backupIntervalMs;
      if (backupDue) await performBackup();
      const latestState = await locks.findOne({ _id: SCHEDULER_LOCK_ID, ownerToken: token });
      const expiryDue = !validDate(latestState?.lastExpirySweepAt) || at.getTime() - latestState.lastExpirySweepAt.getTime() >= expirySweepIntervalMs;
      if (expiryDue) await sweepExpiredBackups();
      await notifyBackupReady();
      const persisted = await locks.findOne({ _id: SCHEDULER_LOCK_ID, ownerToken: token });
      nextBackupAt = validDate(persisted?.nextBackupAt) ? persisted.nextBackupAt : nextBackupAt;
      return status();
    })();
    try { return await maintenancePromise; }
    finally { maintenancePromise = null; }
  }
  function scheduleNext() {
    if (!started || tickTimer) return;
    tickTimer = setTimeout(async () => {
      tickTimer = null;
      try { await runMaintenance(); }
      catch (error) { log.warn("Backup scheduler cycle failed; retry will follow", { errorCode: String(error?.message ?? "backup_scheduler_failed").slice(0, 80) }); }
      finally { scheduleNext(); }
    }, pollIntervalMs);
    tickTimer.unref?.();
  }
  async function start() {
    if (started) return status();
    started = true;
    try { await runMaintenance(); }
    catch (error) {
      ready = false;
      log.error("Backup runtime did not reach verified readiness", { errorCode: String(error?.message ?? "backup_initialization_failed").slice(0, 280) });
    }
    scheduleNext();
    return status();
  }
  async function stop() {
    if (!started) return false;
    started = false;
    if (tickTimer) clearTimeout(tickTimer);
    tickTimer = null;
    await maintenancePromise?.catch(() => {});
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    try { await releaseLease(); }
    finally { ready = false; }
    return true;
  }
  return Object.freeze({ start, stop, status, runMaintenance, storage, tombstoneStore, backup, provider });
}
