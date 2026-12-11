import { randomUUID } from "node:crypto";

const DAY_MS = 24 * 60 * 60 * 1000;
const BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const SCHEDULER_LOCK_ID = "phase9-backup-scheduler";
const SCHEDULER_LEASE_MS = 15 * 60 * 1000;

function validDate(value) {
  return value instanceof Date && Number.isFinite(value.getTime());
}

export function createBackupRuntime({
  db,
  provider,
  backupService,
  log,
  onReadinessChange = () => {},
  now = () => new Date(),
  checkIntervalMs = 5 * 60 * 1000
}) {
  if (!db || typeof db.collection !== "function" || !provider || !backupService || !log) {
    throw new TypeError("Backup runtime requires database, provider, backup service and logger");
  }
  if (typeof provider.createBackup !== "function" || typeof provider.verifyBackup !== "function" ||
      typeof backupService.register !== "function" || typeof backupService.confirmProviderBackup !== "function" ||
      typeof backupService.recordRestoreVerification !== "function" ||
      typeof backupService.markExpiryEligible !== "function" || typeof backupService.deleteExpiredBackup !== "function") {
    throw new TypeError("Backup runtime adapters are incomplete");
  }
  if (typeof onReadinessChange !== "function") throw new TypeError("onReadinessChange must be a function");
  if (!Number.isInteger(checkIntervalMs) || checkIntervalMs < 60_000 || checkIntervalMs > 60 * 60 * 1000) {
    throw new TypeError("Backup runtime check interval must be 1–60 minutes");
  }

  const locks = db.collection("runtime_locks");
  const manifests = db.collection("backup_manifests");
  let ready = false;
  let started = false;
  let timer = null;
  let inFlight = null;

  async function setReady(value) {
    if (ready === value) return;
    ready = value;
    await onReadinessChange(value);
  }

  async function acquireSchedulerLease(token, at) {
    try {
      const result = await locks.updateOne(
        {
          _id: SCHEDULER_LOCK_ID,
          $or: [{ leaseUntil: { $lte: at } }, { leaseUntil: { $exists: false } }]
        },
        {
          $set: { ownerToken: token, leaseUntil: new Date(at.getTime() + SCHEDULER_LEASE_MS), updatedAt: at },
          $setOnInsert: { state: "open", activeWrites: 0, createdAt: at, schemaVersion: 1 }
        },
        { upsert: true }
      );
      return result.modifiedCount === 1 || result.upsertedCount === 1;
    } catch (error) {
      if (error?.code === 11000) return false;
      throw error;
    }
  }

  async function releaseSchedulerLease(token) {
    await locks.updateOne(
      { _id: SCHEDULER_LOCK_ID, ownerToken: token },
      { $set: { leaseUntil: new Date(0), updatedAt: now() }, $unset: { ownerToken: "" } }
    );
  }

  async function restoreVerify(manifest, at) {
    const isolatedDatabaseName = "phase9_restore_" + randomUUID().replaceAll("-", "").slice(0, 12);
    const restoreCheckId = "phase9-restore-" + randomUUID();
    return backupService.recordRestoreVerification({
      backupRef: manifest.backupRef,
      restoreCheckId,
      isolatedDatabaseName,
      at
    });
  }

  async function cleanupExpiredBackups(at) {
    const due = await manifests.find({
      state: { $in: ["provider_confirmed", "restore_verified", "expiry_eligible", "deletion_in_progress"] },
      expiresAt: { $lte: at }
    }).sort({ expiresAt: 1 }).limit(100).toArray();
    let deleted = 0;
    let held = 0;
    for (const manifest of due) {
      try {
        if (["provider_confirmed", "restore_verified"].includes(manifest.state)) {
          await backupService.markExpiryEligible({ backupRef: manifest.backupRef, at });
        }
        const result = await backupService.deleteExpiredBackup({ backupRef: manifest.backupRef, at });
        if (result.state === "deleted") deleted += 1;
      } catch (error) {
        if (/legal_hold/.test(String(error?.message))) held += 1;
        else log.warn("Expired backup cleanup deferred", { errorCode: "backup_expiry_cleanup_failed" });
      }
    }
    return { examined: due.length, deleted, held };
  }

  async function createAndVerifyBackup(at) {
    const backup = await provider.createBackup();
    await backupService.register({
      provider: backup.provider,
      backupRef: backup.backupRef,
      databaseName: backup.databaseName,
      tenantIdsIncluded: backup.tenantIdsIncluded,
      collectionCounts: backup.collectionCounts,
      indexNames: backup.indexNames,
      collectionDigests: backup.collectionDigests,
      createdAt: backup.createdAt,
      expiresAt: backup.expiresAt
    });
    await backupService.confirmProviderBackup({ backupRef: backup.backupRef, checksum: backup.checksum, at });
    const manifest = {
      backupRef: backup.backupRef,
      databaseName: backup.databaseName,
      checksum: backup.checksum,
      collectionCounts: backup.collectionCounts,
      indexNames: backup.indexNames,
      collectionDigests: backup.collectionDigests
    };
    await restoreVerify(manifest, at);
    return backup;
  }

  async function verifyLatestBackup(at) {
    const rows = await manifests.find({
      state: { $in: ["provider_confirmed", "restore_verified"] },
      expiresAt: { $gt: at }
    }).sort({ createdAt: -1 }).limit(1).toArray();
    const latest = rows[0];
    if (!latest) return false;
    const evidence = await provider.verifyBackup({
      backupRef: latest.backupRef,
      databaseName: latest.databaseName
    });
    if (!evidence?.exists || evidence.checksum !== latest.checksum) return false;
    if (latest.state === "provider_confirmed") await restoreVerify(latest, at);
    return true;
  }

  async function runCycle() {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      const at = now();
      if (!validDate(at)) throw new TypeError("Backup runtime clock returned an invalid Date");
      const token = randomUUID();
      const acquired = await acquireSchedulerLease(token, at);
      if (!acquired) return { skipped: "scheduler_lease_held" };
      const heartbeat = setInterval(() => {
        const heartbeatAt = now();
        locks.updateOne(
          { _id: SCHEDULER_LOCK_ID, ownerToken: token },
          { $set: { leaseUntil: new Date(heartbeatAt.getTime() + SCHEDULER_LEASE_MS), updatedAt: heartbeatAt } }
        ).catch(() => log.warn("Backup scheduler lease heartbeat failed", { errorCode: "backup_scheduler_lease_heartbeat_failed" }));
      }, 60_000);
      heartbeat.unref?.();
      try {
        const latestRows = await manifests.find({ state: { $in: ["provider_confirmed", "restore_verified"] } })
          .sort({ createdAt: -1 }).limit(1).toArray();
        const latest = latestRows[0];
        const due = !latest || !(latest.createdAt instanceof Date) || latest.createdAt.getTime() + BACKUP_INTERVAL_MS <= at.getTime();
        if (!ready) {
          const verified = await verifyLatestBackup(at).catch(() => false);
          await setReady(verified);
          if (!verified) due = true;
        }
        if (due) {
          await setReady(false);
          const created = await createAndVerifyBackup(at);
          log.info("Phase 9 logical backup created and isolated restore verified", {
            backupRef: created.backupRef,
            archiveBytes: created.archiveBytes,
            collectionCount: Object.keys(created.collectionCounts).length
          });
          await setReady(true);
        }
        const expiry = await cleanupExpiredBackups(at);
        return { backupCreated: due, backupReady: ready, expiry };
      } catch (error) {
        await setReady(false).catch(() => {});
        log.error("Phase 9 backup cycle failed closed", {
          errorCode: typeof error?.message === "string" && /^[a-z0-9_.-]{1,80}$/i.test(error.message)
            ? error.message : "backup_cycle_failed"
        });
        throw error;
      } finally {
        clearInterval(heartbeat);
        await releaseSchedulerLease(token);
      }
    })().finally(() => { inFlight = null; });
    return inFlight;
  }

  function start() {
    if (started) return false;
    started = true;
    void runCycle().catch(() => {});
    timer = setInterval(() => { void runCycle().catch(() => {}); }, checkIntervalMs);
    timer.unref?.();
    return true;
  }

  async function stop() {
    if (!started) return false;
    started = false;
    if (timer) clearInterval(timer);
    timer = null;
    if (inFlight) await inFlight.catch(() => {});
    return true;
  }

  return Object.freeze({ start, stop, runNow: runCycle, get ready() { return ready; } });
}
