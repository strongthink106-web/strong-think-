import test from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import {
  createTenantAccessService,
  TenantAccessError,
  tenantScopedFilter
} from "../src/authorization/tenant-access.js";

function fakeDb({ membership, tenant }) {
  return {
    collection(name) {
      if (name === "memberships") {
        return {
          async findOne(query) {
            return membership && String(membership.tenantId) === String(query.tenantId)
              && String(membership.userId) === String(query.userId)
              && membership.status === query.status ? membership : null;
          }
        };
      }
      if (name === "tenants") {
        return {
          async findOne(query) {
            return tenant && String(tenant._id) === String(query._id)
              && tenant.status !== "deleted" ? tenant : null;
          }
        };
      }
      throw new Error("unexpected collection");
    }
  };
}

test("active tenant owner receives only explicitly granted permissions", async () => {
  const userId = new ObjectId();
  const tenantId = new ObjectId();
  const access = createTenantAccessService({
    db: fakeDb({
      membership: { userId, tenantId, role: "owner", status: "active" },
      tenant: { _id: tenantId, status: "active" }
    })
  });
  const result = await access.authorizeTenantAccess({ userId: String(userId), tenantId: String(tenantId), permission: "catalog:write" });
  assert.equal(result.role, "owner");
  assert.equal(String(result.tenantId), String(tenantId));
  await assert.rejects(
    access.authorizeTenantAccess({ userId: String(userId), tenantId: String(tenantId), permission: "platform:admin" }),
    (error) => error instanceof TenantAccessError && error.statusCode === 403
  );
});

test("tenant access denies foreign users, revoked memberships and unknown roles", async () => {
  const userId = new ObjectId();
  const tenantId = new ObjectId();
  const access = createTenantAccessService({
    db: fakeDb({
      membership: { userId, tenantId, role: "unrecognized", status: "active" },
      tenant: { _id: tenantId, status: "active" }
    })
  });
  await assert.rejects(
    access.authorizeTenantAccess({ userId: String(new ObjectId()), tenantId: String(tenantId), permission: "tenant:read" }),
    (error) => error instanceof TenantAccessError && error.statusCode === 404
  );
  await assert.rejects(
    access.authorizeTenantAccess({ userId: String(userId), tenantId: String(tenantId), permission: "tenant:read" }),
    (error) => error instanceof TenantAccessError && error.statusCode === 403
  );
});

test("suspended tenants are readable for account status but cannot be modified", async () => {
  const userId = new ObjectId();
  const tenantId = new ObjectId();
  const access = createTenantAccessService({
    db: fakeDb({
      membership: { userId, tenantId, role: "owner", status: "active" },
      tenant: { _id: tenantId, status: "suspended" }
    })
  });
  const result = await access.authorizeTenantAccess({ userId: String(userId), tenantId: String(tenantId), permission: "tenant:read" });
  assert.equal(result.tenantStatus, "suspended");
  await assert.rejects(
    access.authorizeTenantAccess({ userId: String(userId), tenantId: String(tenantId), permission: "store:update" }),
    (error) => error instanceof TenantAccessError && error.code === "tenant_suspended" && error.statusCode === 423
  );
});

test("tenant-scoped filters always bind a server-resolved ObjectId and reject override attempts", () => {
  const tenantId = new ObjectId();
  const filter = tenantScopedFilter(String(tenantId), { status: "active" });
  assert.equal(String(filter.tenantId), String(tenantId));
  assert.equal(filter.status, "active");
  assert.throws(() => tenantScopedFilter(String(tenantId), { tenantId: new ObjectId() }), /cannot be overridden/);
  assert.throws(() => tenantScopedFilter("invalid", {}), TenantAccessError);
});
