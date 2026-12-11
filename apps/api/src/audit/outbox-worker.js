import { randomBytes } from "node:crypto";
import { createAuditService } from "./service.js";

const MAX_BACKOFF_MS = 60 * 60 * 1000;

function safeCode(error) {
  const code = typeof error?.code === "string" ? error.code : "outbox_handler_failed";
  return /^[a-z0-9_.-]{1,80}$/i.test(code) ? code : "outbox_handler_failed";
}

export class OutboxLeaseError extends Error {
  constructor() {
    super("outbox_lease_lost");
    this.name = "OutboxLeaseError";
    this.code = "outbox_lease_lost";
  }
}

export function createOutboxWorker({ db, handlers, workerId, log, now = () => new Date(), leaseMs = 30_000, pollIntervalMs = 1_000, heartbeatIntervalMs, writeGate }) {
  if (!db || typeof db.collection !== "function") throw new TypeError("Outbox worker requires MongoDB");
  if (!handlers || typeof handlers !== "object" || Array.isArray(handlers)) throw new TypeError("Outbox worker requires handlers");
  if (typeof workerId !== "string" || !/^[a-zA-Z0-9._:-]{1,100}$/.test(workerId)) throw new TypeError("Invalid workerId");
  if (!log || typeof log.info !== "function" || typeof log.warn !== "function") throw new TypeError("Outbox worker requires a logger");
  if (!Number.isInteger(leaseMs) || leaseMs < 5_000 || leaseMs > 300_000) throw new TypeError("leaseMs must be 5s–5m");
  if (writeGate !== undefined && (!writeGate || typeof writeGate.enterWrite !== "function")) throw new TypeError("writeGate must implement enterWrite");
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 100 || pollIntervalMs > 60_000) throw new TypeError("pollIntervalMs must be 100ms–60s");
  heartbeatIntervalMs ??= Math.max(500, Math.floor(leaseMs / 3));
  if (!Number.isInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 500 || heartbeatIntervalMs >= leaseMs) throw new TypeError("heartbeatIntervalMs must be below the lease duration");
  const registry = new Map(Object.entries(handlers));
  for (const [type, handler] of registry) {
    if (!/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/.test(type) || typeof handler !== "function") throw new TypeError("Invalid outbox handler");
  }
  const events = db.collection("outbox_events");
  const audit = createAuditService({ db, now });

  async function claimNext() {
    const at = now();
    let exhaustedCount = 0;
    for (let processed = 0; processed < 25; processed += 1) {
      const candidate = await events.findOne(
        { state: "processing", leaseUntil: { $lte: at }, $expr: { $gte: ["$attempts", "$maxAttempts"] } },
        { projection: { _id: 1 }, sort: { leaseUntil: 1, createdAt: 1 } }
      );
      if (!candidate) break;
      const session = db.client?.startSession?.();
      if (!session) throw new Error("outbox_transaction_unavailable");
      let transitioned = false;
      try {
        await session.withTransaction(async () => {
          transitioned = false;
          const event = await events.findOneAndUpdate(
            { _id: candidate._id, state: "processing", leaseUntil: { $lte: at }, $expr: { $gte: ["$attempts", "$maxAttempts"] } },
            {
              $set: { state: "dead", failedAt: at, lastErrorCode: "outbox_lease_exhausted", updatedAt: at },
              $unset: { leaseOwner: "", leaseToken: "", leaseUntil: "" }
            },
            { returnDocument: "after", session }
          );
          if (!event) return;
          await audit.append({
            actorType: "system",
            tenantId: event.tenantId,
            action: "outbox_event.dead",
            metadata: { eventType: event.eventType, attempt: event.attempts, errorCode: "outbox_lease_exhausted" },
            session
          });
          transitioned = true;
        });
        if (transitioned) exhaustedCount += 1;
      } finally {
        await session.endSession();
      }
    }
    if (exhaustedCount > 0) {
      log.warn("Outbox events moved to dead-letter state after lease exhaustion", {
        count: exhaustedCount,
        reason: "outbox_lease_exhausted"
      });
    }
    const leaseToken = randomBytes(24).toString("base64url");
    return events.findOneAndUpdate(
      {
        availableAt: { $lte: at },
        $expr: { $lt: ["$attempts", "$maxAttempts"] },
        $or: [
          { state: "pending" },
          { state: "processing", leaseUntil: { $lte: at } }
        ]
      },
      {
        $set: { state: "processing", leaseOwner: workerId, leaseToken, leaseUntil: new Date(at.getTime() + leaseMs), updatedAt: at },
        $inc: { attempts: 1 }
      },
      { sort: { availableAt: 1, createdAt: 1 }, returnDocument: "after" }
    );
  }

  async function heartbeat(event) {
    const at = now();
    const result = await events.updateOne(
      { _id: event._id, state: "processing", leaseToken: event.leaseToken, leaseUntil: { $gt: at } },
      { $set: { leaseUntil: new Date(at.getTime() + leaseMs), updatedAt: at } }
    );
    if (result.matchedCount !== 1) throw new OutboxLeaseError();
  }

  async function acknowledge(event) {
    const at = now();
    const result = await events.updateOne(
      { _id: event._id, state: "processing", leaseToken: event.leaseToken, leaseUntil: { $gt: at } },
      { $set: { state: "delivered", deliveredAt: at, updatedAt: at }, $unset: { leaseOwner: "", leaseToken: "", leaseUntil: "" } }
    );
    if (result.modifiedCount !== 1) throw new OutboxLeaseError();
  }

  async function reject(event, error, retryable = true) {
    const at = now();
    const terminal = retryable !== true || event.attempts >= event.maxAttempts;
    const errorCode = safeCode(error);
    const delay = Math.min(1_000 * (2 ** Math.max(0, event.attempts - 1)), MAX_BACKOFF_MS);
    const nextAvailableAt = terminal ? null : new Date(at.getTime() + delay);
    const session = db.client?.startSession?.();
    if (!session) throw new Error("outbox_transaction_unavailable");
    try {
      await session.withTransaction(async () => {
        const result = await events.updateOne(
          { _id: event._id, state: "processing", leaseToken: event.leaseToken, leaseUntil: { $gt: at } },
          terminal
            ? { $set: { state: "dead", failedAt: at, lastErrorCode: errorCode, updatedAt: at }, $unset: { leaseOwner: "", leaseToken: "", leaseUntil: "" } }
            : { $set: { state: "pending", availableAt: nextAvailableAt, lastErrorCode: errorCode, updatedAt: at }, $unset: { leaseOwner: "", leaseToken: "", leaseUntil: "" } },
          { session }
        );
        if (result.modifiedCount !== 1) throw new OutboxLeaseError();
        await audit.append({
          actorType: "system",
          tenantId: event.tenantId,
          action: terminal ? "outbox_event.dead" : "outbox_event.retry_scheduled",
          metadata: { eventType: event.eventType, attempt: event.attempts, errorCode },
          session
        });
      });
    } finally {
      await session.endSession();
    }
    return terminal ? "dead" : "pending";
  }

  async function runOne() {
    const releaseWrite = writeGate ? await writeGate.enterWrite() : null;
    if (writeGate && typeof releaseWrite !== "function") return false;
    try {
      return await runOneWithWriteLease();
    } finally {
      await releaseWrite?.();
    }
  }

  async function runOneWithWriteLease() {
    const event = await claimNext();
    if (!event) return false;
    const handler = registry.get(event.eventType);
    if (!handler) {
      await reject(event, { code: "outbox_handler_not_registered" }, false);
      log.warn("Outbox event moved to dead-letter state", { eventType: event.eventType, reason: "handler_not_registered" });
      return true;
    }
    const controller = new AbortController();
    const heartbeatTimer = setInterval(() => {
      heartbeat(event).catch(() => controller.abort());
    }, heartbeatIntervalMs);
    heartbeatTimer.unref?.();
    try {
      await handler(event.payload, Object.freeze({
        eventId: event.eventId,
        tenantId: event.tenantId ? String(event.tenantId) : null,
        actorId: event.actorId ? String(event.actorId) : null,
        attempt: event.attempts,
        signal: controller.signal
      }));
      await acknowledge(event);
      log.info("Outbox event delivered", { eventType: event.eventType, attempt: event.attempts });
    } catch (error) {
      const state = await reject(event, error, error?.retryable !== false);
      log.warn("Outbox event delivery failed", {
        eventType: event.eventType,
        attempt: event.attempts,
        state,
        errorCode: safeCode(error)
      });
    } finally {
      clearInterval(heartbeatTimer);
    }
    return true;
  }

  let timer = null;
  let running = false;
  let stopping = false;
  let inFlight = Promise.resolve();

  function schedule() {
    if (!running || stopping) return;
    timer = setTimeout(() => {
      inFlight = runOne()
        .catch((error) => {
          log.warn("Outbox worker cycle failed", { errorCode: safeCode(error) });
          return false;
        })
        .finally(() => schedule());
    }, pollIntervalMs);
    timer.unref?.();
  }

  function start() {
    if (running) return false;
    if (registry.size === 0) return false;
    stopping = false;
    running = true;
    schedule();
    log.info("Outbox worker started", { workerId, handlerCount: registry.size });
    return true;
  }

  async function stop() {
    stopping = true;
    running = false;
    if (timer) clearTimeout(timer);
    timer = null;
    await inFlight;
    log.info("Outbox worker stopped", { workerId });
  }

  return Object.freeze({ claimNext, heartbeat, acknowledge, reject, runOne, start, stop });
}
