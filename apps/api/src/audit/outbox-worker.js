import { randomBytes } from "node:crypto";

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

export function createOutboxWorker({ db, handlers, workerId, log, now = () => new Date(), leaseMs = 30_000 }) {
  if (!db || typeof db.collection !== "function") throw new TypeError("Outbox worker requires MongoDB");
  if (!handlers || typeof handlers !== "object" || Array.isArray(handlers)) throw new TypeError("Outbox worker requires handlers");
  if (typeof workerId !== "string" || !/^[a-zA-Z0-9._:-]{1,100}$/.test(workerId)) throw new TypeError("Invalid workerId");
  if (!log || typeof log.info !== "function" || typeof log.warn !== "function") throw new TypeError("Outbox worker requires a logger");
  if (!Number.isInteger(leaseMs) || leaseMs < 5_000 || leaseMs > 300_000) throw new TypeError("leaseMs must be 5s–5m");
  const registry = new Map(Object.entries(handlers));
  for (const [type, handler] of registry) {
    if (!/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/.test(type) || typeof handler !== "function") throw new TypeError("Invalid outbox handler");
  }
  const events = db.collection("outbox_events");

  async function claimNext() {
    const at = now();
    await events.updateMany(
      { state: "processing", leaseUntil: { $lte: at }, $expr: { $gte: ["$attempts", "$maxAttempts"] } },
      { $set: { state: "dead", failedAt: at, lastErrorCode: "outbox_lease_exhausted" }, $unset: { leaseOwner: "", leaseToken: "", leaseUntil: "" } }
    );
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
        $set: { state: "processing", leaseOwner: workerId, leaseToken, leaseUntil: new Date(at.getTime() + leaseMs) },
        $inc: { attempts: 1 }
      },
      { sort: { availableAt: 1, createdAt: 1 }, returnDocument: "after" }
    );
  }

  async function acknowledge(event) {
    const at = now();
    const result = await events.updateOne(
      { _id: event._id, state: "processing", leaseToken: event.leaseToken, leaseUntil: { $gt: at } },
      { $set: { state: "delivered", deliveredAt: at }, $unset: { leaseOwner: "", leaseToken: "", leaseUntil: "" } }
    );
    if (result.modifiedCount !== 1) throw new OutboxLeaseError();
  }

  async function reject(event, error, retryable = true) {
    const at = now();
    const terminal = retryable !== true || event.attempts >= event.maxAttempts;
    const delay = Math.min(1_000 * (2 ** Math.max(0, event.attempts - 1)), MAX_BACKOFF_MS);
    const update = terminal
      ? { $set: { state: "dead", failedAt: at, lastErrorCode: safeCode(error) }, $unset: { leaseOwner: "", leaseToken: "", leaseUntil: "" } }
      : { $set: { state: "pending", availableAt: new Date(at.getTime() + delay), lastErrorCode: safeCode(error) }, $unset: { leaseOwner: "", leaseToken: "", leaseUntil: "" } };
    const result = await events.updateOne(
      { _id: event._id, state: "processing", leaseToken: event.leaseToken, leaseUntil: { $gt: at } },
      update
    );
    if (result.modifiedCount !== 1) throw new OutboxLeaseError();
    return terminal ? "dead" : "pending";
  }

  async function runOne() {
    const event = await claimNext();
    if (!event) return false;
    const handler = registry.get(event.eventType);
    if (!handler) {
      await reject(event, { code: "outbox_handler_not_registered" }, false);
      log.warn("Outbox event moved to dead-letter state", { eventType: event.eventType, reason: "handler_not_registered" });
      return true;
    }
    try {
      await handler(event.payload, Object.freeze({
        eventId: event.eventId,
        tenantId: event.tenantId ? String(event.tenantId) : null,
        actorId: event.actorId ? String(event.actorId) : null,
        attempt: event.attempts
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
    }
    return true;
  }

  return Object.freeze({ claimNext, acknowledge, reject, runOne });
}
