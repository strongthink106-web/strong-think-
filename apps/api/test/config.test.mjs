import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";

test("Atlas database names are limited to 38 ASCII bytes", () => {
  assert.doesNotThrow(() => loadConfig({
    APP_ENV: "test",
    MONGODB_DB_NAME: "a".repeat(38)
  }));
  assert.throws(() => loadConfig({
    APP_ENV: "test",
    MONGODB_DB_NAME: "a".repeat(39)
  }), /MONGODB_DB_NAME must be 1-38/);
});


test("backup schedule intervals are bounded and default to daily", () => {
  assert.equal(loadConfig({}).backupIntervalHours, 24);
  assert.equal(loadConfig({}).backupExpirySweepHours, 12);
  assert.throws(() => loadConfig({ BACKUP_INTERVAL_HOURS: "2" }), /between 6 and 168/);
  assert.throws(() => loadConfig({ BACKUP_EXPIRY_SWEEP_HOURS: "0" }), /between 1 and 168/);
});

test("media and database backup storage require separate R2 buckets", () => {
  const media = {
    R2_ACCOUNT_ID: "a".repeat(32),
    R2_BUCKET: "stm-media",
    R2_ACCESS_KEY_ID: "MEDIAACCESSKEY123",
    R2_SECRET_ACCESS_KEY: "media-secret-key-that-is-long-enough"
  };
  const backup = {
    BACKUP_R2_ACCOUNT_ID: "a".repeat(32),
    BACKUP_R2_BUCKET: "stm-db-backups",
    BACKUP_R2_ACCESS_KEY_ID: "BACKUPACCESSKEY123",
    BACKUP_R2_SECRET_ACCESS_KEY: "backup-secret-key-that-is-long-enough"
  };
  const config = loadConfig({ ...media, ...backup });
  assert.equal(config.r2Configured, true);
  assert.equal(config.backupR2Configured, true);
  assert.equal(config.r2.bucket, "stm-media");
  assert.equal(config.backupR2.bucket, "stm-db-backups");
  assert.throws(() => loadConfig({ ...media, ...backup, BACKUP_R2_BUCKET: "stm-media" }), /different R2 buckets/);
  assert.throws(() => loadConfig({
    APP_ENV: "test",
    BACKUP_R2_ACCOUNT_ID: "a".repeat(32),
    BACKUP_R2_BUCKET: "stm-db-backups",
    BACKUP_R2_ACCESS_KEY_ID: "BACKUPACCESSKEY123",
    BACKUP_R2_SECRET_ACCESS_KEY: "backup-secret-key-that-is-long-enough"
  }), /requires the media R2 configuration/);
});

test("destructive retention requires both isolated R2 storage roles", () => {
  assert.throws(() => loadConfig({
    APP_ENV: "test",
    RETENTION_PURGE_ENABLED: "true",
    R2_ACCOUNT_ID: "a".repeat(32),
    R2_BUCKET: "stm-media",
    R2_ACCESS_KEY_ID: "MEDIAACCESSKEY123",
    R2_SECRET_ACCESS_KEY: "media-secret-key-that-is-long-enough"
  }), /separate complete media R2 and backup R2/);
});
