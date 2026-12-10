import test from "node:test";
import assert from "node:assert/strict";
import {
  generateTotpSecret,
  encryptTotpSecret,
  decryptTotpSecret,
  verifyTotp
} from "../src/owner/security.js";

test("TOTP implementation matches the RFC 6238 SHA-1 six-digit vector", () => {
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  assert.equal(verifyTotp(secret, "287082", new Date(59_000), 0), 1);
  assert.equal(verifyTotp(secret, "287083", new Date(59_000), 0), null);
  assert.equal(verifyTotp(secret, "287082", new Date(59_000), -1), null);
});

test("TOTP permits only the configured adjacent time-step drift", () => {
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  assert.equal(verifyTotp(secret, "359152", new Date(59_000), 1), 2);
  assert.equal(verifyTotp(secret, "359152", new Date(59_000), 0), null);
  assert.equal(verifyTotp(secret, "invalid", new Date(59_000)), null);
});

test("owner TOTP secrets are random Base32 values and AES-256-GCM encrypted at rest", () => {
  const secret = generateTotpSecret();
  assert.match(secret, /^[A-Z2-7]{32}$/);
  const key = Buffer.alloc(32, 7);
  const encrypted = encryptTotpSecret(secret, key);
  assert.equal(encrypted.algorithm, "aes-256-gcm");
  assert.notEqual(encrypted.ciphertext, Buffer.from(secret).toString("base64"));
  assert.equal(decryptTotpSecret(encrypted, key), secret);
  assert.throws(() => decryptTotpSecret(encrypted, Buffer.alloc(32, 8)));
  const altered = { ...encrypted, authTag: Buffer.alloc(16).toString("base64") };
  assert.throws(() => decryptTotpSecret(altered, key));
});

test("owner TOTP encryption rejects keys that are not exactly 32 bytes", () => {
  assert.throws(() => encryptTotpSecret("secret", Buffer.alloc(31)));
  assert.throws(() => decryptTotpSecret({}, Buffer.alloc(31)));
});
