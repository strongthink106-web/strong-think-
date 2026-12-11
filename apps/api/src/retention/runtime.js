import { createHash, randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { createJobQueue } from "../jobs/queue.js";
import { createJobWorker } from "../jobs/worker.js";
import { createRetentionService } from "./service.js";
import { createR2ObjectStorage } from "../storage/r2-object-storage.js";
import { createR2DeletionTombstoneStore, createR2MediaDeletionAdapter } from "./r2-deletion-adapters.js";
import { createBackupService } from "../backup/service.js";
import { createLogicalArchiveProvider } from "../backup/logical-archive-provider.js";
import { createBackupRuntime } from "../backup/runtime.js";

const DAY_MS = 24 * 60 * 60 * 1000;

function batchKey(record) {
  const value = [
    String(record.tenantId),
    record.lifecycleKey,
    String(record.batchSequence ?? 0),
    String(record.legalHoldUpdatedAt?.getTime?.() ?? 0)
  ].join("|");
  return "retention-purge:" + createHash("sha256").update(value).digest("hex");
}

export function createRetentionJobHandlers({ db, queue, retention, now = () => new Date(), batchLimit = 100 }) {
  if (!db || typeof db.collection !== "function" || !queue || typeof queue.enqueue !== "function" || !retention) {
    throw new TypeError("Retention handlers require database, queue and retention service");
  }
  if (!Number.isInteger(batchLimit) || batchLimit < 1 || batchLimit > 500) throw new TypeError("batchLimit must be 1–500");

  async function scheduleDueRetentionCases(at = now()) {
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
        idempotencyKey: batchKey(record),
        runAt: at
      });
      if (!result.duplicate) enqueued += 1;
    }
    return { due: due.length, enqueued };
  }

  async function purgeTenant(payload, context) {
    if (!context?.tenantId || typeof payload?.lifecycleKey !== "string") throw new Error("retention_job_payload_invalid");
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
          idempotencyKey: batchKey(record),
          runAt: now()
        });
      }
    }
    return result;
  }

  async function sweepRetention() {
    const at = now();
    const reconciliation = typeof retention.reconcileRestoredTenants === "function"
      ? await retention.reconcileRestoredTenants({ at })
      : { pending: [] };
    const unsafePending = (reconciliation.pending ?? []).filter((item) => item.reason !== "legal_hold");
    if (unsafePending.length) throw new Error("restore_reconciliation_incomplete");
    const scheduled = await scheduleDueRetentionCases(at);
    const tombstoneCleanup = typeof retention.cleanupExpiredTombstones === "function"
      ? await retention.cleanupExpiredTombstones({ at })
      : { examined: 0, removed: 0, skipped: true };
    const nextRun = new Date(at.getTime() + DAY_MS);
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

export function createRetentionRuntime({ db, r2Config, mongoUri, databaseName, log, workerId, now = () => new Date(), pollIntervalMs = 1_000, writeGate, onBackupReadinessChange }) {
  if (!r2Config) throw new Error("r2_storage_configuration_required");
  if (!log) throw new TypeError("Retention runtime requires a logger");
  const storage = createR2ObjectStorage(r2Config);
  const tombstoneStore = createR2DeletionTombstoneStore({ storage });
  const deleteMediaObjects = createR2MediaDeletionAdapter({ storage });
  const retention = createRetentionService({ db, now, tombstoneStore, deleteMediaObjects });
  const queue = createJobQueue({ db, now });
  const handlers = createRetentionJobHandlers({ db, queue, retention, now });
  const worker = createJobWorker({ queue, handlers, workerId, log, pollIntervalMs, writeGate });
  let backupRuntime = null;
  if (mongoUri && databaseName && writeGate && typeof writeGate.quiesceWrites === "function") {
    const provider = createLogicalArchiveProvider({
      mongoUri, databaseName, db, storage,
      quiesceWrites: () => writeGate.quiesceWrites(),
      now
    });
    const backupService = createBackupService({
      db,
      now,
      verifyBackup: ({ backupRef, databaseName: requestedDatabaseName }) => provider.verifyBackup({ backupRef, databaseName: requestedDatabaseName }),
      verifyRestore: (args) => provider.verifyRestore(args),
      deleteProviderBackup: (args) => provider.deleteProviderBackup(args),
      listLegalHolds: () => tombstoneStore.listLegalHolds()
    });
    backupRuntime = createBackupRuntime({
      db, provider, backupService, log, now,
      onReadinessChange: onBackupReadinessChange
    });
  }
  let started = false;
  let workerStarted = false;

  async function start({ enablePurge = false } = {}) {
    if (started) return { started: false, purgeEnabled: workerStarted };
    if (typeof enablePurge !== "boolean") throw new TypeError("enablePurge must be boolean");
    const restoreReconciliation = await retention.reconcileRestoredTenants({ at: now() });
    const unsafePending = restoreReconciliation.pending.filter((item) => item.reason !== "legal_hold");
    if (unsafePending.length) throw new Error("restore_reconciliation_incomplete");
    const tombstoneCleanup = await retention.cleanupExpiredTombstones({ at: now() });
    started = true;
    if (enablePurge) await enablePurge();
    backupRuntime?.start();
    return { started: true, purgeEnabled: workerStarted, backupSchedulerStarted: Boolean(backupRuntime), restoreReconciliation, tombstoneCleanup };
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
    await backupRuntime?.stop();
    if (workerStarted) await worker.stop();
    workerStarted = false;
    started = false;
    return true;
  }

  return Object.freeze({ start, stop, enablePurge, disablePurge, retention, queue, storage, backupRuntime });
}
