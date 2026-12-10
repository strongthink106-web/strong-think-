import test from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import { createAuditService } from "../src/audit/service.js";

function createDb() {
  const records = [];
  return {
    records,
    collection(name) {
      return {
        async insertOne(document) {
          records.push({ collection: name, document });
          return { insertedId: new ObjectId() };
        }
      };
    }
  };
}

test("audit service accepts safe identifiers and stores only validated top-level fields", async () => {
  const db = createDb();
  const audit = createAuditService({ db });
  const actorId = new ObjectId();
  const tenantId = new ObjectId();
  const targetId = new ObjectId();
  const result = await audit.append({
    actorType: "owner",
    actorId,
    tenantId,
    action: "owner.session.issued",
    targetType: "owner_session",
    targetId: targetId.toHexString(),
    reason: "owner_verified_totp_login",
    requestId: "req-01:trace",
    metadata: { source: "owner-api", attempt: 1 }
  });
  assert.ok(result.id);
  assert.equal(db.records.length, 1);
  assert.equal(db.records[0].collection, "audit_logs");
  assert.equal(db.records[0].document.targetId, targetId.toHexString());
  assert.equal(db.records[0].document.reason, "owner_verified_totp_login");
});

test("audit service rejects PII-like or unbounded top-level audit fields", async () => {
  const db = createDb();
  const audit = createAuditService({ db });
  const base = {
    actorType: "owner",
    actorId: new ObjectId(),
    action: "owner.session.issued"
  };
  await assert.rejects(audit.append({ ...base, targetType: "owner session" }), /Invalid audit targetType/);
  await assert.rejects(audit.append({ ...base, targetType: "owner_session", targetId: "owner@example.test" }), /Invalid audit targetId/);
  await assert.rejects(audit.append({ ...base, reason: "owner@example.test" }), /Invalid audit reason/);
  await assert.rejects(audit.append({ ...base, requestId: "person@example.test" }), /Invalid audit requestId/);
  await assert.rejects(audit.append({ ...base, reason: "x".repeat(121) }), /Invalid audit reason/);
  assert.equal(db.records.length, 0);
});

test("audit metadata rejects sensitive values, URLs, tokens and invalid scheduling keys", async () => {
  const db = createDb();
  const audit = createAuditService({ db });
  await assert.rejects(
    audit.append({ action: "tenant.audit_test", metadata: { note: "customer@example.test" } }),
    /sensitive value/
  );
  await assert.rejects(
    audit.append({ action: "tenant.audit_test", metadata: { note: "+880 1712-345678" } }),
    /sensitive value/
  );
  await assert.rejects(
    audit.append({ action: "tenant.audit_test", metadata: { note: "https://example.test/private" } }),
    /sensitive value/
  );
  await assert.rejects(
    audit.append({ action: "tenant.audit_test", metadata: { note: "Bearer abc.def" } }),
    /sensitive value/
  );
  await assert.rejects(
    audit.recordEvent({ eventType: "tenant.changed", dedupeKey: "customer@example.test" }),
    /deduplication key/
  );
  await assert.rejects(
    audit.recordEvent({ eventType: "tenant.changed", availableAt: new Date("invalid") }),
    /availableAt/
  );
  assert.equal(db.records.length, 0);
});
