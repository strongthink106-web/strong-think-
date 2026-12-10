import { createHmac, randomInt, randomBytes, timingSafeEqual } from "node:crypto";

export function normalizeEmail(email) {
  const normalized = String(email ?? "").trim().toLowerCase();
  if (normalized.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    throw new TypeError("A valid email address is required");
  }
  return normalized;
}

export function generateOtp() {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

export function hashOtp({ email, purpose = "registration", otp, pepper }) {
  if (!pepper || String(pepper).length < 32) throw new Error("OTP_PEPPER must contain at least 32 characters");
  const normalized = normalizeEmail(email);
  if (!/^\d{6}$/.test(String(otp))) throw new TypeError("OTP must be a six-digit code");
  return createHmac("sha256", pepper).update(`${purpose}: ${normalized}:${otp}`.replace(": ", ":")).digest("hex");
}

export function verifyOtpHash({ email, purpose = "registration", otp, pepper, expectedHash }) {
  const actual = Buffer.from(hashOtp({ email, purpose, otp, pepper }), "hex");
  let expected;
  try { expected = Buffer.from(String(expectedHash ?? ""), "hex"); } catch { return false; }
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function createSessionToken() {
  return randomBytes(32).toString("base64url");
}

export function hashSessionToken(token, pepper) {
  if (!pepper || String(pepper).length < 32) throw new Error("SESSION_SECRET must contain at least 32 characters");
  if (typeof token !== "string" || token.length < 32) throw new TypeError("Invalid session token");
  return createHmac("sha256", pepper).update(token).digest("hex");
}
