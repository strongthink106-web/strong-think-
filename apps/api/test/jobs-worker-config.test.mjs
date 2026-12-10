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
