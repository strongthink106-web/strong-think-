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
