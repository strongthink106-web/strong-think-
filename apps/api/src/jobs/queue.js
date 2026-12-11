import { randomBytes } from "node:crypto";
import { ObjectId } from "mongodb";
import { createAuditService, sanitizeAuditMetadata } from "../audit/service.js";

const JOB_TYPE = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
const DEFAULT_MAX_ATTEMPTS = 8;
const MAX_BACKOFF_MS = 60 * 60 * 1000;

export class JobLeaseError extends Error {
  constructor(code = "job_lease_lost") {
    super(code);
    this.name = "JobLeaseError";
    this.code = code;
  }
}

function asObjectId(value) {
  if (value === undefined || value === null) return undefined;
  if (value instanceof ObjectId) return value;
  if (typeof value !== "string" || !/^[a-f0-9]{24}$/i.test(value)) throw new TypeError("Invalid tenantId");
  return new ObjectId(value);
}

function safeErrorCode(error) {
  const code = typeof error?.code === "string" ? error.code : "job_handler_failed";
  return /^[a-z0-9_.-]{1,80}$/i.test(code) ? code : "job_handler_failed";
}

export function createJobQueue({ db, now = () => new Date(), leaseMs = 30_000 }) {
  if (!db || typeof db.collection !== "function") throw new TypeError("Job queue requires MongoDB");
  if (!Number.isInteger(leaseMs) || leaseMs < 5_000 || leaseMs > 300_000) throw new TypeError("leaseMs must be 5s–5m");
  const jobs = db.collection("background_jobs");
  const audit = createAuditService({ db, now });

  async function enqueue({ jobType, payload = {}, tenantId, idempotencyKey, runAt = now(), maxAttempts = DEFAULT_MAX_ATTEMPTS }) {
    if (typeof jobType !== "string" || !JOB_TYPE.test(jobType) || jobType.length > 100) throw new TypeError("Invalid jobType");
    if (typeof idempotencyKey !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,159}$/.test(idempotencyKey)) {
      throw new TypeError("A bounded, non-sensitive idempotencyKey is required");
    }
    if (!(runAt instanceof Date) || !Number.isFinite(runAt.getTime())) throw new TypeError("runAt must be a valid Date");
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new TypeError("maxAttempts must be 1–20");
    const createdAt = now();
    const tenant = asObjectId(tenantId);
    const document = {
      jobType,
      payload: sanitizeAuditMetadata(payload),
      idempotencyKey,
      state: "queued",
      attempts: 0,
      maxAttempts,
      runAt,
      createdAt,
      updatedAt: createdAt,
      schemaVersion: 1
    };
    if (tenant) document.tenantId = tenant;
    try {
      const result = await jobs.insertOne(document);
      return { id: String(result.insertedId), duplicate: false };
    } catch (error) {
      if (error?.code !== 11000) throw error;
      const tenantScope = tenant ? { tenantId: tenant } : { tenantId: { $exists: false } };
      const existing = await jobs.findOne({ ...tenantScope, jobType, idempotencyKey });
      if (!existing) throw error;
      return { id: String(existing._id), duplicate: true };
    }
  }

  async function closeExhaustedLease(at, jobTypes) {
    const exhaustedFilter = {
      ...(jobTypes ? { jobType: { $in: jobTypes } } : {}),
      state: "running",
      leaseUntil: { $lte: at },
      $expr: { $gte: ["$attempts", "$maxAttempts"] }
    };
    // Avoid opening a transaction on the common path where no lease has expired.
    const candidate = await jobs.findOne(exhaustedFilter, {
      projection: { _id: 1 },
      sort: { leaseUntil: 1, createdAt: 1 }
    });
    if (!candidate) return null;
    const session = db.client?.startSession?.();
    if (!session) throw new JobLeaseError("job_transaction_unavailable");
    let closedJob = null;
    try {
      await session.withTransaction(async () => {
        const candidateJob = await jobs.findOne({ ...exhaustedFilter, _id: candidate._id }, { session });
        if (!candidateJob) return;
        const retentionJob = candidateJob.jobType.startsWith("tenant.retention.") && candidateJob.tenantId;
        const jobUpdate = {
          $set: { state: "dead", failedAt: at, lastErrorCode: "job_lease_exhausted", updatedAt: at },
          $unset: { leaseOwner: "", leaseToken: "", leaseUntil: "", ...(retentionJob ? { tenantId: "", payload: "" } : {}) }
        };
        const changed = await jobs.updateOne({ ...exhaustedFilter, _id: candidate._id }, jobUpdate, { session });
        if (changed.modifiedCount !== 1) return;
        const job = candidateJob;
        const metadata = { jobType: job.jobType, attempt: job.attempts, errorCode: "job_lease_exhausted" };
        await audit.append({
          actorType: "system",
          ...(retentionJob ? {} : { tenantId: job.tenantId }),
          action: "background_job.dead",
          metadata,
          session
        });
        await audit.recordEvent({
          eventType: "background_job.dead",
          ...(retentionJob ? {} : { tenantId: job.tenantId }),
          payload: metadata,
          dedupeKey: "phase8-background-job:lease-exhausted:" + String(job._id) + ":" + String(job.attempts),
          session
        });
        closedJob = job;
      });
    } finally {
      await session.endSession();
    }
    return closedJob;
  }

  async function claimNext({ workerId, at = now(), jobTypes }) {
    if (typeof workerId !== "string" || !/^[a-zA-Z0-9._:-]{1,100}$/.test(workerId)) throw new TypeError("Invalid workerId");
    if (jobTypes !== undefined && (!Array.isArray(jobTypes) || jobTypes.length < 1 || jobTypes.length > 100 || jobTypes.some((type) => typeof type !== "string" || !JOB_TYPE.test(type)) || new Set(jobTypes).size !== jobTypes.length)) throw new TypeError("Invalid jobTypes filter");
    // Bound cleanup work per poll so a large dead-letter backlog cannot starve
    // runnable jobs. Each terminal transition and its audit/outbox records commit atomically.
    for (let processed = 0; processed < 25; processed += 1) {
      if (!await closeExhaustedLease(at, jobTypes)) break;
    }
    const leaseToken = randomBytes(24).toString("base64url");
    const job = await jobs.findOneAndUpdate(
      {
        ...(jobTypes ? { jobType: { $in: jobTypes } } : {}),
        runAt: { $lte: at },
        $expr: { $lt: ["$attempts", "$maxAttempts"] },
        $or: [
          { state: "queued" },
          { state: "running", leaseUntil: { $lte: at } }
        ]
      },
      {
        $set: {
          state: "running",
          leaseOwner: workerId,
          leaseToken,
          leaseUntil: new Date(at.getTime() + leaseMs),
          updatedAt: at
        },
        $inc: { attempts: 1 }
      },
      { sort: { runAt: 1, createdAt: 1 }, returnDocument: "after" }
    );
    return job ?? null;
  }

  async function heartbeat({ jobId, leaseToken, at = now() }) {
    const id = asObjectId(jobId);
    const result = await jobs.updateOne(
      { _id: id, state: "running", leaseToken, leaseUntil: { $gt: at } },
      { $set: { leaseUntil: new Date(at.getTime() + leaseMs), updatedAt: at } }
    );
    if (result.matchedCount !== 1) throw new JobLeaseError();
    return true;
  }

  async function complete({ jobId, leaseToken, at = now() }) {
    const id = asObjectId(jobId);
    const session = db.client?.startSession?.();
    if (!session) throw new JobLeaseError("job_transaction_unavailable");
    try {
      await session.withTransaction(async () => {
        const job = await jobs.findOne(
          { _id: id, state: "running", leaseToken, leaseUntil: { $gt: at } },
          { session }
        );
        if (!job) throw new JobLeaseError();
        const retentionJob = job.jobType.startsWith("tenant.retention.") && job.tenantId;
        const result = await jobs.updateOne(
          { _id: id, state: "running", leaseToken, leaseUntil: { $gt: at } },
          {
            $set: { state: "succeeded", completedAt: at, updatedAt: at },
            $unset: { leaseOwner: "", leaseToken: "", leaseUntil: "", ...(retentionJob ? { tenantId: "", payload: "" } : {}) }
          },
          { session }
        );
        if (result.modifiedCount !== 1) throw new JobLeaseError();
        const metadata = { jobType: job.jobType, attempt: job.attempts };
        await audit.append({
          actorType: "system",
          ...(retentionJob ? {} : { tenantId: job.tenantId }),
          action: "background_job.succeeded",
          metadata,
          session
        });
        await audit.recordEvent({
          eventType: "background_job.succeeded",
          ...(retentionJob ? {} : { tenantId: job.tenantId }),
          payload: metadata,
          dedupeKey: "phase8-background-job:success:" + String(id) + ":" + String(job.attempts),
          session
        });
      });
    } finally {
      await session.endSession();
    }
    return true;
  }

  async function fail({ jobId, leaseToken, error, retryable = true, at = now() }) {
    const id = asObjectId(jobId);
    const session = db.client?.startSession?.();
    if (!session) throw new JobLeaseError("job_transaction_unavailable");
    let outcome;
    try {
      await session.withTransaction(async () => {
        const job = await jobs.findOne(
          { _id: id, state: "running", leaseToken, leaseUntil: { $gt: at } },
          { session }
        );
        if (!job) throw new JobLeaseError();
        const terminal = retryable !== true || job.attempts >= job.maxAttempts;
        const errorCode = safeErrorCode(error);
        const delay = Math.min(1_000 * (2 ** Math.max(0, job.attempts - 1)), MAX_BACKOFF_MS);
        const nextRunAt = terminal ? null : new Date(at.getTime() + delay);
        const retentionJob = terminal && job.jobType.startsWith("tenant.retention.") && job.tenantId;
        const update = terminal
          ? {
              $set: { state: "dead", failedAt: at, lastErrorCode: errorCode, updatedAt: at },
              $unset: { leaseOwner: "", leaseToken: "", leaseUntil: "", ...(retentionJob ? { tenantId: "", payload: "" } : {}) }
            }
          : { $set: { state: "queued", runAt: nextRunAt, lastErrorCode: errorCode, updatedAt: at }, $unset: { leaseOwner: "", leaseToken: "", leaseUntil: "" } };
        const changed = await jobs.updateOne(
          { _id: id, state: "running", leaseToken, leaseUntil: { $gt: at } },
          update,
          { session }
        );
        if (changed.modifiedCount !== 1) throw new JobLeaseError();
        const action = terminal ? "background_job.dead" : "background_job.retry_scheduled";
        const metadata = { jobType: job.jobType, attempt: job.attempts, errorCode };
        await audit.append({
          actorType: "system",
          ...(retentionJob ? {} : { tenantId: job.tenantId }),
          action,
          metadata,
          session
        });
        await audit.recordEvent({
          eventType: action,
          ...(retentionJob ? {} : { tenantId: job.tenantId }),
          payload: metadata,
          dedupeKey: "phase8-background-job:" + String(id) + ":" + String(job.attempts),
          session
        });
        outcome = { state: terminal ? "dead" : "queued", retryAt: nextRunAt };
      });
    } finally {
      await session.endSession();
    }
    return outcome;
  }

  return Object.freeze({ enqueue, claimNext, heartbeat, complete, fail, leaseMs });
}
