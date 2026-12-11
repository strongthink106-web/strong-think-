import { randomUUID } from "node:crypto";

const LOCK_ID = "platform-write-gate";
const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export function createDatabaseWriteGate({
  db,
  now = () => new Date(),
  pollIntervalMs = 50,
  quiesceTimeoutMs = 120_000,
  pauseLeaseMs = 120_000,
  pauseHeartbeatMs = 20_000,
  writeLeaseMs = 120_000,
  writeHeartbeatMs = 20_000
}) {
  if (!db || typeof db.collection !== "function") throw new TypeError("Write gate requires MongoDB");
  if (typeof now !== "function") throw new TypeError("Write gate clock must be a function");
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 10 || pollIntervalMs > 1_000) throw new TypeError("Invalid write gate poll interval");
  if (!Number.isInteger(quiesceTimeoutMs) || quiesceTimeoutMs < 1_000 || quiesceTimeoutMs > 300_000) throw new TypeError("Invalid write gate timeout");
  if (!Number.isInteger(pauseLeaseMs) || pauseLeaseMs < 30_000 || pauseLeaseMs > 600_000) throw new TypeError("Invalid write gate pause lease");
  if (!Number.isInteger(pauseHeartbeatMs) || pauseHeartbeatMs < 1_000 || pauseHeartbeatMs >= pauseLeaseMs / 2) throw new TypeError("Invalid write gate pause heartbeat");
  if (!Number.isInteger(writeLeaseMs) || writeLeaseMs < 30_000 || writeLeaseMs > 600_000) throw new TypeError("Invalid write lease");
  if (!Number.isInteger(writeHeartbeatMs) || writeHeartbeatMs < 1_000 || writeHeartbeatMs >= writeLeaseMs / 2) throw new TypeError("Invalid write heartbeat");
  const locks = db.collection("runtime_locks");
  let initialized = false;

  function currentTime() {
    const at = now();
    if (!(at instanceof Date) || !Number.isFinite(at.getTime())) throw new TypeError("Write gate clock returned an invalid Date");
    return at;
  }

  async function recoverExpiredPause(at = currentTime()) {
    const legacyCutoff = new Date(at.getTime() - pauseLeaseMs);
    await locks.updateOne(
      { _id: LOCK_ID, state: "paused", $or: [
        { pauseLeaseUntil: { $lte: at } },
        { pauseLeaseUntil: { $exists: false }, pausedAt: { $lte: legacyCutoff } }
      ] },
      { $set: { state: "open", updatedAt: at }, $unset: { pauseToken: "", pausedAt: "", pauseLeaseUntil: "" } }
    );
  }

  async function recoverExpiredWriteLeases(at = currentTime()) {
    const record = await locks.findOne({ _id: LOCK_ID });
    const leases = record?.writeLeases;
    if (!leases || typeof leases !== "object" || Array.isArray(leases)) {
      if ((record?.activeWrites ?? 0) !== 0) throw new Error("database_write_gate_legacy_leases_unrecoverable");
      return 0;
    }
    let recovered = 0;
    for (const [token, lease] of Object.entries(leases)) {
      if (!lease || !(lease.expiresAt instanceof Date) || !Number.isFinite(lease.expiresAt.getTime())) {
        throw new Error("database_write_gate_lease_state_invalid");
      }
      if (lease.expiresAt > at) continue;
      const result = await locks.updateOne(
        { _id: LOCK_ID, ["writeLeases." + token + ".expiresAt"]: { $lte: at }, activeWrites: { $gt: 0 } },
        { $unset: { ["writeLeases." + token]: "" }, $inc: { activeWrites: -1 }, $set: { updatedAt: at } }
      );
      if (result.modifiedCount === 1) recovered += 1;
    }
    return recovered;
  }

  async function initialize() {
    const at = currentTime();
    await locks.updateOne(
      { _id: LOCK_ID },
      { $setOnInsert: { state: "open", activeWrites: 0, writeLeases: {}, createdAt: at, updatedAt: at, schemaVersion: 1 } },
      { upsert: true }
    );
    await recoverExpiredPause(at);
    await recoverExpiredWriteLeases(at);
    await locks.updateOne(
      { _id: LOCK_ID, activeWrites: 0, writeLeases: { $exists: false } },
      { $set: { writeLeases: {}, updatedAt: at } }
    );
    const record = await locks.findOne({ _id: LOCK_ID });
    if (!record || !["open", "paused"].includes(record.state) ||
        !Number.isSafeInteger(record.activeWrites) || record.activeWrites < 0 ||
        !record.writeLeases || typeof record.writeLeases !== "object" || Array.isArray(record.writeLeases) ||
        Object.keys(record.writeLeases).length !== record.activeWrites) {
      throw new Error("database_write_gate_state_invalid");
    }
    initialized = true;
    return Object.freeze({ state: record.state, activeWrites: record.activeWrites });
  }

  async function enterWrite() {
    if (!initialized) await initialize();
    const at = currentTime();
    await recoverExpiredWriteLeases(at);
    const token = randomUUID().replaceAll("-", "");
    const leasePath = "writeLeases." + token;
    const result = await locks.updateOne(
      { _id: LOCK_ID, state: "open", [leasePath]: { $exists: false } },
      { $set: { [leasePath]: { startedAt: at, expiresAt: new Date(at.getTime() + writeLeaseMs) }, updatedAt: at }, $inc: { activeWrites: 1 } }
    );
    if (result.modifiedCount !== 1) return null;

    let released = false;
    let ownershipLost = false;
    let heartbeatBusy = false;
    const heartbeat = setInterval(async () => {
      if (heartbeatBusy || released || ownershipLost) return;
      heartbeatBusy = true;
      try {
        const heartbeatAt = currentTime();
        const renewed = await locks.updateOne(
          { _id: LOCK_ID, [leasePath + ".expiresAt"]: { $gt: heartbeatAt } },
          { $set: { [leasePath + ".expiresAt"]: new Date(heartbeatAt.getTime() + writeLeaseMs), updatedAt: heartbeatAt } }
        );
        if (renewed.matchedCount !== 1) ownershipLost = true;
      } catch {
        ownershipLost = true;
      } finally {
        heartbeatBusy = false;
      }
    }, writeHeartbeatMs);
    heartbeat.unref?.();

    const release = async () => {
      if (released) return false;
      clearInterval(heartbeat);
      const changed = await locks.updateOne(
        { _id: LOCK_ID, [leasePath]: { $exists: true }, activeWrites: { $gt: 0 } },
        { $unset: { [leasePath]: "" }, $inc: { activeWrites: -1 }, $set: { updatedAt: currentTime() } }
      );
      released = true;
      if (changed.modifiedCount !== 1) {
        if (ownershipLost) return false;
        throw new Error("database_write_gate_release_conflict");
      }
      return true;
    };
    release.assertOwned = async () => {
      const checkAt = currentTime();
      if (ownershipLost) throw new Error("database_write_gate_write_lease_lost");
      const lease = await locks.findOne({ _id: LOCK_ID, [leasePath + ".expiresAt"]: { $gt: checkAt } }, { projection: { _id: 1 } });
      if (!lease) throw new Error("database_write_gate_write_lease_lost");
      return true;
    };
    return release;
  }

  async function quiesceWrites() {
    if (!initialized) await initialize();
    const at = currentTime();
    await recoverExpiredPause(at);
    await recoverExpiredWriteLeases(at);
    const token = randomUUID();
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
        const heartbeatAt = currentTime();
        const renewed = await locks.updateOne(
          { _id: LOCK_ID, state: "paused", pauseToken: token },
          { $set: { pauseLeaseUntil: new Date(heartbeatAt.getTime() + pauseLeaseMs), updatedAt: heartbeatAt } }
        );
        if (renewed.matchedCount !== 1) ownershipLost = true;
      } catch {
        ownershipLost = true;
      } finally {
        heartbeatBusy = false;
      }
    }, pauseHeartbeatMs);
    heartbeat.unref?.();
    const clearHeartbeat = () => clearInterval(heartbeat);
    const reopenIfOwned = async () => locks.updateOne(
      { _id: LOCK_ID, state: "paused", pauseToken: token },
      { $set: { state: "open", updatedAt: currentTime() }, $unset: { pauseToken: "", pausedAt: "", pauseLeaseUntil: "" } }
    );
    const deadline = Date.now() + quiesceTimeoutMs;
    try {
      while (Date.now() < deadline) {
        if (ownershipLost) throw new Error("backup_write_gate_ownership_lost");
        await recoverExpiredWriteLeases(currentTime());
        const record = await locks.findOne({ _id: LOCK_ID });
        if (!record || record.pauseToken !== token || record.state !== "paused") throw new Error("backup_write_gate_ownership_lost");
        if (record.activeWrites === 0 && Object.keys(record.writeLeases ?? {}).length === 0) {
          let released = false;
          const release = async () => {
            if (released) return false;
            clearHeartbeat();
            const changed = await locks.updateOne(
              { _id: LOCK_ID, state: "paused", pauseToken: token, activeWrites: 0 },
              { $set: { state: "open", updatedAt: currentTime() }, $unset: { pauseToken: "", pausedAt: "", pauseLeaseUntil: "" } }
            );
            if (changed.modifiedCount !== 1) throw new Error("backup_write_gate_release_conflict");
            released = true;
            return true;
          };
          release.assertOwned = async () => {
            const checkAt = currentTime();
            if (ownershipLost) throw new Error("backup_write_gate_ownership_lost");
            const current = await locks.findOne({ _id: LOCK_ID, state: "paused", pauseToken: token, pauseLeaseUntil: { $gt: checkAt } }, { projection: { _id: 1 } });
            if (!current) throw new Error("backup_write_gate_ownership_lost");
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
    const at = currentTime();
    await recoverExpiredPause(at);
    await recoverExpiredWriteLeases(at);
    const record = await locks.findOne({ _id: LOCK_ID });
    const leaseCount = Object.keys(record?.writeLeases ?? {}).length;
    return Object.freeze({
      state: record?.state ?? "unavailable",
      activeWrites: record?.activeWrites ?? -1,
      ready: record?.state === "open" && record?.activeWrites === 0 && leaseCount === 0
    });
  }

  return Object.freeze({ initialize, enterWrite, quiesceWrites, status });
}
