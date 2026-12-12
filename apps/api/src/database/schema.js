const objectId = { bsonType: "objectId" };
const date = { bsonType: "date" };
const string = { bsonType: "string" };
const number = { bsonType: ["int", "long", "double", "decimal"] };
const bool = { bsonType: "bool" };

const tenantOwned = {
  bsonType: "object",
  required: ["tenantId", "createdAt", "updatedAt", "schemaVersion"],
  properties: {
    tenantId: objectId,
    createdAt: date,
    updatedAt: date,
    schemaVersion: { bsonType: "int", minimum: 1 }
  },
  additionalProperties: true
};

const definitions = {
  users: {
    required: ["emailNormalized", "status", "createdAt", "updatedAt", "schemaVersion"],
    properties: { emailNormalized: string, status: string, emailVerifiedAt: date, createdAt: date, updatedAt: date, schemaVersion: { bsonType: "int", minimum: 1 } }
  },
  sessions: {
    required: ["userId", "tokenHash", "expiresAt", "createdAt", "schemaVersion"],
    properties: { userId: objectId, tokenHash: string, expiresAt: date, revokedAt: date, createdAt: date, schemaVersion: { bsonType: "int", minimum: 1 } }
  },
  email_otps: {
    required: ["emailNormalized", "purpose", "otpHash", "expiresAt", "attempts", "resendAfter", "createdAt", "schemaVersion"],
    properties: {
      emailNormalized: string,
      purpose: string,
      otpHash: string,
      expiresAt: date,
      attempts: { bsonType: "int", minimum: 0 },
      resendAfter: date,
      consumedAt: date,
      createdAt: date,
      schemaVersion: { bsonType: "int", minimum: 1 }
    }
  },
  owner_mfa: {
    required: ["userId", "state", "encryptedSecret", "lastUsedStep", "createdAt", "updatedAt", "schemaVersion"],
    properties: {
      userId: objectId,
      state: string,
      encryptedSecret: {
        bsonType: "object",
        required: ["algorithm", "iv", "ciphertext", "authTag"],
        properties: { algorithm: string, iv: string, ciphertext: string, authTag: string }
      },
      pendingExpiresAt: date,
      enabledAt: date,
      lastUsedStep: number,
      createdAt: date,
      updatedAt: date,
      schemaVersion: { bsonType: "int", minimum: 1 }
    }
  },
  owner_sessions: {
    required: ["userId", "tokenHash", "expiresAt", "createdAt", "schemaVersion"],
    properties: { userId: objectId, tokenHash: string, expiresAt: date, revokedAt: date, createdAt: date, schemaVersion: { bsonType: "int", minimum: 1 } }
  },
  auth_rate_limits: {
    required: ["scope", "count", "windowEndsAt", "expiresAt", "createdAt", "schemaVersion"],
    properties: {
      scope: string,
      count: { bsonType: "int", minimum: 0 },
      windowEndsAt: date,
      expiresAt: date,
      createdAt: date,
      schemaVersion: { bsonType: "int", minimum: 1 }
    }
  },
  tenants: {
    required: ["slug", "status", "createdAt", "updatedAt", "schemaVersion"],
    properties: { slug: string, status: string, createdAt: date, updatedAt: date, schemaVersion: { bsonType: "int", minimum: 1 } }
  },
  memberships: {
    ...tenantOwned,
    required: [...tenantOwned.required, "userId", "role", "status"],
    properties: { ...tenantOwned.properties, userId: objectId, role: string, status: string }
  },
  stores: {
    ...tenantOwned,
    required: [...tenantOwned.required, "storeKey", "canonicalHost", "status"],
    properties: { ...tenantOwned.properties, storeKey: string, canonicalHost: string, status: string }
  },
  store_settings: tenantOwned,
  themes: {
    required: ["themeKey", "version", "category", "createdAt", "updatedAt", "schemaVersion"],
    properties: { themeKey: string, version: number, category: string, createdAt: date, updatedAt: date, schemaVersion: { bsonType: "int", minimum: 1 } }
  },
  theme_configs: tenantOwned,
  products: {
    ...tenantOwned,
    required: [...tenantOwned.required, "productKey", "title"],
    properties: { ...tenantOwned.properties, productKey: string, title: string, priceMinor: number, categoryId: objectId }
  },
  categories: {
    ...tenantOwned,
    required: [...tenantOwned.required, "categoryKey", "name"],
    properties: { ...tenantOwned.properties, categoryKey: string, name: string }
  },
  inventory: {
    ...tenantOwned,
    required: [...tenantOwned.required, "productId", "available", "reserved"],
    properties: { ...tenantOwned.properties, productId: objectId, available: number, reserved: number }
  },
  stock_movements: tenantOwned,
  customers: tenantOwned,
  orders: {
    ...tenantOwned,
    required: [...tenantOwned.required, "orderNumber", "status", "createdAt"],
    properties: { ...tenantOwned.properties, orderNumber: string, status: string, totalMinor: number }
  },
  subscriptions: {
    ...tenantOwned,
    properties: { ...tenantOwned.properties, renewedAt: date }
  },
  payment_records: {
    ...tenantOwned,
    required: [...tenantOwned.required, "paymentReference", "status"],
    properties: { ...tenantOwned.properties, paymentReference: string, status: string, amountMinor: number }
  },
  integrations: tenantOwned,
  sync_jobs: {
    ...tenantOwned,
    required: [...tenantOwned.required, "provider", "state", "idempotencyKey"],
    properties: { ...tenantOwned.properties, provider: string, state: string, idempotencyKey: string }
  },
  media_usage: {
    ...tenantOwned,
    required: [...tenantOwned.required, "usedBytes", "reservedBytes", "imageCount", "videoCount", "reservedImages", "reservedVideos"],
    properties: { ...tenantOwned.properties, usedBytes: number, reservedBytes: number, imageCount: { bsonType: "int", minimum: 0 }, videoCount: { bsonType: "int", minimum: 0 }, reservedImages: { bsonType: "int", minimum: 0 }, reservedVideos: { bsonType: "int", minimum: 0 }, alertLevel: { enum: ["normal", "dashboard", "warning", "strong_warning", "blocked"] } }
  },
  media_assets: {
    ...tenantOwned,
    required: [...tenantOwned.required, "objectKey", "mimeType", "kind", "fileName", "bytes", "originalBytes", "sha256", "status"],
    properties: {
      ...tenantOwned.properties,
      objectKey: string,
      derivedObjectKeys: { bsonType: "array", maxItems: 100, items: string },
      mimeType: string,
      kind: { enum: ["image", "video"] },
      fileName: string,
      bytes: number,
      originalBytes: number,
      sha256: string,
      status: { enum: ["active", "deleting", "deleted"] },
      durationSeconds: number
    }
  },
  audit_logs: {
    bsonType: "object",
    required: ["action", "createdAt", "schemaVersion"],
    properties: { tenantId: objectId, action: string, actorId: objectId, createdAt: date, schemaVersion: { bsonType: "int", minimum: 1 } },
    additionalProperties: true
  },
  outbox_events: {
    bsonType: "object",
    required: ["eventId", "eventType", "state", "createdAt", "schemaVersion"],
    properties: { tenantId: objectId, eventId: string, eventType: string, state: string, createdAt: date, schemaVersion: { bsonType: "int", minimum: 1 } },
    additionalProperties: true
  },
  background_jobs: {
    bsonType: "object",
    required: ["jobType", "state", "runAt", "createdAt", "schemaVersion"],
    properties: { tenantId: objectId, jobType: string, state: string, runAt: date, attempts: { bsonType: "int", minimum: 0 }, createdAt: date, schemaVersion: { bsonType: "int", minimum: 1 } },
    additionalProperties: true
  },
  retention_cases: {
    bsonType: "object",
    required: ["tenantId", "lifecycleKey", "state", "suspendedAt", "retentionEndsAt", "backupRetentionEndsAt", "legalHold", "collectionIndex", "createdAt", "updatedAt", "schemaVersion"],
    properties: {
      tenantId: objectId,
      lifecycleKey: string,
      state: string,
      suspendedAt: date,
      retentionEndsAt: date,
      backupRetentionEndsAt: date,
      legalHold: bool,
      legalHoldReasonCode: string,
      legalHoldMarkerPlacedAt: date,
      legalHoldMarkerReleasedAt: date,
      retainedMediaObjectKeys: { bsonType: "array", maxItems: 5000, uniqueItems: true, items: { bsonType: "string", minLength: 1, maxLength: 1024 } },
      retainedMediaObjectCount: { bsonType: "int", minimum: 0, maximum: 5000 },
      retainedMediaObjectsRetainedAt: date,
      retainedMediaObjectsPurgedAt: date,
      collectionIndex: { bsonType: "int", minimum: 0 },
      restoreGeneration: { bsonType: "int", minimum: 0 },
      mediaDeletionPending: {
        bsonType: "object",
        required: ["assetIds", "assets", "objectKeys", "idempotencyKey", "hasMore", "startedAt"],
        properties: {
          assetIds: { bsonType: "array", maxItems: 500, items: objectId },
          assets: { bsonType: "array", maxItems: 500, items: {
            bsonType: "object",
            required: ["id", "objectKey", "derivedObjectKeys"],
            properties: { id: string, objectKey: string, derivedObjectKeys: { bsonType: "array", maxItems: 100, items: string } },
            additionalProperties: false
          } },
          objectKeys: { bsonType: "array", maxItems: 1000, items: string },
          idempotencyKey: string,
          hasMore: bool,
          startedAt: date
        },
        additionalProperties: false
      },
      createdAt: date,
      updatedAt: date,
      schemaVersion: { bsonType: "int", minimum: 1 }
    },
    additionalProperties: true
  },
  runtime_locks: {
    bsonType: "object",
    required: ["_id", "state", "activeWrites", "createdAt", "updatedAt", "schemaVersion"],
    properties: {
      _id: string,
      state: string,
      activeWrites: { bsonType: "int", minimum: 0 },
      pauseToken: string,
      pausedAt: date,
      pauseLeaseUntil: date,
      ownerToken: string,
      leaseUntil: date,
      createdAt: date,
      updatedAt: date,
      schemaVersion: { bsonType: "int", minimum: 1 }
    },
    additionalProperties: true
  },
  backup_manifests: {
    bsonType: "object",
    required: ["provider", "backupRef", "databaseName", "tenantIdsIncluded", "collectionCounts", "indexNames", "collectionDigests", "state", "createdAt", "expiresAt", "schemaVersion"],
    properties: {
      provider: string,
      backupRef: string,
      databaseName: string,
      partitionKind: { enum: ["tenant", "platform"] },
      backupBatchId: string,
      tenantIdsIncluded: { bsonType: "array", minItems: 0, maxItems: 50000, items: objectId },
      collectionCounts: { bsonType: "object" },
      indexNames: { bsonType: "object" },
      collectionDigests: { bsonType: "object" },
      state: string,
      createdAt: date,
      expiresAt: date,
      verifiedAt: date,
      restoreVerifiedAt: date,
      deletionStartedAt: date,
      deletionLeaseToken: string,
      deletionLeaseUntil: date,
      deletedAt: date,
      legalHoldFence: number,
      legalHoldUpdatedAt: date,
      schemaVersion: { bsonType: "int", minimum: 1 }
    },
    additionalProperties: true
  }
};

const indexes = {
  users: [
    { key: { emailNormalized: 1 }, name: "uq_users_email_normalized", unique: true }
  ],
  sessions: [
    { key: { tokenHash: 1 }, name: "uq_sessions_token_hash", unique: true },
    { key: { expiresAt: 1 }, name: "ttl_sessions_expires_at", expireAfterSeconds: 0 },
    { key: { userId: 1, revokedAt: 1 }, name: "ix_sessions_user_revoked" }
  ],
  email_otps: [
    { key: { emailNormalized: 1, purpose: 1 }, name: "uq_email_otps_email_purpose", unique: true },
    { key: { expiresAt: 1 }, name: "ttl_email_otps_expires_at", expireAfterSeconds: 0 }
  ],
  owner_mfa: [
    { key: { userId: 1 }, name: "uq_owner_mfa_user", unique: true },
    { key: { pendingExpiresAt: 1 }, name: "ttl_owner_mfa_pending_expiry", expireAfterSeconds: 0, partialFilterExpression: { state: "pending" } }
  ],
  owner_sessions: [
    { key: { tokenHash: 1 }, name: "uq_owner_sessions_token_hash", unique: true },
    { key: { expiresAt: 1 }, name: "ttl_owner_sessions_expires_at", expireAfterSeconds: 0 },
    { key: { userId: 1, revokedAt: 1 }, name: "ix_owner_sessions_user_revoked" }
  ],
  auth_rate_limits: [
    { key: { expiresAt: 1 }, name: "ttl_auth_rate_limits_expires_at", expireAfterSeconds: 0 },
    { key: { scope: 1, windowEndsAt: 1 }, name: "ix_auth_rate_limits_scope_window" }
  ],
  tenants: [
    { key: { slug: 1 }, name: "uq_tenants_slug", unique: true },
    { key: { status: 1, createdAt: -1 }, name: "ix_tenants_status_created" }
  ],
  memberships: [
    { key: { tenantId: 1, userId: 1 }, name: "uq_memberships_tenant_user", unique: true },
    { key: { userId: 1, status: 1 }, name: "ix_memberships_user_status" }
  ],
  stores: [
    { key: { canonicalHost: 1 }, name: "uq_stores_canonical_host", unique: true },
    { key: { tenantId: 1, storeKey: 1 }, name: "uq_stores_tenant_key", unique: true },
    { key: { tenantId: 1, status: 1 }, name: "ix_stores_tenant_status" }
  ],
  store_settings: [{ key: { tenantId: 1 }, name: "uq_store_settings_tenant", unique: true }],
  themes: [{ key: { themeKey: 1, version: 1 }, name: "uq_themes_key_version", unique: true }],
  theme_configs: [{ key: { tenantId: 1, themeKey: 1 }, name: "uq_theme_configs_tenant_theme", unique: true }],
  products: [
    { key: { tenantId: 1, productKey: 1 }, name: "uq_products_tenant_key", unique: true },
    { key: { tenantId: 1, categoryId: 1 }, name: "ix_products_tenant_category" },
    { key: { tenantId: 1, status: 1, updatedAt: -1 }, name: "ix_products_tenant_status_updated" }
  ],
  categories: [
    { key: { tenantId: 1, categoryKey: 1 }, name: "uq_categories_tenant_key", unique: true },
    { key: { tenantId: 1, sortOrder: 1 }, name: "ix_categories_tenant_sort" }
  ],
  inventory: [{ key: { tenantId: 1, productId: 1 }, name: "uq_inventory_tenant_product", unique: true }],
  stock_movements: [
    { key: { tenantId: 1, referenceId: 1, createdAt: -1 }, name: "ix_stock_movements_reference" },
    { key: { tenantId: 1, productId: 1, createdAt: -1 }, name: "ix_stock_movements_product" }
  ],
  customers: [
    { key: { tenantId: 1, customerKey: 1 }, name: "uq_customers_tenant_key", unique: true },
    { key: { tenantId: 1, normalizedPhone: 1 }, name: "ix_customers_tenant_phone", sparse: true }
  ],
  orders: [
    { key: { tenantId: 1, orderNumber: 1 }, name: "uq_orders_tenant_number", unique: true },
    { key: { tenantId: 1, createdAt: -1 }, name: "ix_orders_tenant_created" },
    { key: { tenantId: 1, status: 1, createdAt: -1 }, name: "ix_orders_tenant_status_created" }
  ],
  subscriptions: [{ key: { tenantId: 1 }, name: "uq_subscriptions_tenant", unique: true }],
  payment_records: [
    { key: { tenantId: 1, paymentReference: 1 }, name: "uq_payment_reference_tenant", unique: true },
    { key: { status: 1, createdAt: 1 }, name: "ix_payment_status_created" }
  ],
  integrations: [{ key: { tenantId: 1, provider: 1 }, name: "uq_integrations_tenant_provider", unique: true }],
  sync_jobs: [
    { key: { tenantId: 1, idempotencyKey: 1 }, name: "uq_sync_jobs_tenant_idempotency", unique: true },
    { key: { state: 1, nextRunAt: 1 }, name: "ix_sync_jobs_state_next_run" }
  ],
  media_usage: [{ key: { tenantId: 1 }, name: "uq_media_usage_tenant", unique: true }],
  media_assets: [
    { key: { tenantId: 1, objectKey: 1 }, name: "uq_media_tenant_object", unique: true },
    { key: { tenantId: 1, createdAt: -1 }, name: "ix_media_tenant_created" }
  ],
  audit_logs: [
    { key: { tenantId: 1, createdAt: -1 }, name: "ix_audit_tenant_created" },
    { key: { actorId: 1, createdAt: -1 }, name: "ix_audit_actor_created" }
  ],
  outbox_events: [
    { key: { eventId: 1 }, name: "uq_outbox_event_id", unique: true },
    { key: { tenantId: 1, dedupeKey: 1 }, name: "uq_outbox_tenant_dedupe_key", unique: true, partialFilterExpression: { dedupeKey: { $type: "string" } } },
    { key: { state: 1, createdAt: 1 }, name: "ix_outbox_state_created" },
    { key: { state: 1, availableAt: 1, createdAt: 1 }, name: "ix_outbox_state_available_created" },
    { key: { state: 1, leaseUntil: 1 }, name: "ix_outbox_state_lease" }
  ],
  background_jobs: [
    { key: { state: 1, runAt: 1 }, name: "ix_background_jobs_state_runat" },
    { key: { state: 1, runAt: 1, createdAt: 1 }, name: "ix_background_jobs_claim" },
    { key: { state: 1, leaseUntil: 1 }, name: "ix_background_jobs_lease" },
    { key: { tenantId: 1, jobType: 1, idempotencyKey: 1 }, name: "uq_background_jobs_tenant_type_idempotency", unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } } },
    { key: { tenantId: 1, jobType: 1, createdAt: -1 }, name: "ix_background_jobs_tenant_type" }
  ],
  retention_cases: [
    { key: { tenantId: 1, lifecycleKey: 1 }, name: "uq_retention_tenant_lifecycle", unique: true },
    { key: { state: 1, retentionEndsAt: 1 }, name: "ix_retention_state_deadline" },
    { key: { tenantId: 1, legalHold: 1, state: 1 }, name: "ix_retention_tenant_hold_state" }
  ],
  runtime_locks: [
    { key: { leaseUntil: 1 }, name: "ix_runtime_locks_lease_until", sparse: true }
  ],
  backup_manifests: [
    { key: { provider: 1, backupRef: 1 }, name: "uq_backup_provider_reference", unique: true },
    { key: { state: 1, expiresAt: 1 }, name: "ix_backup_state_expiry" },
    { key: { state: 1, deletionLeaseUntil: 1 }, name: "ix_backup_deletion_lease" },
    { key: { tenantIdsIncluded: 1, state: 1 }, name: "ix_backup_tenant_hold_state" },
    { key: { databaseName: 1, createdAt: -1 }, name: "ix_backup_database_created" },
    { key: { backupBatchId: 1, state: 1 }, name: "ix_backup_batch_state" }
  ]
};

export const collectionNames = Object.freeze(Object.keys(definitions));

export async function ensureDatabaseSchema(db) {
  const existing = new Map(
    (await db.listCollections({}, { nameOnly: false }).toArray()).map((item) => [item.name, item])
  );
  let createdCollections = 0;

  for (const [name, schema] of Object.entries(definitions)) {
    const jsonSchema = {
      bsonType: "object",
      ...schema,
      ...(Array.isArray(schema.required) ? { required: [...new Set(schema.required)] } : {})
    };
    const validator = { $jsonSchema: jsonSchema };
    const current = existing.get(name);
    if (!current) {
      await db.createCollection(name, { validator, validationLevel: "strict", validationAction: "error" });
      createdCollections += 1;
      continue;
    }

    // Phase 3 never silently changes an existing collection's validator.
    // A future schema migration must explicitly handle any detected drift.
    if (JSON.stringify(current.options?.validator ?? null) !== JSON.stringify(validator)) {
      throw new Error(`Database schema drift detected for collection: ${name}`);
    }
  }

  // Migrate the original platform-global idempotency indexes to tenant-scoped
  // keys. These are the only legacy index shapes this phase is authorized to
  // replace; an unexpected shape fails closed rather than being dropped.
  const legacyIndexes = [
    {
      collectionName: "outbox_events",
      name: "uq_outbox_dedupe_key",
      key: { dedupeKey: 1 },
      partialFilterExpression: { dedupeKey: { $type: "string" } }
    },
    {
      collectionName: "background_jobs",
      name: "uq_background_jobs_type_idempotency",
      key: { jobType: 1, idempotencyKey: 1 },
      partialFilterExpression: { idempotencyKey: { $type: "string" } }
    }
  ];
  for (const legacy of legacyIndexes) {
    const collection = db.collection(legacy.collectionName);
    const current = (await collection.listIndexes().toArray()).find((index) => index.name === legacy.name);
    if (!current) continue;
    const sameKey = JSON.stringify(current.key) === JSON.stringify(legacy.key);
    const samePartial = JSON.stringify(current.partialFilterExpression ?? null) === JSON.stringify(legacy.partialFilterExpression);
    if (!sameKey || current.unique !== true || !samePartial) {
      throw new Error(`Database index drift detected for ${legacy.collectionName}.${legacy.name}`);
    }
    try {
      await collection.dropIndex(legacy.name);
    } catch (error) {
      if (error?.code !== 27 && error?.codeName !== "IndexNotFound") throw error;
    }
  }

  const canonical = (value) => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
    }
    return value;
  };
  let createdIndexes = 0;
  for (const [collectionName, specs] of Object.entries(indexes)) {
    const collection = db.collection(collectionName);
    const currentIndexes = await collection.listIndexes().toArray();
    const current = new Map(currentIndexes.map((index) => [index.name, index]));
    for (const spec of specs) {
      const existingIndex = current.get(spec.name);
      if (!existingIndex) continue;
      const sameKey = JSON.stringify(existingIndex.key) === JSON.stringify(spec.key);
      const options = ["unique", "sparse", "expireAfterSeconds", "partialFilterExpression"];
      const sameOptions = options.every((option) =>
        JSON.stringify(canonical(existingIndex[option] ?? null)) === JSON.stringify(canonical(spec[option] ?? null))
      );
      if (!sameKey || !sameOptions) {
        throw new Error(`Database index drift detected for ${collectionName}.${spec.name}`);
      }
    }
    const missing = specs.filter((spec) => !current.has(spec.name));
    if (missing.length) {
      await collection.createIndexes(missing);
      createdIndexes += missing.length;
    }
  }

  return { collections: collectionNames.length, createdCollections, createdIndexes };
}

export const indexDefinitions = indexes;
