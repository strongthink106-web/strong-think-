import { ObjectId } from "mongodb";

const ROLE_PERMISSIONS = Object.freeze({
  owner: new Set([
    "tenant:read",
    "tenant:update",
    "store:read",
    "store:update",
    "catalog:read",
    "catalog:write",
    "orders:read",
    "orders:manage",
    "settings:read",
    "settings:write",
    "integrations:manage",
    "media:manage",
    "data:export"
  ])
});

export class TenantAccessError extends Error {
  constructor(code = "tenant_access_denied", statusCode = 403) {
    super(code);
    this.name = "TenantAccessError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

function asObjectId(value) {
  if (value instanceof ObjectId) return value;
  if (typeof value !== "string" || !ObjectId.isValid(value)) {
    throw new TenantAccessError("tenant_not_found", 404);
  }
  return new ObjectId(value);
}

export function tenantScopedFilter(tenantId, criteria = {}) {
  const scopedTenantId = asObjectId(tenantId);
  if (!criteria || typeof criteria !== "object" || Array.isArray(criteria)) {
    throw new TypeError("Tenant query criteria must be an object");
  }
  if (Object.hasOwn(criteria, "tenantId")) {
    throw new TypeError("Tenant scope cannot be overridden by query criteria");
  }
  return { ...criteria, tenantId: scopedTenantId };
}

export function createTenantAccessService({ db }) {
  if (!db) throw new TypeError("Tenant access service requires a database");
  const memberships = db.collection("memberships");
  const tenants = db.collection("tenants");

  async function authorizeTenantAccess({ userId, tenantId, permission }) {
    const actorId = asObjectId(userId);
    const targetTenantId = asObjectId(tenantId);
    if (typeof permission !== "string" || !permission.includes(":")) {
      throw new TenantAccessError("invalid_tenant_permission", 400);
    }

    const [membership, tenant] = await Promise.all([
      memberships.findOne({ tenantId: targetTenantId, userId: actorId, status: "active" }),
      tenants.findOne({ _id: targetTenantId, status: { $ne: "deleted" } })
    ]);
    if (!membership || !tenant) throw new TenantAccessError("tenant_not_found", 404);

    const allowed = ROLE_PERMISSIONS[membership.role];
    if (!allowed || !allowed.has(permission)) throw new TenantAccessError();
    if (tenant.status !== "active" && permission !== "tenant:read") {
      throw new TenantAccessError("tenant_suspended", 423);
    }

    return Object.freeze({
      tenantId: targetTenantId,
      userId: actorId,
      role: membership.role,
      tenantStatus: tenant.status,
      permission
    });
  }

  return Object.freeze({ authorizeTenantAccess });
}
