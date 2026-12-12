import test from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import { createRetentionService } from "../src/retention/service.js";

test("legal hold can be placed and released while deletion is finalizing, and blocks final purge", async () => {
  const tenantId = new ObjectId();
  const lifecycleKey = "phase9-finalizing-hold-001";
  const now = new Date("2026-12-12T12:00:00.000Z");
  const record = {
    _id: new ObjectId(),
    tenantId,
    lifecycleKey,
    state: "finalizing",
    suspendedAt: new Date(now.getTime() - 60 * 86400000),
    retentionEndsAt: new Date(now.getTime() - 1),
    backupRetentionEndsAt: new Date(now.getTime() + 30 * 86400000),
    legalHold: false,
    collectionIndex: 19,
    updatedAt: now
  };
  const tenant = { _id: tenantId, slug: "finalizing-hold-store", status: "suspended" };
  let marker = null;
  const auditRows = [];
  const collections = {
    retention_cases: {
      async findOne() { return record; },
      async updateOne(filter, update) {
        if (filter._id !== record._id) return { matchedCount: 0, modifiedCount: 0 };
        Object.assign(record, update.$set ?? {});
        return { matchedCount: 1, modifiedCount: 1 };
      }
    },
    tenants: { async findOne() { return tenant; } },
    backup_manifests: {
      async findOne() { return null; },
      async updateMany() { return { matchedCount: 1, modifiedCount: 1 }; }
    },
    audit_logs: {
      async insertOne(document) { auditRows.push(document); return { insertedId: new ObjectId() }; }
    },
    outbox_events: { async insertOne() { return { insertedId: new ObjectId() }; } }
  };
  const db = {
    collection(name) {
      if (!collections[name]) collections[name] = {};
      return collections[name];
    },
    client: {
      startSession() {
        return {
          async withTransaction(work) { return work(this); },
          async endSession() {}
        };
      }
    }
  };
  const tombstoneStore = {
    async write() { return { recorded: true }; },
    async list() { return []; },
    async writeLegalHold(entry) {
      marker = { ...entry, state: "active" };
      return { recorded: true };
    },
    async listLegalHolds() {
      return marker?.state === "active" ? [marker] : [];
    },
    async removeLegalHold({ releasedAt }) {
      if (!marker) return { alreadyAbsent: true };
      marker = { ...marker, state: "released", releasedAt };
      return { released: true };
    }
  };
  const retention = createRetentionService({ db, now: () => now, tombstoneStore });

  await retention.placeLegalHold({
    tenantId, lifecycleKey, held: true, reasonCode: "court-order", at: now
  });
  assert.equal(record.legalHold, true);
  assert.equal(marker.state, "active");
  assert.equal(auditRows.at(-1).action, "tenant.legal_hold.placed");

  await assert.rejects(
    retention.purgeBatch({ tenantId, lifecycleKey, at: now }),
    /legal_hold_blocks_deletion/
  );
  assert.equal(record.state, "finalizing", "the finalization state must remain resumable while held");
  assert.equal(tenant.status, "suspended", "the tenant must not be marked deleted while held");

  const releasedAt = new Date(now.getTime() + 1_000);
  await retention.placeLegalHold({
    tenantId, lifecycleKey, held: false, reasonCode: "court-order-released", at: releasedAt
  });
  assert.equal(record.legalHold, false);
  assert.equal(marker.state, "released");
  assert.equal(marker.releasedAt.getTime(), releasedAt.getTime());
  assert.equal(auditRows.at(-1).action, "tenant.legal_hold.released");
});
