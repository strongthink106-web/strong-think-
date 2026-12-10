import test from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import { createTenantAccessService, TenantAccessError, tenantScopedFilter } from "../src/authorization/tenant-access.js";

function fakeDb({ membership, tenant, collection = {} }) {
  return { collection(name) {
    if (name === "memberships") return { async findOne(query) {
      return membership && String(membership.tenantId) === String(query.tenantId) &&
        String(membership.userId) === String(query.userId) && membership.status === query.status ? membership : null;
    }};
    if (name === "tenants") return { async findOne(query) {
      return tenant && String(tenant._id) === String(query._id) && tenant.status !== "deleted" ? tenant : null;
    }};
    return collection;
  }};
}
test("active tenant owner receives only explicitly granted permissions", async () => {
  const userId = new ObjectId(), tenantId = new ObjectId();
  const access = createTenantAccessService({ db: fakeDb({
    membership: { userId, tenantId, role: "owner", status: "active" }, tenant: { _id: tenantId, status: "active" }
  })});
  const result = await access.authorizeTenantAccess({ userId: String(userId), tenantId: String(tenantId), permission: "catalog:write" });
  assert.equal(result.role, "owner");
  assert.equal(String(result.tenantId), String(tenantId));
  await assert.rejects(access.authorizeTenantAccess({ userId: String(userId), tenantId: String(tenantId), permission: "platform:admin" }),
    (e) => e instanceof TenantAccessError && e.statusCode === 403);
});
test("tenant access denies foreign users, revoked memberships and unknown roles", async () => {
  const userId = new ObjectId(), tenantId = new ObjectId();
  const access = createTenantAccessService({ db: fakeDb({
    membership: { userId, tenantId, role: "unrecognized", status: "active" }, tenant: { _id: tenantId, status: "active" }
  })});
  await assert.rejects(access.authorizeTenantAccess({ userId: String(new ObjectId()), tenantId: String(tenantId), permission: "tenant:read" }),
    (e) => e instanceof TenantAccessError && e.statusCode === 404);
  await assert.rejects(access.authorizeTenantAccess({ userId: String(userId), tenantId: String(tenantId), permission: "tenant:read" }),
    (e) => e instanceof TenantAccessError && e.statusCode === 403);
});
test("suspended tenants allow only status read and data export", async () => {
  const userId = new ObjectId(), tenantId = new ObjectId();
  const access = createTenantAccessService({ db: fakeDb({
    membership: { userId, tenantId, role: "owner", status: "active" }, tenant: { _id: tenantId, status: "suspended" }
  })});
  assert.equal((await access.authorizeTenantAccess({ userId: String(userId), tenantId: String(tenantId), permission: "tenant:read" })).tenantStatus, "suspended");
  assert.equal((await access.authorizeTenantAccess({ userId: String(userId), tenantId: String(tenantId), permission: "data:export" })).tenantStatus, "suspended");
  for (const permission of ["catalog:read", "catalog:write", "orders:read", "orders:manage", "store:update"]) {
    await assert.rejects(access.authorizeTenantAccess({ userId: String(userId), tenantId: String(tenantId), permission }),
      (e) => e instanceof TenantAccessError && e.code === "tenant_suspended" && e.statusCode === 423);
  }
});
test("tenant-scoped filters reject tenant scope at every nested depth", () => {
  const tenantId = new ObjectId();
  const filter = tenantScopedFilter(String(tenantId), { status: "active", $or: [{ sku: "a" }, { sku: "b" }] });
  assert.equal(String(filter.tenantId), String(tenantId));
  assert.throws(() => tenantScopedFilter(String(tenantId), { tenantId: new ObjectId() }), /server-controlled/);
  assert.throws(() => tenantScopedFilter(String(tenantId), { $or: [{ tenantId: new ObjectId() }] }), /server-controlled/);
  assert.throws(() => tenantScopedFilter("invalid", {}), TenantAccessError);
  assert.throws(() => tenantScopedFilter(String(tenantId), []), /criteria must be an object/);
});
test("scoped collection enforces tenant filters for reads, inserts, updates and deletes", async () => {
  const userId = new ObjectId(), tenantId = new ObjectId(), calls = [];
  const collection = {
    find: (f) => { calls.push(["find", f]); return "cursor"; },
    findOne: async (f) => { calls.push(["findOne", f]); return null; },
    countDocuments: async (f) => { calls.push(["count", f]); return 0; },
    distinct: async (field, f) => { calls.push(["distinct", field, f]); return []; },
    insertOne: async (doc) => { calls.push(["insertOne", doc]); return {}; },
    insertMany: async (docs) => { calls.push(["insertMany", docs]); return {}; },
    updateOne: async (f, u) => { calls.push(["updateOne", f, u]); return {}; },
    updateMany: async (f, u) => { calls.push(["updateMany", f, u]); return {}; },
    deleteOne: async (f) => { calls.push(["deleteOne", f]); return {}; },
    deleteMany: async (f) => { calls.push(["deleteMany", f]); return {}; }
  };
  const access = createTenantAccessService({ db: fakeDb({
    membership: { userId, tenantId, role: "owner", status: "active" }, tenant: { _id: tenantId, status: "active" }, collection
  })});
  const context = await access.authorizeTenantAccess({ userId: String(userId), tenantId: String(tenantId), permission: "catalog:write" });
  const scoped = access.collectionForAccess(context, "products");
  await scoped.find({ status: "active" });
  await scoped.findOne({ productKey: "a" });
  await scoped.countDocuments({});
  await scoped.distinct("categoryId", {});
  await scoped.insertOne({ productKey: "b", title: "Scoped" });
  await scoped.insertMany([{ productKey: "c" }, { productKey: "d" }]);
  await scoped.updateOne({ productKey: "a" }, { $set: { title: "Updated" } });
  await scoped.updateMany({}, { $set: { active: true } });
  await scoped.deleteOne({ productKey: "c" });
  await scoped.deleteMany({ active: false });
  for (const call of calls) {
    const filter = ["insertOne", "insertMany"].includes(call[0]) ? call[1] : call[1];
    if (call[0] === "insertOne") assert.equal(String(filter.tenantId), String(tenantId));
    else if (call[0] === "insertMany") for (const doc of filter) assert.equal(String(doc.tenantId), String(tenantId));
    else if (call[0] === "distinct") assert.equal(String(call[2].tenantId), String(tenantId));
    else assert.equal(String(filter.tenantId), String(tenantId));
  }
});
test("scoped collection rejects forged contexts, protected collections and tenant-changing writes", async () => {
  const userId = new ObjectId(), tenantId = new ObjectId();
  const access = createTenantAccessService({ db: fakeDb({
    membership: { userId, tenantId, role: "owner", status: "active" }, tenant: { _id: tenantId, status: "active" }
  })});
  assert.throws(() => access.collectionForAccess({ tenantId, userId, role: "owner" }, "products"),
    (e) => e instanceof TenantAccessError && e.code === "tenant_access_context_required");
  const context = await access.authorizeTenantAccess({ userId: String(userId), tenantId: String(tenantId), permission: "catalog:write" });
  assert.throws(() => access.collectionForAccess(context, "memberships"), TenantAccessError);
  const scoped = access.collectionForAccess(context, "products");
  assert.throws(() => scoped.insertOne({ tenantId, title: "forged" }), /server-controlled/);
  assert.throws(() => scoped.updateOne({}, { $set: { tenantId: new ObjectId() } }), /server-controlled/);
  assert.throws(() => scoped.updateOne({}, { title: "replacement" }), /operator update/);
  assert.throws(() => scoped.updateOne({}, { $rename: { title: "tenantId" } }), /renamed/);
  assert.throws(() => scoped.findOne({ $or: [{ tenantId: new ObjectId() }] }), /server-controlled/);
  assert.throws(() => access.collectionForAccess(context, "products", "orders:manage"),
    (e) => e instanceof TenantAccessError && e.code === "tenant_permission_mismatch");
});
test("tenant roles cannot acquire platform-owner permissions", async () => {
  const userId = new ObjectId(), tenantId = new ObjectId();
  const access = createTenantAccessService({ db: fakeDb({
    membership: { userId, tenantId, role: "owner", status: "active" }, tenant: { _id: tenantId, status: "active" }
  })});
  for (const permission of ["platform:admin", "owner:manage", "billing:approve", "tenant:impersonate"]) {
    await assert.rejects(access.authorizeTenantAccess({ userId: String(userId), tenantId: String(tenantId), permission }),
      (e) => e instanceof TenantAccessError && e.statusCode === 403);
  }
});

test("read-only permission contexts cannot write through the scoped adapter", async () => {
  const userId = new ObjectId(), tenantId = new ObjectId();
  const collection = {
    findOne: async () => null,
    insertOne: async () => assert.fail("write must be denied"),
    updateOne: async () => assert.fail("write must be denied"),
    deleteOne: async () => assert.fail("write must be denied")
  };
  const access = createTenantAccessService({ db: fakeDb({
    membership: { userId, tenantId, role: "owner", status: "active" },
    tenant: { _id: tenantId, status: "active" }, collection
  })});
  const context = await access.authorizeTenantAccess({
    userId: String(userId), tenantId: String(tenantId), permission: "catalog:read"
  });
  const scoped = access.collectionForAccess(context, "products");
  await scoped.findOne({});
  assert.throws(() => scoped.insertOne({ title: "no" }),
    (e) => e instanceof TenantAccessError && e.code === "tenant_write_permission_required");
  assert.throws(() => scoped.updateOne({}, { $set: { title: "no" } }),
    (e) => e instanceof TenantAccessError && e.code === "tenant_write_permission_required");
  assert.throws(() => scoped.deleteOne({}),
    (e) => e instanceof TenantAccessError && e.code === "tenant_write_permission_required");
});

test("tenant permission is bound to its resource collection", async () => {
  const userId = new ObjectId(), tenantId = new ObjectId();
  const access = createTenantAccessService({ db: fakeDb({
    membership: { userId, tenantId, role: "owner", status: "active" },
    tenant: { _id: tenantId, status: "active" }
  })});
  const orders = await access.authorizeTenantAccess({
    userId: String(userId), tenantId: String(tenantId), permission: "orders:manage"
  });
  assert.throws(() => access.collectionForAccess(orders, "products"),
    (e) => e instanceof TenantAccessError && e.code === "tenant_permission_mismatch");
  assert.throws(() => access.collectionForAccess(orders, "audit_logs"), TenantAccessError);
  assert.throws(() => access.collectionForAccess(orders, "not_a_tenant_collection"), TenantAccessError);
  assert.doesNotThrow(() => access.collectionForAccess(orders, "orders"));
});

test("tenant-scoped aggregation prepends tenant match and blocks cross-collection escape stages", async () => {
  const userId = new ObjectId(), tenantId = new ObjectId();
  let captured;
  const collection = {
    aggregate: (pipeline, options) => { captured = { pipeline, options }; return "aggregation-cursor"; }
  };
  const access = createTenantAccessService({ db: fakeDb({
    membership: { userId, tenantId, role: "owner", status: "active" },
    tenant: { _id: tenantId, status: "active" }, collection
  })});
  const context = await access.authorizeTenantAccess({
    userId: String(userId), tenantId: String(tenantId), permission: "analytics:read"
  });
  const scoped = access.collectionForAccess(context, "products");
  assert.equal(scoped.aggregate([{ $group: { _id: "$categoryId", count: { $sum: 1 } } }], { maxTimeMS: 1000 }), "aggregation-cursor");
  assert.deepEqual(captured.pipeline[0], { $match: { tenantId } });
  assert.equal(captured.options.maxTimeMS, 1000);
  assert.throws(() => scoped.aggregate([{ $match: { tenantId: new ObjectId() } }]), /server-controlled/);
  assert.throws(() => scoped.aggregate([{ $lookup: { from: "orders", as: "orders", pipeline: [] } }]), /not allowed/);
  assert.throws(() => scoped.aggregate([{ $unionWith: "customers" }]), /not allowed/);
  assert.throws(() => scoped.aggregate([{ $merge: "exfiltration" }]), /not allowed/);
});

test("tenant-scoped filters reject server-side JavaScript query operators", () => {
  const tenantId = new ObjectId();
  assert.throws(() => tenantScopedFilter(String(tenantId), { $where: "return true" }), /Server-side query code/);
  assert.throws(() => tenantScopedFilter(String(tenantId), { $expr: { $function: { body: "x", args: [], lang: "js" } } }), /Server-side query code/);
});

test("prototype property names cannot become roles or scoped collections", async () => {
  const userId = new ObjectId(), tenantId = new ObjectId();
  const access = createTenantAccessService({ db: fakeDb({
    membership: { userId, tenantId, role: "__proto__", status: "active" },
    tenant: { _id: tenantId, status: "active" }
  })});
  await assert.rejects(access.authorizeTenantAccess({
    userId: String(userId), tenantId: String(tenantId), permission: "tenant:read"
  }), (e) => e instanceof TenantAccessError && e.statusCode === 403);
  const valid = createTenantAccessService({ db: fakeDb({
    membership: { userId, tenantId, role: "owner", status: "active" },
    tenant: { _id: tenantId, status: "active" }
  })});
  const context = await valid.authorizeTenantAccess({
    userId: String(userId), tenantId: String(tenantId), permission: "catalog:read"
  });
  assert.throws(() => valid.collectionForAccess(context, "__proto__"), TenantAccessError);
  assert.throws(() => valid.collectionForAccess(context, "constructor"), TenantAccessError);
});

test("tenant access denials create bounded metadata audit events", async () => {
  const userId = new ObjectId(), tenantId = new ObjectId(), events = [];
  const access = createTenantAccessService({ db: fakeDb({
    membership: null,
    tenant: { _id: tenantId, status: "active" },
    collection: { insertOne: async (event) => { events.push(event); return { insertedId: new ObjectId() }; } }
  }), now: () => new Date("2026-12-10T00:00:00.000Z") });
  await assert.rejects(access.authorizeTenantAccess({
    userId: String(userId), tenantId: String(tenantId), permission: "catalog:read"
  }), (e) => e instanceof TenantAccessError && e.statusCode === 404);
  assert.equal(events.length, 2);
  assert.equal(events[0].action, "tenant.access.denied");
  assert.equal(events[0].actorId.toString(), userId.toString());
  assert.equal(events[0].tenantId.toString(), tenantId.toString());
  assert.deepEqual(events[0].metadata, { permission: "catalog:read", reason: "active_membership_required" });
  assert.equal(events[0].createdAt.toISOString(), "2026-12-10T00:00:00.000Z");
  assert.equal(events[1].eventType, "tenant.access.denied");
  assert.equal(events[1].tenantId.toString(), tenantId.toString());
  assert.deepEqual(events[1].payload, { permission: "catalog:read", reason: "active_membership_required" });
});
