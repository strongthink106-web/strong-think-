import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeEmail,
  generateOtp,
  hashOtp,
  verifyOtpHash,
  createSessionToken,
  hashSessionToken
} from "../src/auth/crypto.js";

const pepper = "test-only-pepper-with-at-least-32-characters";

test("email normalization trims and lowercases valid addresses", () => {
  assert.equal(normalizeEmail("  USER@Example.COM "), "user@example.com");
  assert.throws(() => normalizeEmail("not-an-email"), /valid email/);
  assert.throws(() => normalizeEmail("a".repeat(250) + "@example.com"), /valid email/);
});

test("OTP generation always returns a six-digit code including leading zeroes", () => {
  for (let index = 0; index < 500; index += 1) {
    assert.match(generateOtp(), /^\d{6}$/);
  }
});

test("OTP hashes are one-way, email-bound and purpose-bound", () => {
  const hash = hashOtp({ email: "User@example.com", otp: "012345", pepper });
  assert.equal(typeof hash, "string");
  assert.equal(hash.length, 64);
  assert.equal(verifyOtpHash({ email: "user@example.com", otp: "012345", pepper, expectedHash: hash }), true);
  assert.equal(verifyOtpHash({ email: "other@example.com", otp: "012345", pepper, expectedHash: hash }), false);
  assert.equal(verifyOtpHash({ email: "user@example.com", purpose: "login", otp: "012345", pepper, expectedHash: hash }), false);
  assert.equal(verifyOtpHash({ email: "user@example.com", otp: "999999", pepper, expectedHash: hash }), false);
});

test("OTP hashing rejects weak pepper and malformed codes", () => {
  assert.throws(() => hashOtp({ email: "user@example.com", otp: "123456", pepper: "weak" }), /32 characters/);
  assert.throws(() => hashOtp({ email: "user@example.com", otp: "12345", pepper }), /six-digit/);
});

test("session tokens are random opaque values and only their hashes are persisted", () => {
  const token = createSessionToken();
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(hashSessionToken(token, pepper).length, 64);
  assert.notEqual(hashSessionToken(token, pepper), token);
  assert.notEqual(createSessionToken(), token);
  assert.throws(() => hashSessionToken("short", pepper), /Invalid session/);
  assert.throws(() => hashSessionToken(token, "weak"), /32 characters/);
});
