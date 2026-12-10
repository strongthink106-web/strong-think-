import { ObjectId } from "mongodb";
import { createAuditService } from "../audit/service.js";

const ROLE_PERMISSIONS = Object.freeze({
  owner: new Set([
    "tenant:read", "tenant:update", "store:read", "store:update",
    "catalog:read", "catalog:write", "orders:read", "orders:manage",
    "customers:read", "customers:manage", "inventory:read", "inventory:manage",
    "settings:read", "settings:write", "integrations:read", "integrations:manage",
    "media:read", "media:manage", "analytics:read", "data:export"
  ])
});
const SUSPENDED_READ_PERMISSIONS = new Set(["tenant:read", "data:export"]);
const BLOCKED_QUERY_OPERATORS = new Set(["$where", "$function", "$accumulator"]);
const COLLECTION_PERMISSIONS = Object.freeze({
  stores: new Set(["store:read", "store:update", "data:export"]),
  store_settings: new Set(["settings:read", "settings:write", "data:export"]),
  theme_configs: new Set(["settings:read", "settings:write", "data:export"]),
  products: new Set(["catalog:read", "catalog:write", "data:export", "analytics:read"]),
  categories: new Set(["catalog:read", "catalog:write", "data:export", "analytics:read"]),
  inventory: new Set(["inventory:read", "inventory:manage", "data:export", "analytics:read"]),
  stock_movements: new Set(["inventory:read", "inventory:manage", "data:export", "analytics:read"]),
  orders: new Set(["orders:read", "orders:manage", "data:export", "analytics:read"]),
  customers: new Set(["customers:read", "customers:manage", "data:export"]),
  media_assets: new Set(["media:read", "media:manage", "data:export"]),
  integrations: new Set(["integrations:read", "integrations:manage"]),
  sync_jobs: new Set(["integrations:read", "integrations:manage"]),
  subscriptions: new Set(["tenant:read"]),
  payment_records: new Set(["tenant:read"])
});

const contexts = new WeakSet();

export class TenantAccessError extends Error {
  constructor(code = "tenant_access_denied", statusCode = 403) {
    super(code); this.name = "TenantAccessError"; this.code = code; this.statusCode = statusCode;
  }
}
function asObjectId(value) {
  if (value instanceof ObjectId) return value;
  if (typeof value !== "string" || !/^[a-f0-9]{24}$/i.test(value)) throw new TenantAccessError("tenant_not_found", 404);
  return new ObjectId(value);
}
function assertNoTenantScope(value, path = "filter") {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) { for (let i = 0; i < value.length; i += 1) assertNoTenantScope(value[i], path + "[" + i + "]"); return; }
  for (const [key, child] of Object.entries(value)) {
    if (BLOCKED_QUERY_OPERATORS.has(key)) throw new TypeError("Server-side query code is not allowed in tenant-scoped operations");
    if (key === "tenantId" || key.startsWith("tenantId.")) throw new TypeError("Tenant scope is server-controlled and cannot appear in " + path);
    assertNoTenantScope(child, path + "." + key);
  }
}
export function tenantScopedFilter(tenantId, criteria = {}) {
  const scopedTenantId = asObjectId(tenantId);
  if (!criteria || typeof criteria !== "object" || Array.isArray(criteria)) throw new TypeError("Tenant query criteria must be an object");
  assertNoTenantScope(criteria);
  return { ...criteria, tenantId: scopedTenantId };
}
function assertSafeUpdate(update) {
  if (!update || typeof update !== "object" || Array.isArray(update) || Object.keys(update).length === 0 ||
      Object.keys(update).some((operator) => !operator.startsWith("$"))) {
    throw new TypeError("Tenant-scoped writes require an operator update; replacements are not allowed");
  }
  assertNoTenantScope(update, "update");
  if (update.$rename && Object.values(update.$rename).some((target) =>
    typeof target === "string" && (target === "tenantId" || target.startsWith("tenantId.")))) {
    throw new TypeError("Tenant scope cannot be renamed");
  }
}
const BLOCKED_AGGREGATION_STAGES = new Set([
  "$lookup", "$unionWith", "$graphLookup", "$out", "$merge",
  "$search", "$searchMeta", "$vectorSearch", "$geoNear", "$changeStream",
  "$collStats", "$indexStats", "$planCacheStats", "$documents", "$currentOp",
  "$listSessions", "$listLocalSessions", "$where", "$function", "$accumulator"
]);
function assertSafePipeline(value) {
  if (!Array.isArray(value)) throw new TypeError("Tenant aggregation pipeline must be an array");
  const inspect = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { for (const child of node) inspect(child); return; }
    for (const [key, child] of Object.entries(node)) {
      if (key === "tenantId" || key.startsWith("tenantId.")) {
        throw new TypeError("Tenant scope is server-controlled and cannot appear in aggregation");
      }
      if (BLOCKED_AGGREGATION_STAGES.has(key)) {
        throw new TypeError("Aggregation stage is not allowed in tenant-scoped pipelines: " + key);
      }
      inspect(child);
    }
  };
  inspect(value);
}
function scopedCollection(collection, tenantId, canWrite) {
  const filter = (criteria) => tenantScopedFilter(tenantId, criteria ?? {});
  const assertWritable = () => {
    if (!canWrite) throw new TenantAccessError("tenant_write_permission_required", 403);
  };
  return Object.freeze({
    find: (criteria = {}, options = {}) => collection.find(filter(criteria), options),
    findOne: (criteria = {}, options = {}) => collection.findOne(filter(criteria), options),
    countDocuments: (criteria = {}, options = {}) => collection.countDocuments(filter(criteria), options),
    distinct: (field, criteria = {}, options = {}) => collection.distinct(field, filter(criteria), options),
    aggregate: (pipeline = [], options = {}) => {
      assertSafePipeline(pipeline);
      return collection.aggregate([{ $match: { tenantId } }, ...pipeline], options);
    },
    insertOne: (document, options = {}) => {
      assertWritable();
      if (!document || typeof document !== "object" || Array.isArray(document)) throw new TypeError("Tenant-scoped insert requires a document");
      assertNoTenantScope(document, "document");
      return collection.insertOne({ ...document, tenantId }, options);
    },
    insertMany: (documents, options = {}) => {
      assertWritable();
      if (!Array.isArray(documents) || documents.length === 0) throw new TypeError("Tenant-scoped insertMany requires documents");
      for (const document of documents) {
        if (!document || typeof document !== "object" || Array.isArray(document)) throw new TypeError("Tenant-scoped insert requires documents");
        assertNoTenantScope(document, "document");
      }
      return collection.insertMany(documents.map((document) => ({ ...document, tenantId })), options);
    },
    updateOne: (criteria, update, options = {}) => { assertWritable(); assertSafeUpdate(update); return collection.updateOne(filter(criteria), update, options); },
    updateMany: (criteria, update, options = {}) => { assertWritable(); assertSafeUpdate(update); return collection.updateMany(filter(criteria), update, options); },
    deleteOne: (criteria, options = {}) => { assertWritable(); return collection.deleteOne(filter(criteria), options); },
    deleteMany: (criteria, options = {}) => { assertWritable(); return collection.deleteMany(filter(criteria), options); }
  });
}

export function createTenantAccessService({ db, now = () => new Date() }) {
  if (!db) throw new TypeError("Tenant access service requires a database");
  const memberships = db.collection("memberships");
  const tenants = db.collection("tenants");
  const audit = createAuditService({ db, now });
  async function recordDeniedAccess({ actorId, targetTenantId, permission, reason }) {
    // A denial is never weakened by audit/outbox availability. Persist each
    // record independently so a failure in one collection does not suppress
    // the other security trail.
    try {
      await audit.append({
        actorType: "user",
        actorId,
        tenantId: targetTenantId,
        action: "tenant.access.denied",
        metadata: { permission, reason }
      });
    } catch {
      // The authorization decision remains denied even if audit storage fails.
    }
    try {
      await audit.recordEvent({
        eventType: "tenant.access.denied",
        actorId,
        tenantId: targetTenantId,
        payload: { permission, reason }
      });
    } catch {
      // The durable outbox is best-effort here; access remains denied.
    }
  }
  async function authorizeTenantAccess({ userId, tenantId, permission }) {
    const actorId = asObjectId(userId);
    const targetTenantId = asObjectId(tenantId);
    if (typeof permission !== "string" || !/^[a-z][a-z0-9_-]*:[a-z][a-z0-9_-]*$/.test(permission)) {
      throw new TenantAccessError("invalid_tenant_permission", 400);
    }
    const [membership, tenant] = await Promise.all([
      memberships.findOne({ tenantId: targetTenantId, userId: actorId, status: "active" }),
      tenants.findOne({ _id: targetTenantId, status: { $ne: "deleted" } })
    ]);
    if (!membership || !tenant) {
      if (tenant) await recordDeniedAccess({ actorId, targetTenantId, permission, reason: "active_membership_required" });
      throw new TenantAccessError("tenant_not_found", 404);
    }
    const allowed = typeof membership.role === "string" && Object.hasOwn(ROLE_PERMISSIONS, membership.role)
      ? ROLE_PERMISSIONS[membership.role] : null;
    if (!allowed || !allowed.has(permission)) {
      await recordDeniedAccess({ actorId, targetTenantId, permission, reason: "role_permission_denied" });
      throw new TenantAccessError();
    }
    if (tenant.status !== "active" && !SUSPENDED_READ_PERMISSIONS.has(permission)) {
      await recordDeniedAccess({ actorId, targetTenantId, permission, reason: "tenant_suspended" });
      throw new TenantAccessError("tenant_suspended", 423);
    }
    const context = Object.freeze({ tenantId: targetTenantId, userId: actorId, role: membership.role, tenantStatus: tenant.status, permission });
    contexts.add(context);
    return context;
  }
  function collectionForAccess(context, collectionName, requiredPermission) {
    if (!context || !contexts.has(context)) throw new TenantAccessError("tenant_access_context_required", 403);
    const allowedPermissions = typeof collectionName === "string" && Object.hasOwn(COLLECTION_PERMISSIONS, collectionName)
      ? COLLECTION_PERMISSIONS[collectionName] : null;
    if (!allowedPermissions) throw new TenantAccessError("tenant_collection_not_allowed", 403);
    if (!allowedPermissions.has(context.permission) ||
        (requiredPermission && context.permission !== requiredPermission)) {
      throw new TenantAccessError("tenant_permission_mismatch", 403);
    }
    const canWrite = !context.permission.endsWith(":read") && context.permission !== "data:export" && context.permission !== "tenant:read";
    return scopedCollection(db.collection(collectionName), context.tenantId, canWrite);
  }
  return Object.freeze({ authorizeTenantAccess, collectionForAccess });
}
