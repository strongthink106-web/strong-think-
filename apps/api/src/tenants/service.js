import { ObjectId } from "mongodb";
import { createTenantAccessService, tenantScopedFilter } from "../authorization/tenant-access.js";
import { createAuditService } from "../audit/service.js";

const ALLOWED_CATEGORIES = new Set([
  "fashion", "cosmetics", "electronics", "restaurant", "grocery",
  "jewellery", "footwear", "home", "perfume", "general"
]);
const RESERVED_SLUGS = new Set([
  "admin", "api", "app", "assets", "auth", "billing", "cdn", "dashboard",
  "help", "login", "mail", "media", "root", "security", "static", "store",
  "strongthink", "support", "www"
]);

export class TenantError extends Error {
  constructor(code, statusCode = 400) {
    super(code);
    this.name = "TenantError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

function normalizeName(value) {
  const name = String(value ?? "").trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 80) throw new TenantError("invalid_store_name");
  return name;
}

function validateSlug(value) {
  const slug = String(value ?? "").trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/.test(slug) || RESERVED_SLUGS.has(slug)) {
    throw new TenantError("invalid_or_reserved_store_slug");
  }
  return slug;
}

function validateBaseDomain(value) {
  const domain = String(value ?? "").trim().toLowerCase();
  if (!domain) throw new TenantError("platform_domain_not_configured", 503);
  let parsed;
  try { parsed = new URL("https://" + domain); }
  catch { throw new TenantError("platform_domain_not_configured", 503); }
  if (parsed.hostname !== domain || parsed.pathname !== "/" || parsed.port || domain.length > 220 || !domain.includes(".") || domain.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new TenantError("platform_domain_not_configured", 503);
  }
  return domain;
}

function toObjectId(value) {
  if (value instanceof ObjectId) return value;
  if (typeof value !== "string" || !ObjectId.isValid(value)) {
    throw new TenantError("invalid_account_session", 401);
  }
  return new ObjectId(value);
}

function tenantView(tenant, store) {
  return {
    id: String(tenant._id),
    name: tenant.name,
    slug: tenant.slug,
    category: tenant.category,
    status: tenant.status,
    store: store ? {
      id: String(store._id),
      host: store.canonicalHost,
      status: store.status
    } : null,
    createdAt: tenant.createdAt
  };
}

export function createTenantService({ db, platformBaseDomain, now = () => new Date() }) {
  if (!db) throw new TypeError("Tenant service requires a database");
  const tenants = db.collection("tenants");
  const memberships = db.collection("memberships");
  const stores = db.collection("stores");
  const settings = db.collection("store_settings");
  const audit = createAuditService({ db, now });
  const tenantAccess = createTenantAccessService({ db });

  async function createTenant({ ownerUserId, name, slug, category }) {
    const userId = toObjectId(ownerUserId);
    const normalizedName = normalizeName(name);
    const normalizedSlug = validateSlug(slug);
    if (!ALLOWED_CATEGORIES.has(category)) throw new TenantError("unsupported_store_category");
    const baseDomain = validateBaseDomain(platformBaseDomain);
    const tenantId = new ObjectId();
    const storeId = new ObjectId();
    const createdAt = now();
    const canonicalHost = normalizedSlug + "." + baseDomain;
    if (canonicalHost.length > 253) throw new TenantError("platform_domain_not_configured", 503);
    const tenant = {
      _id: tenantId,
      name: normalizedName,
      slug: normalizedSlug,
      category,
      status: "active",
      createdAt,
      updatedAt: createdAt,
      schemaVersion: 1
    };
    const membership = {
      tenantId,
      userId,
      role: "owner",
      status: "active",
      createdAt,
      updatedAt: createdAt,
      schemaVersion: 1
    };
    const store = {
      _id: storeId,
      tenantId,
      storeKey: "primary",
      canonicalHost,
      status: "provisioning",
      createdAt,
      updatedAt: createdAt,
      schemaVersion: 1
    };
    const storeSettings = {
      tenantId,
      locale: "en",
      currency: "BDT",
      timezone: "Asia/Dhaka",
      createdAt,
      updatedAt: createdAt,
      schemaVersion: 1
    };

    const session = db.client?.startSession?.();
    if (!session) throw new TenantError("database_transaction_unavailable", 503);
    try {
      await session.withTransaction(async () => {
        await tenants.insertOne(tenant, { session });
        await memberships.insertOne(membership, { session });
        await stores.insertOne(store, { session });
        await settings.insertOne(storeSettings, { session });
        await audit.append({
          actorType: "user",
          tenantId,
          actorId: userId,
          action: "tenant.created",
          metadata: { slug: normalizedSlug, category },
          session
        });
        await audit.recordEvent({
          eventType: "tenant.created",
          tenantId,
          actorId: userId,
          payload: { slug: normalizedSlug, category },
          dedupeKey: "tenant.created:" + String(tenantId),
          session
        });
      });
    } catch (error) {
      if (error?.code === 11000) throw new TenantError("store_slug_unavailable", 409);
      if (error instanceof TenantError) throw error;
      throw error;
    } finally {
      await session.endSession();
    }
    return tenantView(tenant, store);
  }

  async function listTenantsForUser(ownerUserId) {
    const userId = toObjectId(ownerUserId);
    const owned = await memberships.find({ userId, status: "active", role: "owner" }).toArray();
    if (!owned.length) return [];
    const tenantIds = owned.map((membership) => membership.tenantId);
    const [tenantRows, storeRows] = await Promise.all([
      tenants.find({ _id: { $in: tenantIds }, status: { $ne: "deleted" } }).toArray(),
      stores.find({ tenantId: { $in: tenantIds } }).toArray()
    ]);
    const storeByTenant = new Map(storeRows.map((store) => [String(store.tenantId), store]));
    return tenantRows.map((tenant) => tenantView(tenant, storeByTenant.get(String(tenant._id))));
  }

  async function getTenantForUser({ ownerUserId, tenantId: requestedTenantId }) {
    const access = await tenantAccess.authorizeTenantAccess({
      userId: ownerUserId,
      tenantId: requestedTenantId,
      permission: "tenant:read"
    });
    const tenant = await tenants.findOne({ _id: access.tenantId, status: { $ne: "deleted" } });
    if (!tenant) return null;
    const store = await stores.findOne(tenantScopedFilter(access.tenantId));
    return tenantView(tenant, store);
  }

  // Resolve only a canonical platform hostname that exists in the server-owned
  // store registry. This helper never reads X-Forwarded-Host; callers must use
  // the request Host value accepted by the trusted edge/proxy boundary.
  async function resolveActiveStoreByHostname(hostname) {
    if (typeof hostname !== "string") return null;
    let baseDomain;
    try { baseDomain = validateBaseDomain(platformBaseDomain); }
    catch { return null; }

    const normalizedHostname = hostname.trim().toLowerCase().replace(/\.$/, "");
    const suffix = "." + baseDomain;
    if (!normalizedHostname || normalizedHostname.length > 253 ||
        normalizedHostname.includes(":") || normalizedHostname.includes("/") ||
        normalizedHostname.includes("@") || normalizedHostname.includes(",") ||
        !normalizedHostname.endsWith(suffix)) return null;

    const slug = normalizedHostname.slice(0, -suffix.length);
    try { validateSlug(slug); }
    catch { return null; }

    const store = await stores.findOne({ canonicalHost: normalizedHostname, status: "active" });
    if (!store) return null;
    const tenant = await tenants.findOne({ _id: store.tenantId, status: "active" });
    if (!tenant) return null;
    return tenantView(tenant, store);
  }

  return Object.freeze({ createTenant, listTenantsForUser, getTenantForUser, resolveActiveStoreByHostname });
}
