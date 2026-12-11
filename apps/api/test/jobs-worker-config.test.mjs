import test from "node:test";
import assert from "node:assert/strict";
import { createJobQueue } from "../src/jobs/queue.js";
import { createJobWorker } from "../src/jobs/worker.js";

const log = { info() {}, warn() {}, error() {} };
const handlers = { "test.noop": async () => {} };

test("job queue exposes its configured lease duration", () => {
  const queue = createJobQueue({ db: { collection: () => ({}) }, leaseMs: 5_000 });
  assert.equal(queue.leaseMs, 5_000);
});

test("job worker derives a safe heartbeat interval from the queue lease", () => {
  const queue = { leaseMs: 5_000 };
  assert.doesNotThrow(() => createJobWorker({ queue, handlers, workerId: "worker-test", log }));
  assert.throws(
    () => createJobWorker({ queue, handlers, workerId: "worker-test", log, heartbeatIntervalMs: 5_000 }),
    /below the queue lease duration/
  );
});

test("job worker validates its worker identity before starting", () => {
  assert.throws(
    () => createJobWorker({ queue: { leaseMs: 5_000 }, handlers, workerId: "bad worker id", log }),
    /Invalid workerId/
  );
});


test("job worker does not claim or mutate jobs while the platform write gate is paused", async () => {
  let claimed = 0;
  const worker = createJobWorker({
    queue: { leaseMs: 5_000, claimNext: async () => { claimed += 1; return null; } },
    handlers,
    workerId: "worker-write-gate",
    log,
    writeGate: { enterWrite: async () => null }
  });
  assert.equal(await worker.runOne(), false);
  assert.equal(claimed, 0);
});


test("job worker restricts claims to its registered handler types", async () => {
  let claimedTypes;
  const worker = createJobWorker({
    queue: { leaseMs: 5_000, claimNext: async ({ jobTypes }) => { claimedTypes = jobTypes; return null; } },
    handlers: { "test.one": async () => {}, "test.two": async () => {} },
    workerId: "worker-filtered",
    log,
    jobTypes: ["test.two"]
  });
  assert.equal(await worker.runOne(), false);
  assert.deepEqual(claimedTypes, ["test.two"]);
  assert.throws(
    () => createJobWorker({ queue: { leaseMs: 5_000 }, handlers, workerId: "worker-invalid-filter", log, jobTypes: ["not.registered"] }),
    /unique subset/
  );
});

test("job queue applies job-type filters to claims and expired-lease cleanup", async () => {
  let claimFilter;
  let expiredFilter;
  const jobs = {
    async findOne(filter) { expiredFilter = filter; return null; },
    async findOneAndUpdate(filter) { claimFilter = filter; return null; }
  };
  const db = { collection: () => jobs, client: {} };
  const queue = createJobQueue({ db });
  await queue.claimNext({ workerId: "worker-scoped", jobTypes: ["test.only"] });
  assert.deepEqual(claimFilter.jobType, { $in: ["test.only"] });
  assert.deepEqual(expiredFilter.jobType, { $in: ["test.only"] });
  await assert.rejects(queue.claimNext({ workerId: "worker-scoped", jobTypes: [] }), /Invalid jobTypes/);
});
