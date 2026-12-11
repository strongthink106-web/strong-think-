import { createHash, randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { createJobQueue } from "../jobs/queue.js";
import { createJobWorker } from "../jobs/worker.js";
import { createRetentionService } from "./service.js";
import { createR2ObjectStorage } from "../storage/r2-object-storage.js";
import { createR2DeletionTombstoneStore, createR2MediaDeletionAdapter } from "./r2-deletion-adapters.js";

const SWEEP_INTERVAL_MS = 12 * 60 * 60 * 1000;

function batchKey(record, backupRef = "verified-backup", backupVerifiedAt = "verified") {
  const value = [
    String(record.tenantId),
    record.lifecycleKey,
    String(record.batchSequence ?? 0),
    String(record.legalHoldUpdatedAt?.getTime?.() ?? 0),
    String(backupRef),
    String(backupVerifiedAt)
  ].join("|");
  return "retention-purge:" + createHash("sha256").update(value).digest("hex");
}

export function createRetentionJobHandlers({ db, queue, retention, now = () => new Date(), batchLimit = 100, backupReady = () => true }) {
  if (!db || typeof db.collection !== "function" || !queue || typeof queue.enqueue !== "function" || !retention) {
    throw new TypeError("Retention handlers require database, queue and retention service");
  }
  if (!Number.isInteger(batchLimit) || batchLimit < 1 || batchLimit > 500) throw new TypeError("batchLimit must be 1–500");
  if (typeof backupReady !== "function") throw new TypeError("backupReady must be a function");

  async function scheduleDueRetentionCases(at = now()) {
    const backupState = backupReady();
    if (!(backupState === true || backupState?.ready === true)) return { due: 0, enqueued: 0, blocked: true };
    const backupRef = typeof backupState === "object" && typeof backupState.lastBackupRef === "string" ? backupState.lastBackupRef : "verified-backup";
    const backupVerifiedAt = typeof backupState === "object" && backupState.lastVerifiedAt instanceof Date ? backupState.lastVerifiedAt.getTime() : "verified";
    const due = await db.collection("retention_cases").find({
      state: { $in: ["retaining", "deleting", "finalizing"] },
      legalHold: false,
      retentionEndsAt: { $lte: at }
    }, {
      projection: { tenantId: 1, lifecycleKey: 1, batchSequence: 1, legalHoldUpdatedAt: 1 },
      sort: { retentionEndsAt: 1 },
      limit: batchLimit
    }).toArray();
    let enqueued = 0;
    for (const record of due) {
      const result = await queue.enqueue({
        jobType: "tenant.retention.purge",
        tenantId: record.tenantId,
        payload: { lifecycleKey: record.lifecycleKey },
        idempotencyKey: batchKey(record, backupRef, backupVerifiedAt),
        runAt: at
      });
      if (!result.duplicate) enqueued += 1;
    }
    return { due: due.length, enqueued };
  }

  async function purgeTenant(payload, context) {
    if (!context?.tenantId || typeof payload?.lifecycleKey !== "string") throw new Error("retention_job_payload_invalid");
    const backupState = backupReady();
    if (!(backupState === true || backupState?.ready === true)) return { state: "blocked", reason: "backup_readiness_required" };
    const result = await retention.purgeBatch({
      tenantId: context.tenantId,
      lifecycleKey: payload.lifecycleKey,
      at: now()
    });
    if (!result.completed) {
      const record = await db.collection("retention_cases").findOne({
        tenantId: new ObjectId(context.tenantId),
        lifecycleKey: payload.lifecycleKey,
        state: { $in: ["retaining", "deleting", "finalizing"] },
        legalHold: false
      }, { projection: { tenantId: 1, lifecycleKey: 1, batchSequence: 1, legalHoldUpdatedAt: 1, retentionEndsAt: 1 } });
      if (record && record.retentionEndsAt <= now()) {
        await queue.enqueue({
          jobType: "tenant.retention.purge",
          tenantId: record.tenantId,
          payload: { lifecycleKey: record.lifecycleKey },
          idempotencyKey: batchKey(record, typeof backupState === "object" ? backupState.lastBackupRef : "verified-backup", typeof backupState === "object" && backupState.lastVerifiedAt instanceof Date ? backupState.lastVerifiedAt.getTime() : "verified"),
          runAt: now()
        });
      }
    }
    return result;
  }

  async function sweepRetention() {
    const at = now();
    const backupState = backupReady();
    const backupVerified = backupState === true || backupState?.ready === true;
    const reconciliation = backupVerified && typeof retention.reconcileRestoredTenants === "function"
      ? await retention.reconcileRestoredTenants({ at })
      : { examined: 0, reconciled: 0, alreadyConsistent: 0, pending: [], blocked: !backupVerified };
    const unsafePending = (reconciliation.pending ?? []).filter((item) => item.reason !== "legal_hold");
    if (unsafePending.length) throw new Error("restore_reconciliation_incomplete");
    const scheduled = await scheduleDueRetentionCases(at);
    const tombstoneCleanup = backupVerified && typeof retention.cleanupExpiredTombstones === "function"
      ? await retention.cleanupExpiredTombstones({ at })
      : { examined: 0, removed: 0, skipped: true, blocked: !backupVerified };
    const nextRun = new Date(at.getTime() + SWEEP_INTERVAL_MS);
    await queue.enqueue({
      jobType: "tenant.retention.sweep",
      idempotencyKey: "retention-sweep:" + nextRun.toISOString().slice(0, 10),
      runAt: nextRun
    });
    return { ...scheduled, reconciliation, tombstoneCleanup };
  }

  const registry = {
    "tenant.retention.purge": purgeTenant,
    "tenant.retention.sweep": sweepRetention
  };
  // Expose the scheduler for explicit orchestration and tests without registering it as a job handler.
  Object.defineProperty(registry, "scheduleDueRetentionCases", {
    value: scheduleDueRetentionCases,
    enumerable: false,
    writable: false,
    configurable: false
  });
  return Object.freeze(registry);
}

export function createRetentionRuntime({ db, r2Config, log, workerId, now = () => new Date(), pollIntervalMs = 1_000, writeGate, backupReady = () => true }) {
  if (!r2Config) throw new Error("r2_storage_configuration_required");
  if (!log) throw new TypeError("Retention runtime requires a logger");
  const storage = createR2ObjectStorage(r2Config);
  const tombstoneStore = createR2DeletionTombstoneStore({ storage });
  const deleteMediaObjects = createR2MediaDeletionAdapter({ storage });
  const retention = createRetentionService({ db, now, tombstoneStore, deleteMediaObjects });
  const queue = createJobQueue({ db, now });
  const handlers = createRetentionJobHandlers({ db, queue, retention, now, backupReady });
  const worker = createJobWorker({ queue, handlers, workerId, log, pollIntervalMs, writeGate, jobTypes: Object.keys(handlers) });
  let started = false;
  let workerStarted = false;

  async function start({ enablePurge: shouldEnablePurge = false } = {}) {
    if (started) return { started: false, purgeEnabled: workerStarted };
    if (typeof shouldEnablePurge !== "boolean") throw new TypeError("enablePurge must be boolean");
    const backupState = backupReady();
    const backupVerified = backupState === true || backupState?.ready === true;
    const restoreReconciliation = backupVerified
      ? await retention.reconcileRestoredTenants({ at: now() })
      : { examined: 0, reconciled: 0, alreadyConsistent: 0, pending: [], blocked: true };
    const unsafePending = restoreReconciliation.pending.filter((item) => item.reason !== "legal_hold");
    if (unsafePending.length) throw new Error("restore_reconciliation_incomplete");
    const tombstoneCleanup = backupVerified
      ? await retention.cleanupExpiredTombstones({ at: now() })
      : { examined: 0, removed: 0, skipped: true, blocked: true };
    started = true;
    if (shouldEnablePurge) await enablePurge();
    return { started: true, purgeEnabled: workerStarted, restoreReconciliation, tombstoneCleanup };
  }

  async function enablePurge() {
    if (!started || workerStarted) return false;
    await queue.enqueue({
      jobType: "tenant.retention.sweep",
      idempotencyKey: "retention-sweep-start:" + randomUUID(),
      runAt: now()
    });
    worker.start();
    workerStarted = true;
    return true;
  }

  async function disablePurge() {
    if (!workerStarted) return false;
    await worker.stop();
    workerStarted = false;
    return true;
  }

  async function stop() {
    if (!started) return false;
    if (workerStarted) await worker.stop();
    workerStarted = false;
    started = false;
    return true;
  }

  return Object.freeze({ start, stop, enablePurge, disablePurge, retention, queue, storage });
}
