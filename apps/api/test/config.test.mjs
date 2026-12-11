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
