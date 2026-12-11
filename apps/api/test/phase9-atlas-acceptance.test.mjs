import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { MongoClient, ObjectId } from "mongodb";
import { ensureDatabaseSchema } from "../src/database/schema.js";
import { createRetentionService } from "../src/retention/service.js";
import { createBackupService } from "../src/backup/service.js";

const uri = process.env.MONGODB_TEST_URI;
const DAY = 24 * 60 * 60 * 1000;

test("Phase 9 Atlas acceptance: retention, legal hold, resumable purge, isolation, tombstone reconciliation and backup lifecycle", {
  skip: uri ? false : "Deferred: requires a disposable MongoDB Atlas test secret; local and CI mock-provider coverage remains enabled."
}, async () => {
  const suffix = randomUUID().replaceAll("-", "");
  const databaseName = "p9_" + suffix.slice(0, 32);
  const client = new MongoClient(uri, {
    appName: "strong-think-phase9-retention-acceptance",
    serverSelectionTimeoutMS: 10_000,
    retryWrites: true
  });
  const now = new Date("2026-12-10T12:00:00.000Z");
  const db = client.db(databaseName);
  const tombstones = new Map();
  const legalHoldMarkers = new Map();
  const deletedMediaKeys = [];
  const permanentlyDeletedMediaKeys = [];
  let mediaDeleteMode = "success";
  let backupDeleteCalls = 0;
  let failBackupDeleteOnce = true;
  let holdRaceChecked = false;

  const tombstoneStore = {
    async write(entry) {
      const committedCase = await db.collection("retention_cases").findOne({ tenantId: new ObjectId(entry.tenantId), lifecycleKey: entry.lifecycleKey });
      const committedTenant = await db.collection("tenants").findOne({ _id: new ObjectId(entry.tenantId) });
      assert.equal(committedCase?.state, "finalizing", "R2 tombstone must only be written after MongoDB finalization intent commits");
      assert.equal(committedTenant?.status, "suspended", "tenant must remain suspended until tombstone confirmation");
      const existing = tombstones.get(entry.tenantId);
      if (existing && existing.lifecycleKey !== entry.lifecycleKey) {
        throw new Error("tombstone_conflict");
      }
      const retainedMediaObjectKeys = [...new Set([
        ...(existing?.retainedMediaObjectKeys ?? []),
        ...(entry.retainedMediaObjectKeys ?? [])
      ])];
      const backupRetentionEndsAt = new Date(Math.max(
        existing?.backupRetentionEndsAt?.getTime?.() ?? 0,
        entry.backupRetentionEndsAt.getTime()
      ));
      if (!existing || entry.deletedAt.getTime() >= existing.deletedAt.getTime()) {
        tombstones.set(entry.tenantId, {
          ...structuredClone(entry),
          backupRetentionEndsAt,
          retainedMediaObjectKeys
        });
      } else {
        tombstones.set(entry.tenantId, {
          ...existing,
          backupRetentionEndsAt,
          retainedMediaObjectKeys
        });
      }
      return { recorded: true };
    },
    async list() {
      return [...tombstones.values()].map((entry) => structuredClone(entry));
    },
    async remove({ tenantId, lifecycleKey }) {
      const existing = tombstones.get(tenantId);
      if (!existing || existing.lifecycleKey !== lifecycleKey) return { alreadyAbsent: true };
      tombstones.delete(tenantId);
      return { deleted: true };
    },
    async writeLegalHold(entry) {
      legalHoldMarkers.set(entry.tenantId, { ...structuredClone(entry), state: "active" });
      return { recorded: true };
    },
    async listLegalHolds() {
      return [...legalHoldMarkers.values()].filter((entry) => entry.state === "active").map((entry) => structuredClone(entry));
    },
    async listLegalHoldMarkers() {
      return [...legalHoldMarkers.values()].map((entry) => structuredClone(entry));
    },
    async removeLegalHold({ tenantId, lifecycleKey, releasedAt = now }) {
      const existing = legalHoldMarkers.get(tenantId);
      if (!existing || existing.lifecycleKey !== lifecycleKey) return { alreadyAbsent: true };
      legalHoldMarkers.set(tenantId, { ...existing, state: "released", releasedAt });
      return { released: true };
    },
    async deleteLegalHoldMarker({ tenantId, lifecycleKey }) {
      const existing = legalHoldMarkers.get(tenantId);
      if (!existing || existing.lifecycleKey !== lifecycleKey) return { alreadyAbsent: true };
      legalHoldMarkers.delete(tenantId);
      return { deleted: true };
    }
  };

  const retention = createRetentionService({
    db,
    now: () => now,
    batchSize: 1,
    tombstoneStore,
    deleteMediaObjects: async ({ objectKeys, idempotencyKey, permanently = false }) => {
      assert.ok(idempotencyKey);
      if (mediaDeleteMode === "fail") return { deletedObjectKeys: [] };
      if (permanently) {
        permanentlyDeletedMediaKeys.push(...objectKeys);
        return { deletedObjectKeys: [...objectKeys] };
      }
      deletedMediaKeys.push(...objectKeys);
      return { deletedObjectKeys: [...objectKeys], retainedObjectKeys: [...objectKeys] };
    }
  });

  async function seedTenant(label, expiry) {
    const tenantId = new ObjectId();
    await db.collection("tenants").insertOne({
      _id: tenantId,
      slug: "phase9-" + label + "-" + suffix.slice(0, 8),
      status: "active",
      createdAt: now,
      updatedAt: now,
      schemaVersion: 1
    });
    await db.collection("subscriptions").insertOne({
      tenantId,
      plan: "standard",
      status: "expired",
      expiresAt: expiry,
      createdAt: now,
      updatedAt: now,
      schemaVersion: 1
    });
    return tenantId;
  }

  async function seedTenantOwnedData(tenantId, label) {
    const base = { tenantId, createdAt: now, updatedAt: now, schemaVersion: 1 };
    const docs = {
      products: { ...base, productKey: label + "-product", title: "Probe product", priceMinor: 100 },
      categories: { ...base, categoryKey: label + "-category", name: "Probe category" },
      inventory: { ...base, productId: new ObjectId(), available: 1, reserved: 0 },
      stock_movements: { ...base, movementType: "adjustment", quantity: 1 },
      orders: { ...base, orderNumber: label + "-order", status: "new", totalMinor: 100 },
      customers: { ...base, customerKey: label + "-customer" },
      integrations: { ...base, provider: "test-provider", state: "connected" },
      sync_jobs: { ...base, provider: "test-provider", state: "pending", idempotencyKey: label + "-sync" },
      theme_configs: { ...base, themeKey: "test-theme", config: {} },
      store_settings: { ...base, settingsKey: "default" },
      stores: { ...base, storeKey: "primary", canonicalHost: label + ".phase9.invalid", status: "active" },
      memberships: { ...base, userId: new ObjectId(), role: "owner", status: "active" },
      media_assets: { ...base, objectKey: "media/" + label + "/original.jpg", derivedObjectKeys: ["media/" + label + "/thumb.jpg"], mimeType: "image/jpeg", bytes: 1234 },
      outbox_events: { tenantId, eventId: randomUUID(), eventType: "probe.created", state: "pending", createdAt: now, schemaVersion: 1 },
      background_jobs: { tenantId, jobType: "probe.cleanup", state: "pending", runAt: now, createdAt: now, schemaVersion: 1 },
      audit_logs: { tenantId, action: "probe.created", createdAt: now, schemaVersion: 1 }
    };
    for (const [name, document] of Object.entries(docs)) {
      await db.collection(name).insertOne(document);
    }
    await db.collection("payment_records").insertMany([
      {
        ...base, paymentReference: label + "-retain", status: "approved", amountMinor: 80000,
        currency: "BDT", plan: "standard", payerEmail: "private@example.invalid",
        customerPhone: "+8801700000000", legalRetentionRequired: true,
        legalRetentionReasonCode: "accounting_required"
      },
      {
        ...base, paymentReference: label + "-delete", status: "rejected", amountMinor: 80000,
        payerEmail: "remove@example.invalid", legalRetentionRequired: false
      }
    ]);
  }

  try {
    await client.connect();
    await ensureDatabaseSchema(db);

    const expiry = new Date(now.getTime() - 7 * DAY);
    const tenantA = await seedTenant("primary", expiry);
    const tenantB = await seedTenant("other", expiry);
    await seedTenantOwnedData(tenantA, "primary");
    await seedTenantOwnedData(tenantB, "other");
    await db.collection("media_assets").updateOne(
      { tenantId: tenantB },
      { $set: { objectKey: "media/primary/original.jpg" } }
    );

    const lifecycleKey = "phase9-retention-" + suffix.slice(0, 20);
    const graceEndsAt = new Date(expiry.getTime() + 7 * DAY);
    await assert.rejects(
      retention.createSuspensionCase({
        tenantId: tenantA, lifecycleKey, graceEndsAt, at: new Date(graceEndsAt.getTime() - 1)
      }),
      /tenant_grace_period_not_finished/
    );
    await assert.rejects(
      retention.createSuspensionCase({
        tenantId: tenantA, lifecycleKey, graceEndsAt: new Date(graceEndsAt.getTime() - 1), at: graceEndsAt
      }),
      /tenant_grace_boundary_mismatch/
    );

    const started = await retention.createSuspensionCase({ tenantId: tenantA, lifecycleKey, graceEndsAt, at: graceEndsAt });
    assert.equal(started.state, "retaining");
    assert.equal(started.duplicate, false);
    assert.equal(started.retentionEndsAt.getTime(), graceEndsAt.getTime() + 30 * DAY);
    assert.equal((await retention.createSuspensionCase({ tenantId: tenantA, lifecycleKey, graceEndsAt, at: graceEndsAt })).duplicate, true);
    assert.equal((await db.collection("tenants").findOne({ _id: tenantA })).status, "suspended");

    await retention.placeLegalHold({ tenantId: tenantA, lifecycleKey, held: true, reasonCode: "dispute-hold", at: now });
    await assert.rejects(
      retention.purgeBatch({ tenantId: tenantA, lifecycleKey, at: started.retentionEndsAt }),
      /legal_hold_blocks_deletion/
    );
    await retention.placeLegalHold({ tenantId: tenantA, lifecycleKey, held: false, reasonCode: "dispute-resolved", at: now });
    await assert.rejects(
      retention.purgeBatch({ tenantId: tenantA, lifecycleKey, at: new Date(started.retentionEndsAt.getTime() - 1) }),
      /tenant_retention_period_active/
    );

    const cancelTenant = await seedTenant("renewal", expiry);
    const cancelKey = "phase9-renewal-" + suffix.slice(0, 20);
    const cancelCase = await retention.createSuspensionCase({
      tenantId: cancelTenant,
      lifecycleKey: cancelKey,
      graceEndsAt,
      at: graceEndsAt
    });
    await assert.rejects(
      retention.cancelForRenewal({ tenantId: cancelTenant, lifecycleKey: cancelKey, renewalSubscriptionId: new ObjectId(), reasonCode: "renewal-paid", at: now }),
      /verified_renewal_subscription_required/
    );
    const expiredSubscription = await db.collection("subscriptions").findOne({ tenantId: cancelTenant });
    const renewalSubscriptionId = expiredSubscription._id;
    await db.collection("subscriptions").updateOne(
      { _id: renewalSubscriptionId, tenantId: cancelTenant },
      { $set: {
        status: "active",
        expiresAt: new Date(now.getTime() + 30 * DAY),
        renewedAt: now,
        updatedAt: now
      } }
    );
    assert.equal((await retention.cancelForRenewal({
      tenantId: cancelTenant,
      lifecycleKey: cancelKey,
      renewalSubscriptionId,
      reasonCode: "renewal-paid",
      at: now
    })).state, "cancelled");
    assert.equal((await db.collection("tenants").findOne({ _id: cancelTenant })).status, "active");
    assert.equal(await db.collection("audit_logs").countDocuments({ tenantId: cancelTenant, action: "tenant.retention.cancelled" }), 1);
    await assert.rejects(
      retention.cancelForRenewal({ tenantId: cancelTenant, lifecycleKey: cancelKey, renewalSubscriptionId, reasonCode: "duplicate", at: now }),
      /retention_case_not_cancellable/
    );
    await assert.rejects(
      retention.cancelForRenewal({ tenantId: cancelTenant, lifecycleKey: cancelKey, renewalSubscriptionId, reasonCode: "too-late", at: cancelCase.retentionEndsAt }),
      /retention_case_not_cancellable/
    );

    const purgeAt = new Date(started.retentionEndsAt.getTime() + 2 * DAY);
    const firstBatch = await retention.purgeBatch({ tenantId: tenantA, lifecycleKey, at: purgeAt });
    assert.equal(firstBatch.collection, "products");
    await retention.placeLegalHold({ tenantId: tenantA, lifecycleKey, held: true, reasonCode: "mid-purge-hold", at: purgeAt });
    await assert.rejects(
      retention.purgeBatch({ tenantId: tenantA, lifecycleKey, at: purgeAt }),
      /legal_hold_blocks_deletion/
    );
    await retention.placeLegalHold({ tenantId: tenantA, lifecycleKey, held: false, reasonCode: "mid-purge-release", at: purgeAt });

    const mediaIndex = retention.purgeCollections.indexOf("media_assets");
    let batches = 1;
    let preMediaBatches = 0;
    while ((await db.collection("retention_cases").findOne({ tenantId: tenantA, lifecycleKey })).collectionIndex < mediaIndex && preMediaBatches < 100) {
      await retention.purgeBatch({ tenantId: tenantA, lifecycleKey, at: purgeAt });
      batches += 1;
      preMediaBatches += 1;
    }
    assert.ok(preMediaBatches < 100, "purge cursor must advance to media within bounded batches");
    mediaDeleteMode = "fail";
    await assert.rejects(
      retention.purgeBatch({ tenantId: tenantA, lifecycleKey, at: purgeAt }),
      /media_deletion_incomplete/
    );
    assert.equal(await db.collection("media_assets").countDocuments({ tenantId: tenantA }), 1);
    const mediaPendingCase = await db.collection("retention_cases").findOne({ tenantId: tenantA, lifecycleKey });
    assert.ok(mediaPendingCase.mediaDeletionPending, "media deletion intent must commit before R2 deletion begins");
    await assert.rejects(
      retention.placeLegalHold({ tenantId: tenantA, lifecycleKey, held: true, reasonCode: "media-race-hold", at: purgeAt }),
      /media_deletion_in_progress_legal_hold_rejected/
    );
    assert.equal((await db.collection("retention_cases").findOne({ tenantId: tenantA, lifecycleKey })).legalHold, false);
    batches += 1;
    mediaDeleteMode = "success";

    let completed = false;
    while (!completed && batches < 200) {
      const result = await retention.purgeBatch({ tenantId: tenantA, lifecycleKey, at: purgeAt });
      completed = result.completed === true;
      batches += 1;
    }
    assert.equal(completed, true, "purge must finish through bounded resumable batches");
    assert.ok(batches > 18, "batch size 1 should exercise cursor progression");
    assert.equal((await db.collection("tenants").findOne({ _id: tenantA })).status, "deleted");
    assert.equal((await db.collection("products").countDocuments({ tenantId: tenantA })), 0);
    assert.equal((await db.collection("orders").countDocuments({ tenantId: tenantA })), 0);
    assert.equal((await db.collection("customers").countDocuments({ tenantId: tenantA })), 0);
    assert.equal((await db.collection("media_assets").countDocuments({ tenantId: tenantA })), 0);
    for (const name of [
      "products", "categories", "inventory", "stock_movements", "orders", "customers",
      "integrations", "sync_jobs", "theme_configs", "store_settings", "stores", "memberships",
      "media_assets", "outbox_events", "background_jobs", "audit_logs"
    ]) {
      assert.equal(await db.collection(name).countDocuments({ tenantId: tenantB }), 1, "tenant B must remain intact in " + name);
    }
    assert.equal(await db.collection("payment_records").countDocuments({ tenantId: tenantB }), 2);
    assert.deepEqual(new Set(deletedMediaKeys), new Set(["media/primary/original.jpg", "media/primary/thumb.jpg"]));

    const retainedPayment = await db.collection("payment_records").findOne({ tenantId: tenantA, paymentReference: "primary-retain" });
    assert.ok(retainedPayment);
    assert.equal(retainedPayment.legalRetentionRequired, true);
    assert.equal(retainedPayment.accountingSanitizedAt instanceof Date, true);
    assert.equal("payerEmail" in retainedPayment, false);
    assert.equal("customerPhone" in retainedPayment, false);
    assert.equal(await db.collection("payment_records").countDocuments({ tenantId: tenantA, paymentReference: "primary-delete" }), 0);
    assert.ok(await db.collection("audit_logs").countDocuments({ tenantId: tenantA, action: "tenant.retention.completed" }));
    assert.equal(tombstones.get(String(tenantA)).backupRetentionEndsAt.getTime(), purgeAt.getTime() + 30 * DAY);
    assert.equal(await db.collection("background_jobs").countDocuments({ tenantId: tenantA, jobType: "probe.cleanup" }), 0);
    assert.equal(await db.collection("outbox_events").countDocuments({ tenantId: tenantA, eventType: "tenant.retention.completed" }), 1);
    const firstCompletedCase = await db.collection("retention_cases").findOne({ tenantId: tenantA, lifecycleKey });
    assert.equal(firstCompletedCase.retainedMediaObjectKeys, undefined, "media object keys must be removed from primary DB after tombstone persistence");
    assert.equal(firstCompletedCase.retainedMediaObjectCount, 2);
    assert.ok(firstCompletedCase.retainedMediaObjectsRetainedAt instanceof Date);
    assert.equal(firstCompletedCase.state, "deleted");
    assert.equal(firstCompletedCase.restoreGeneration, 0);
    assert.equal((await db.collection("outbox_events").findOne({
      tenantId: tenantA, eventType: "tenant.retention.completed"
    })).dedupeKey, "retention-complete:" + createHash("sha256").update(lifecycleKey).digest("hex") + ":0");
    const duplicatePurge = await retention.purgeBatch({ tenantId: tenantA, lifecycleKey, at: purgeAt });
    assert.equal(duplicatePurge.completed, true);
    assert.equal(duplicatePurge.duplicate, true, "duplicate worker delivery after completion must be idempotent");

    // A backup restore can resurrect stale tenant rows. The external tombstone must force a second purge.
    await db.collection("tenants").updateOne({ _id: tenantA }, { $set: { status: "active" } });
    await db.collection("products").insertOne({
      tenantId: tenantA, productKey: "restored-stale", title: "Must be purged",
      createdAt: now, updatedAt: now, schemaVersion: 1
    });
    await assert.rejects(
      retention.purgeBatch({ tenantId: tenantA, lifecycleKey, at: new Date(purgeAt.getTime() + 1) }),
      /restore_reconciliation_required/
    );
    const reconciliation = await retention.reconcileRestoredTenants({ at: new Date(purgeAt.getTime() + 1), maxBatchesPerTenant: 200 });
    assert.equal(reconciliation.reconciled, 1);
    assert.equal((await db.collection("tenants").findOne({ _id: tenantA })).status, "deleted");
    assert.equal(await db.collection("products").countDocuments({ tenantId: tenantA }), 0);
    const reconciledCase = await db.collection("retention_cases").findOne({ tenantId: tenantA, lifecycleKey });
    assert.equal(reconciledCase.restoreGeneration, 1);
    assert.equal(await db.collection("outbox_events").countDocuments({ tenantId: tenantA, eventType: "tenant.retention.completed" }), 2);
    const restoreCompletionEvent = await db.collection("outbox_events").findOne({
      tenantId: tenantA, eventType: "tenant.retention.completed", dedupeKey: "retention-complete:" + createHash("sha256").update(lifecycleKey).digest("hex") + ":1"
    });
    assert.ok(restoreCompletionEvent);
    const repeatReconciliation = await retention.reconcileRestoredTenants({ at: new Date(purgeAt.getTime() + 2), maxBatchesPerTenant: 200 });
    assert.ok(repeatReconciliation.alreadyConsistent >= 1, "retention completion outbox events must not trigger endless purge reconciliation");
    assert.equal(await db.collection("outbox_events").countDocuments({ tenantId: tenantA, eventType: "tenant.retention.completed" }), 2,
      "repeated reconciliation must not emit duplicate completion events");

    // Backup manifest lifecycle uses real Atlas collections and transaction-capable DB,
    // while provider verification/deletion are explicit test adapters.
    const heldTenant = await seedTenant("held-backup", expiry);
    const heldLifecycle = "phase9-backup-hold-" + suffix.slice(0, 16);
    await retention.createSuspensionCase({ tenantId: heldTenant, lifecycleKey: heldLifecycle, graceEndsAt, at: graceEndsAt });
    await retention.placeLegalHold({ tenantId: heldTenant, lifecycleKey: heldLifecycle, held: true, reasonCode: "legal-hold", at: now });
    const heldTenantRow = await db.collection("tenants").findOne({ _id: heldTenant });
    tombstones.set(String(heldTenant), {
      tenantId: String(heldTenant),
      tenantSlug: heldTenantRow.slug,
      lifecycleKey: heldLifecycle,
      deletedAt: now,
      backupRetentionEndsAt: new Date(now.getTime() + 60 * DAY)
    });
    await db.collection("tenants").updateOne({ _id: heldTenant }, { $set: { status: "active" } });
    await db.collection("retention_cases").updateOne(
      { tenantId: heldTenant, lifecycleKey: heldLifecycle },
      { $set: { legalHold: false, legalHoldReasonCode: "stale-backup-state" } }
    );
    const heldRestore = await retention.reconcileRestoredTenants({ at: new Date(now.getTime() + 1), maxBatchesPerTenant: 200 });
    assert.ok(heldRestore.pending.some((item) => item.tenantId === String(heldTenant) && item.reason === "legal_hold"));
    assert.equal((await db.collection("tenants").findOne({ _id: heldTenant })).status, "suspended");
    assert.equal((await db.collection("retention_cases").findOne({ tenantId: heldTenant, lifecycleKey: heldLifecycle })).legalHold, true,
      "restore reconciliation must never clear a legal hold");

    const backupRef = "phase9-backup-" + suffix;
    const checksum = "a".repeat(64);
    const expiresAt = new Date(now.getTime() + 30 * DAY);
    const backupRetentionElapsedAt = new Date(purgeAt.getTime() + 30 * DAY + 2);
    const lateHoldAt = new Date(backupRetentionElapsedAt.getTime() + 1);
    const lateHoldReleaseAt = new Date(backupRetentionElapsedAt.getTime() + 2);
    const lateHoldRaceAt = new Date(backupRetentionElapsedAt.getTime() + 5 * 60 * 1000 + 2);
    const backup = createBackupService({
      db,
      now: () => now,
      listLegalHolds: tombstoneStore.listLegalHolds,
      verifyBackup: async () => ({ exists: true, checksum }),
      verifyRestore: async ({ backupRef: source, targetDatabaseName, expectedCollectionDigests }) => {
        assert.equal(expectedCollectionDigests.tenants, "c".repeat(64));
        return {
          passed: true,
          sourceBackupRef: source,
          targetDatabaseName,
          collectionCount: 2,
          integrityDigest: "b".repeat(64)
        };
      },
      deleteProviderBackup: async () => {
        backupDeleteCalls += 1;
        if (!holdRaceChecked) {
          holdRaceChecked = true;
          await assert.rejects(
            retention.placeLegalHold({ tenantId: heldTenant, lifecycleKey: heldLifecycle, held: true, reasonCode: "late-hold-race", at: lateHoldRaceAt }),
            /backup_deletion_in_progress_legal_hold_rejected/
          );
        }
        if (failBackupDeleteOnce) {
          failBackupDeleteOnce = false;
          throw new Error("simulated_provider_delete_failure");
        }
        return { deleted: true, alreadyAbsent: false };
      }
    });
    const registered = await backup.register({
      provider: "logical-archive",
      backupRef,
      databaseName,
      tenantIdsIncluded: [tenantA, heldTenant],
      partitionKind: "tenant",
      backupBatchId: "batch-" + suffix.slice(0, 24),
      collectionCounts: { tenants: 3 },
      indexNames: { tenants: ["_id_", "uq_tenants_slug"] },
      collectionDigests: { tenants: "c".repeat(64) },
      createdAt: now,
      expiresAt
    });
    assert.equal(registered.duplicate, false);
    assert.equal((await backup.register({
      provider: "logical-archive",
      backupRef,
      databaseName,
      tenantIdsIncluded: [tenantA, heldTenant],
      partitionKind: "tenant",
      backupBatchId: "batch-" + suffix.slice(0, 24),
      collectionCounts: { tenants: 3 },
      indexNames: { tenants: ["_id_", "uq_tenants_slug"] },
      collectionDigests: { tenants: "c".repeat(64) },
      createdAt: now,
      expiresAt
    })).duplicate, true);
    await assert.rejects(backup.register({
      provider: "logical-archive",
      backupRef: "phase9-too-long-" + suffix,
      databaseName,
      tenantIdsIncluded: [tenantA, tenantA],
      createdAt: now,
      expiresAt
    }), /must not contain duplicates/);
    const platformOnlyBackup = await backup.register({
      provider: "logical-archive",
      backupRef: "phase9-platform-only-" + suffix,
      databaseName,
      tenantIdsIncluded: [],
      partitionKind: "platform",
      backupBatchId: "batch-" + suffix.slice(0, 24),
      collectionCounts: { tenants: 0 },
      indexNames: { tenants: ["_id_"] },
      collectionDigests: { tenants: "e".repeat(64) },
      createdAt: now,
      expiresAt
    });
    assert.equal(platformOnlyBackup.duplicate, false, "a new platform with no customers still needs a system backup");
    assert.equal((await db.collection("backup_manifests").findOne({ backupRef: "phase9-platform-only-" + suffix })).tenantIdsIncluded.length, 0);
    assert.equal((await backup.confirmProviderBackup({ backupRef, checksum })).state, "provider_confirmed");
    assert.equal((await backup.confirmProviderBackup({ backupRef, checksum })).duplicate, true);
    const restoreCheckId = "phase9-restore-check-" + suffix.slice(0, 16);
    const isolatedDatabaseName = "phase9_restore_" + suffix.slice(0, 16);
    assert.equal((await backup.recordRestoreVerification({ backupRef, restoreCheckId, isolatedDatabaseName })).state, "restore_verified");
    assert.equal((await backup.recordRestoreVerification({ backupRef, restoreCheckId, isolatedDatabaseName })).duplicate, true);
    await assert.rejects(
      backup.markExpiryEligible({ backupRef, at: expiresAt }),
      /legal_hold_marker_reconciliation_required/
    );
    await retention.placeLegalHold({ tenantId: heldTenant, lifecycleKey: heldLifecycle, held: false, reasonCode: "hold-released", at: expiresAt });
    await assert.rejects(
      backup.markExpiryEligible({ backupRef, at: expiresAt }),
      /backup_retention_window_active/
    );
    assert.equal((await backup.markExpiryEligible({ backupRef, at: backupRetentionElapsedAt })).state, "expiry_eligible");
    assert.equal((await backup.markExpiryEligible({ backupRef, at: backupRetentionElapsedAt })).duplicate, true);
    await retention.placeLegalHold({ tenantId: heldTenant, lifecycleKey: heldLifecycle, held: true, reasonCode: "late-hold", at: lateHoldAt });
    await assert.rejects(backup.deleteExpiredBackup({ backupRef, at: backupRetentionElapsedAt }), /legal_hold_marker_reconciliation_required/);
    await retention.placeLegalHold({ tenantId: heldTenant, lifecycleKey: heldLifecycle, held: false, reasonCode: "late-hold-released", at: lateHoldReleaseAt });
    await assert.rejects(backup.deleteExpiredBackup({ backupRef, at: backupRetentionElapsedAt }), /simulated_provider_delete_failure/);
    assert.equal((await db.collection("backup_manifests").findOne({ backupRef })).state, "deletion_in_progress");
    assert.equal((await backup.deleteExpiredBackup({ backupRef, at: new Date(backupRetentionElapsedAt.getTime() + 5 * 60 * 1000 + 1) })).state, "deleted");
    assert.equal((await backup.deleteExpiredBackup({ backupRef, at: new Date(backupRetentionElapsedAt.getTime() + 6 * 60 * 1000) })).duplicate, true);
    assert.equal(backupDeleteCalls, 2, "provider delete should be retried once after its lease expires, then idempotently stop");
    await db.collection("background_jobs").insertOne({
      tenantId: tenantA,
      jobType: "tenant.retention.purge",
      payload: { lifecycleKey },
      idempotencyKey: "retention-cleanup-" + suffix,
      state: "succeeded",
      attempts: 1,
      maxAttempts: 8,
      runAt: purgeAt,
      createdAt: purgeAt,
      updatedAt: purgeAt,
      schemaVersion: 1
    });
    assert.ok(await db.collection("outbox_events").countDocuments({ tenantId: tenantA, eventType: /^tenant\.retention\./ }));
    assert.deepEqual(
      new Set(tombstones.get(String(tenantA)).retainedMediaObjectKeys),
      new Set(["media/primary/original.jpg", "media/primary/thumb.jpg"])
    );
    assert.ok(await db.collection("media_assets").findOne({
      tenantId: tenantB, objectKey: "media/primary/original.jpg"
    }), "the other tenant must still reference the retained media object");
    await assert.rejects(
      retention.cleanupExpiredTombstones({ at: new Date(purgeAt.getTime() + 31 * DAY) }),
      /retained_media_shared_reference_conflict/
    );
    assert.equal(permanentlyDeletedMediaKeys.length, 0, "shared media must not be deleted for another tenant");
    assert.equal(tombstones.has(String(tenantA)), true, "tombstone must remain while another tenant references media");
    await db.collection("media_assets").updateOne(
      { tenantId: tenantB },
      { $set: { objectKey: "media/other/original.jpg" } }
    );
    const tombstoneCleanup = await retention.cleanupExpiredTombstones({ at: new Date(purgeAt.getTime() + 31 * DAY) });
    assert.equal(tombstoneCleanup.removed, 1, "only the fully deleted tenant tombstone may expire");
    assert.equal(tombstoneCleanup.retentionJobsRemoved, 1);
    assert.equal(tombstoneCleanup.backupManifestsRemoved, 1);
    assert.deepEqual(new Set(permanentlyDeletedMediaKeys), new Set(["media/primary/original.jpg", "media/primary/thumb.jpg"]));
    assert.equal(tombstoneCleanup.mediaObjectsRemoved, 2, "retained media must be physically removed at the 30-day backup expiry");
    const expiredMediaCase = await db.collection("retention_cases").findOne({ tenantId: tenantA, lifecycleKey });
    assert.ok(expiredMediaCase.retainedMediaObjectsPurgedAt instanceof Date);
    assert.equal(await db.collection("backup_manifests").countDocuments({}), 1, "platform-only backup must remain after customer tenant cleanup");
    assert.ok(await db.collection("backup_manifests").findOne({ backupRef: "phase9-platform-only-" + suffix }), "customer retention cleanup must not delete platform backups");
    assert.ok(tombstoneCleanup.retentionOutboxEventsRemoved > 0);
    assert.equal(await db.collection("background_jobs").countDocuments({ tenantId: tenantA }), 0);
    assert.equal(await db.collection("outbox_events").countDocuments({ tenantId: tenantA }), 0);
    assert.equal(tombstoneCleanup.retainedForIncompleteDeletion, 1, "a held restore tombstone must remain until the tenant is actually deleted");
    assert.equal(tombstones.size, 1);
    assert.ok(tombstones.has(String(heldTenant)));
    assert.equal(legalHoldMarkers.size, 2, "released legal-hold markers remain as durable restore-ordering records");
    assert.ok([...legalHoldMarkers.values()].every((marker) => marker.state === "released"));

    assert.ok(batches > 0);
    assert.equal((await db.collection("tenants").findOne({ _id: tenantB })).status, "active");
    assert.equal((await db.collection("retention_cases").findOne({ tenantId: cancelTenant, lifecycleKey: cancelKey })).state, "cancelled");
    assert.equal(cancelCase.state, "retaining");
    assert.ok(await db.collection("audit_logs").countDocuments({ action: "backup.restore_verified" }));
  } finally {
    const cleanupDb = client.db(databaseName);
    const cleanupCollections = await cleanupDb.listCollections({}, { nameOnly: true }).toArray().catch(() => []);
    for (const { name } of cleanupCollections) await cleanupDb.collection(name).drop().catch(() => {});
    await client.close().catch(() => {});
  }
});
