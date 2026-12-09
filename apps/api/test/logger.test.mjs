import test from "node:test";
import assert from "node:assert/strict";
import { logger } from "../src/logger.js";

test("logger redacts sensitive nested fields and bounds arrays", () => {
  const originalWrite = process.stdout.write;
  let output = "";
  process.stdout.write = (chunk) => { output += chunk; return true; };
  try {
    logger.info("safe event", {
      userId: "user-1",
      email: "private@example.test",
      nested: { otp: "123456", authorization: "Bearer secret", safe: "visible" },
      values: Array.from({ length: 60 }, (_, index) => index)
    });
  } finally {
    process.stdout.write = originalWrite;
  }

  const record = JSON.parse(output);
  assert.equal(record.userId, "user-1");
  assert.equal(record.email, "[REDACTED]");
  assert.equal(record.nested.otp, "[REDACTED]");
  assert.equal(record.nested.authorization, "[REDACTED]");
  assert.equal(record.nested.safe, "visible");
  assert.equal(record.values.length, 50);
});

test("logger truncates deeply nested context instead of recursing indefinitely", () => {
  const originalWrite = process.stdout.write;
  let output = "";
  process.stdout.write = (chunk) => { output += chunk; return true; };
  const context = {};
  let cursor = context;
  for (let index = 0; index < 8; index += 1) {
    cursor.next = {};
    cursor = cursor.next;
  }
  try {
    logger.info("deep event", context);
  } finally {
    process.stdout.write = originalWrite;
  }

  let node = JSON.parse(output);
  let foundTruncation = false;
  for (let index = 0; index < 10 && node && typeof node === "object"; index += 1) {
    if (node.next === "[TRUNCATED]") {
      foundTruncation = true;
      break;
    }
    node = node.next;
  }
  assert.equal(foundTruncation, true);
});
