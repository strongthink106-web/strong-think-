export function createJobWorker({ queue, handlers, workerId, log, pollIntervalMs = 1_000, heartbeatIntervalMs, writeGate, jobTypes }) {
  if (!queue || !handlers || typeof handlers !== "object" || Array.isArray(handlers)) {
    throw new TypeError("Job worker requires a queue and handler registry");
  }
  if (!log || typeof log.info !== "function" || typeof log.warn !== "function") {
    throw new TypeError("Job worker requires a logger");
  }
  if (typeof workerId !== "string" || !/^[a-zA-Z0-9._:-]{1,100}$/.test(workerId)) {
    throw new TypeError("Invalid workerId");
  }
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 100 || pollIntervalMs > 60_000) {
    throw new TypeError("pollIntervalMs must be 100ms–60s");
  }
  const leaseMs = Number.isInteger(queue.leaseMs) ? queue.leaseMs : 30_000;
  heartbeatIntervalMs ??= Math.max(500, Math.floor(leaseMs / 3));
  if (!Number.isInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 500 || heartbeatIntervalMs >= leaseMs) {
    throw new TypeError("heartbeatIntervalMs must be 500ms or greater and below the queue lease duration");
  }
  const registry = new Map(Object.entries(handlers));
  const allowedJobTypes = jobTypes === undefined ? [...registry.keys()] : [...jobTypes];
  if (!Array.isArray(allowedJobTypes) || allowedJobTypes.length < 1 || allowedJobTypes.length > 100 || allowedJobTypes.some((type) => typeof type !== "string" || !registry.has(type)) || new Set(allowedJobTypes).size !== allowedJobTypes.length) throw new TypeError("jobTypes must be a unique subset of registered handlers");
  for (const [type, handler] of registry) {
    if (!/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/.test(type) || typeof handler !== "function") {
      throw new TypeError("Job handlers must be named functions");
    }
  }
  let timer = null;
  let running = false;
  let stopping = false;
  let inFlight = Promise.resolve();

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
    const job = await queue.claimNext({ workerId, jobTypes: allowedJobTypes });
    if (!job) return false;
    const handler = registry.get(job.jobType);
    if (!handler) {
      await queue.fail({
        jobId: job._id,
        leaseToken: job.leaseToken,
        error: { code: "job_handler_not_registered" },
        retryable: false
      });
      log.warn("Background job moved to dead-letter state", { jobType: job.jobType, reason: "handler_not_registered" });
      return true;
    }
    const controller = new AbortController();
    const heartbeat = setInterval(() => {
      queue.heartbeat({ jobId: job._id, leaseToken: job.leaseToken })
        .catch(() => controller.abort());
    }, heartbeatIntervalMs);
    heartbeat.unref?.();
    try {
      await handler(job.payload, Object.freeze({
        jobId: String(job._id),
        tenantId: job.tenantId ? String(job.tenantId) : null,
        attempt: job.attempts,
        maxAttempts: job.maxAttempts,
        signal: controller.signal
      }));
      await queue.complete({ jobId: job._id, leaseToken: job.leaseToken });
      log.info("Background job completed", { jobType: job.jobType, attempt: job.attempts });
    } catch (error) {
      const retryable = error?.retryable !== false;
      const result = await queue.fail({
        jobId: job._id,
        leaseToken: job.leaseToken,
        error,
        retryable
      });
      log.warn("Background job failed", {
        jobType: job.jobType,
        attempt: job.attempts,
        state: result.state,
        errorCode: typeof error?.code === "string" && /^[a-z0-9_.-]{1,80}$/i.test(error.code) ? error.code : "job_handler_failed"
      });
    } finally {
      clearInterval(heartbeat);
    }
    return true;
  }

  function schedule() {
    if (stopping || !running) return;
    timer = setTimeout(() => {
      inFlight = runOne()
        .catch((error) => {
          log.error("Background worker cycle failed", {
            errorCode: typeof error?.code === "string" ? error.code.slice(0, 80) : "worker_cycle_failed"
          });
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
    log.info("Background job worker started", { workerId, handlerCount: registry.size });
    return true;
  }

  async function stop() {
    stopping = true;
    running = false;
    if (timer) clearTimeout(timer);
    timer = null;
    await inFlight;
    log.info("Background job worker stopped", { workerId });
  }

  return Object.freeze({ start, stop, runOne });
}
