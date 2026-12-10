import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  generateTotpSecret,
  encryptTotpSecret,
  decryptTotpSecret,
  verifyTotp
} from "../src/owner/security.js";

function decodeBase32ForTest(input) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0, value = 0;
  const output = [];
  for (const character of input) {
    value = (value << 5) | alphabet.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      output.push((value >>> bits) & 255);
      value &= (1 << bits) - 1;
    }
  }
  return Buffer.from(output);
}

function codeForTest(secret, at) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at.getTime() / 30_000)));
  const digest = createHmac("sha1", decodeBase32ForTest(secret)).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  const binary = ((digest[offset] & 127) << 24) | ((digest[offset + 1] & 255) << 16) | ((digest[offset + 2] & 255) << 8) | (digest[offset + 3] & 255);
  return String(binary % 1_000_000).padStart(6, "0");
}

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

test("generated Base32 secrets decode to 160 bits and interoperate with standard authenticators", () => {
  const secret = generateTotpSecret();
  const decoded = decodeBase32ForTest(secret);
  assert.equal(decoded.length, 20);
  const at = new Date("2026-12-10T12:00:00.000Z");
  const code = codeForTest(secret, at);
  assert.equal(verifyTotp(secret, code, at, 0), Math.floor(at.getTime() / 30_000));
});
