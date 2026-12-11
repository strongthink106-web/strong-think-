import { randomUUID } from "node:crypto";

const LOCK_ID = "platform-write-gate";
const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export function createDatabaseWriteGate({
  db,
  now = () => new Date(),
  pollIntervalMs = 50,
  quiesceTimeoutMs = 120_000,
  pauseLeaseMs = 120_000,
  pauseHeartbeatMs = 20_000
}) {
  if (!db || typeof db.collection !== "function") throw new TypeError("Write gate requires MongoDB");
  if (typeof now !== "function") throw new TypeError("Write gate clock must be a function");
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 10 || pollIntervalMs > 1_000) throw new TypeError("Invalid write gate poll interval");
  if (!Number.isInteger(quiesceTimeoutMs) || quiesceTimeoutMs < 1_000 || quiesceTimeoutMs > 300_000) throw new TypeError("Invalid write gate timeout");
  if (!Number.isInteger(pauseLeaseMs) || pauseLeaseMs < 30_000 || pauseLeaseMs > 600_000) throw new TypeError("Invalid write gate pause lease");
  if (!Number.isInteger(pauseHeartbeatMs) || pauseHeartbeatMs < 1_000 || pauseHeartbeatMs >= pauseLeaseMs / 2) throw new TypeError("Invalid write gate pause heartbeat");
  const locks = db.collection("runtime_locks");
  let initialized = false;

  async function recoverExpiredPause(at = now()) {
    const legacyCutoff = new Date(at.getTime() - pauseLeaseMs);
    await locks.updateOne(
      { _id: LOCK_ID, state: "paused", $or: [
        { pauseLeaseUntil: { $lte: at } },
        { pauseLeaseUntil: { $exists: false }, pausedAt: { $lte: legacyCutoff } }
      ] },
      { $set: { state: "open", updatedAt: at }, $unset: { pauseToken: "", pausedAt: "", pauseLeaseUntil: "" } }
    );
  }

  async function initialize() {
    const at = now();
    if (!(at instanceof Date) || !Number.isFinite(at.getTime())) throw new TypeError("Write gate clock returned an invalid Date");
    await locks.updateOne(
      { _id: LOCK_ID },
      { $setOnInsert: { state: "open", activeWrites: 0, createdAt: at, updatedAt: at, schemaVersion: 1 } },
      { upsert: true }
    );
    await recoverExpiredPause(at);
    const record = await locks.findOne({ _id: LOCK_ID });
    if (!record || !["open", "paused"].includes(record.state) ||
        !Number.isSafeInteger(record.activeWrites) || record.activeWrites < 0) {
      throw new Error("database_write_gate_state_invalid");
    }
    initialized = true;
    return Object.freeze({ state: record.state, activeWrites: record.activeWrites });
  }

  async function enterWrite() {
    if (!initialized) await initialize();
    await recoverExpiredPause(now());
    const result = await locks.updateOne(
      { _id: LOCK_ID, state: "open", activeWrites: { $gte: 0 } },
      { $inc: { activeWrites: 1 }, $set: { updatedAt: now() } }
    );
    if (result.modifiedCount !== 1) return null;
    let released = false;
    return async () => {
      if (released) return false;
      const changed = await locks.updateOne(
        { _id: LOCK_ID, activeWrites: { $gt: 0 } },
        { $inc: { activeWrites: -1 }, $set: { updatedAt: now() } }
      );
      if (changed.modifiedCount !== 1) throw new Error("database_write_gate_release_conflict");
      released = true;
      return true;
    };
  }

  async function quiesceWrites() {
    if (!initialized) await initialize();
    await recoverExpiredPause(now());
    const token = randomUUID();
    const at = now();
    const paused = await locks.updateOne(
      { _id: LOCK_ID, state: "open" },
      { $set: { state: "paused", pauseToken: token, pausedAt: at, pauseLeaseUntil: new Date(at.getTime() + pauseLeaseMs), updatedAt: at } }
    );
    if (paused.modifiedCount !== 1) throw new Error("backup_write_gate_already_paused");
    let heartbeatBusy = false;
    let ownershipLost = false;
    const heartbeat = setInterval(async () => {
      if (heartbeatBusy || ownershipLost) return;
      heartbeatBusy = true;
      try {
        const heartbeatAt = now();
        const renewed = await locks.updateOne(
          { _id: LOCK_ID, state: "paused", pauseToken: token },
          { $set: { pauseLeaseUntil: new Date(heartbeatAt.getTime() + pauseLeaseMs), updatedAt: heartbeatAt } }
        );
        if (renewed.matchedCount !== 1) ownershipLost = true;
      } catch { ownershipLost = true; }
      finally { heartbeatBusy = false; }
    }, pauseHeartbeatMs);
    heartbeat.unref?.();
    const clearHeartbeat = () => clearInterval(heartbeat);
    const reopenIfOwned = async () => locks.updateOne(
      { _id: LOCK_ID, state: "paused", pauseToken: token },
      { $set: { state: "open", updatedAt: now() }, $unset: { pauseToken: "", pausedAt: "", pauseLeaseUntil: "" } }
    );
    const deadline = Date.now() + quiesceTimeoutMs;
    try {
      while (Date.now() < deadline) {
        if (ownershipLost) throw new Error("backup_write_gate_ownership_lost");
        const record = await locks.findOne({ _id: LOCK_ID });
        if (!record || record.pauseToken !== token || record.state !== "paused") throw new Error("backup_write_gate_ownership_lost");
        if (record.activeWrites === 0) {
          let released = false;
          const release = async () => {
            if (released) return false;
            clearHeartbeat();
            const changed = await locks.updateOne(
              { _id: LOCK_ID, state: "paused", pauseToken: token, activeWrites: 0 },
              { $set: { state: "open", updatedAt: now() }, $unset: { pauseToken: "", pausedAt: "", pauseLeaseUntil: "" } }
            );
            if (changed.modifiedCount !== 1) throw new Error("backup_write_gate_release_conflict");
            released = true;
            return true;
          };
          release.assertOwned = async () => {
            const checkedAt = now();
            const current = await locks.findOne({
              _id: LOCK_ID,
              state: "paused",
              pauseToken: token,
              pauseLeaseUntil: { $gt: checkedAt }
            });
            if (ownershipLost || !current) throw new Error("backup_write_gate_ownership_lost");
            return true;
          };
          return release;
        }
        await delay(pollIntervalMs);
      }
      throw new Error("backup_write_quiescence_timeout");
    } catch (error) {
      clearHeartbeat();
      await reopenIfOwned();
      throw error;
    }
  }

  async function status() {
    if (!initialized) await initialize();
    await recoverExpiredPause(now());
    const record = await locks.findOne({ _id: LOCK_ID });
    return Object.freeze({
      state: record?.state ?? "unavailable",
      activeWrites: record?.activeWrites ?? -1,
      ready: record?.state === "open" && record?.activeWrites === 0
    });
  }

  return Object.freeze({ initialize, enterWrite, quiesceWrites, status });
}
