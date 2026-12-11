import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { ObjectId } from "mongodb";
import { createAuditService } from "../audit/service.js";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const OWNER_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const MFA_PENDING_TTL_MS = 10 * 60 * 1000;
const TOTP_STEP_SECONDS = 30;

export class OwnerSecurityError extends Error {
  constructor(code, statusCode = 403) {
    super(code);
    this.name = "OwnerSecurityError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

function encodeBase32(buffer) {
  let bits = 0, value = 0, output = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += BASE32[(value >>> bits) & 31];
      value &= (1 << bits) - 1;
    }
  }
  if (bits > 0) output += BASE32[(value << (5 - bits)) & 31];
  return output;
}

function decodeBase32(input) {
  const normalized = String(input ?? "").toUpperCase().replace(/=+$/g, "");
  if (!normalized || !/^[A-Z2-7]+$/.test(normalized)) throw new TypeError("Invalid Base32 secret");
  let bits = 0, value = 0;
  const output = [];
  for (const character of normalized) {
    value = (value << 5) | BASE32.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      output.push((value >>> bits) & 255);
      value &= (1 << bits) - 1;
    }
  }
  return Buffer.from(output);
}

export function generateTotpSecret() {
  return encodeBase32(randomBytes(20));
}

export function encryptTotpSecret(secret, encryptionKey) {
  const key = Buffer.from(encryptionKey);
  if (key.length !== 32) throw new TypeError("Owner MFA encryption key must be 32 bytes");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(String(secret), "utf8"), cipher.final()]);
  return {
    algorithm: "aes-256-gcm",
    iv: iv.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64")
  };
}

export function decryptTotpSecret(encrypted, encryptionKey) {
  const key = Buffer.from(encryptionKey);
  if (key.length !== 32 || encrypted?.algorithm !== "aes-256-gcm") throw new TypeError("Invalid encrypted owner MFA secret");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(encrypted.iv, "base64"));
  decipher.setAuthTag(Buffer.from(encrypted.authTag, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(encrypted.ciphertext, "base64")),
    decipher.final()
  ]).toString("utf8");
}

function totpAt(secret, step) {
  const key = decodeBase32(secret);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac("sha1", key).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, "0");
}

export function verifyTotp(secret, code, now = new Date(), window = 1) {
  if (!/^\d{6}$/.test(String(code ?? "")) || !(now instanceof Date) || !Number.isFinite(now.getTime())) return null;
  const currentStep = Math.floor(now.getTime() / 1000 / TOTP_STEP_SECONDS);
  const supplied = Buffer.from(String(code));
  for (let offset = -window; offset <= window; offset += 1) {
    const step = currentStep + offset;
    if (step < 0) continue;
    const expected = Buffer.from(totpAt(secret, step));
    if (supplied.length === expected.length && timingSafeEqual(supplied, expected)) return step;
  }
  return null;
}

export function createOwnerSecurityService({
  db,
  ownerEmails = [],
  encryptionKey,
  sessionSecret,
  now = () => new Date(),
  sessionTtlMs = OWNER_SESSION_TTL_MS,
  pendingTtlMs = MFA_PENDING_TTL_MS
}) {
  if (!db || typeof db.collection !== "function") throw new TypeError("Owner security requires MongoDB");
  if (!Buffer.isBuffer(encryptionKey) || encryptionKey.length !== 32) throw new TypeError("OWNER_MFA_ENCRYPTION_KEY must decode to 32 bytes");
  if (!sessionSecret || String(sessionSecret).length < 32) throw new TypeError("SESSION_SECRET must contain at least 32 characters");
  const allowedOwners = new Set(ownerEmails.map((email) => String(email).trim().toLowerCase()));
  const mfa = db.collection("owner_mfa");
  const sessions = db.collection("owner_sessions");
  const users = db.collection("users");
  const rateLimits = db.collection("auth_rate_limits");
  const audit = createAuditService({ db, now });

  function ownerEmail(email) {
    const normalized = String(email ?? "").trim().toLowerCase();
    if (!allowedOwners.has(normalized)) throw new OwnerSecurityError("owner_access_denied", 403);
    return normalized;
  }

  function userObjectId(userId) {
    if (userId instanceof ObjectId) return userId;
    if (typeof userId !== "string" || !/^[a-f0-9]{24}$/i.test(userId)) throw new OwnerSecurityError("owner_access_denied", 403);
    return new ObjectId(userId);
  }

  async function loadEligibleOwner(userId, email) {
    const normalizedEmail = ownerEmail(email);
    const user = await users.findOne({ _id: userObjectId(userId), emailNormalized: normalizedEmail, status: "active", emailVerifiedAt: { $type: "date" } });
    if (!user) throw new OwnerSecurityError("owner_access_denied", 403);
    return user;
  }

  async function recordAttemptLimit(userId, at) {
    const windowMs = 15 * 60 * 1000;
    const start = Math.floor(at.getTime() / windowMs) * windowMs;
    const id = createHmac("sha256", sessionSecret).update("owner-mfa:" + userId + ":" + start).digest("hex");
    let result;
    try {
      result = await rateLimits.findOneAndUpdate(
        { _id: id },
        { $inc: { count: 1 }, $setOnInsert: { scope: "owner-mfa", windowEndsAt: new Date(start + windowMs), expiresAt: new Date(start + windowMs + 86_400_000), createdAt: at, schemaVersion: 1 } },
        { upsert: true, returnDocument: "after" }
      );
    } catch (error) {
      if (error?.code !== 11000) throw error;
      result = await rateLimits.findOneAndUpdate({ _id: id }, { $inc: { count: 1 } }, { returnDocument: "after" });
    }
    if (!result || !Number.isInteger(result.count)) throw new OwnerSecurityError("owner_mfa_rate_limit_unavailable", 503);
    if (result.count > 5) throw new OwnerSecurityError("owner_mfa_rate_limited", 429);
  }

  async function writeAudit(actorId, action, at, metadata = {}, session) {
    const id = userObjectId(actorId);
    await audit.append({
      actorType: "owner",
      actorId: id,
      action,
      metadata,
      session
    });
    await audit.recordEvent({
      eventType: action,
      actorId: id,
      payload: metadata,
      dedupeKey: action + ":" + String(id) + ":" + String(at.getTime()),
      availableAt: at,
      session
    });
  }

  async function withOwnerTransaction(work) {
    const session = db.client?.startSession?.();
    if (!session) throw new OwnerSecurityError("owner_database_transaction_unavailable", 503);
    try {
      return await session.withTransaction(() => work(session));
    } finally {
      await session.endSession();
    }
  }

  async function beginMfaEnrollment({ userId, email }) {
    await loadEligibleOwner(userId, email);
    const id = userObjectId(userId);
    const existing = await mfa.findOne({ userId: id, state: "enabled" });
    if (existing) throw new OwnerSecurityError("owner_mfa_already_enabled", 409);
    const at = now();
    const secret = generateTotpSecret();
    const pending = {
      userId: id,
      state: "pending",
      encryptedSecret: encryptTotpSecret(secret, encryptionKey),
      pendingExpiresAt: new Date(at.getTime() + pendingTtlMs),
      lastUsedStep: -1,
      updatedAt: at,
      schemaVersion: 1
    };
    try {
      await withOwnerTransaction(async (session) => {
        await mfa.updateOne(
          { userId: id, state: { $ne: "enabled" } },
          { $set: pending, $setOnInsert: { createdAt: at } },
          { upsert: true, session }
        );
        await writeAudit(userId, "owner.mfa.enrollment_started", at, { targetType: "owner_account", targetId: String(id), reason: "owner_initiated_mfa_enrollment" }, session);
      });
    } catch (error) {
      if (error?.code === 11000) throw new OwnerSecurityError("owner_mfa_already_enabled", 409);
      throw error;
    }
    const issuer = "Strong%20Think%20Mastermind";
    const label = encodeURIComponent("Strong Think Mastermind:" + String(email).toLowerCase());
    return {
      secret,
      otpauthUrl: "otpauth://totp/" + label + "?secret=" + secret + "&issuer=" + issuer + "&algorithm=SHA1&digits=6&period=30",
      expiresInSeconds: Math.floor(pendingTtlMs / 1000)
    };
  }

  async function confirmMfaEnrollment({ userId, email, code }) {
    await loadEligibleOwner(userId, email);
    const at = now();
    await recordAttemptLimit(userId, at);
    const id = userObjectId(userId);
    const record = await mfa.findOne({ userId: id, state: "pending", pendingExpiresAt: { $gt: at } });
    if (!record) throw new OwnerSecurityError("owner_mfa_enrollment_unavailable", 409);
    const secret = decryptTotpSecret(record.encryptedSecret, encryptionKey);
    const step = verifyTotp(secret, code, at);
    if (step === null) throw new OwnerSecurityError("owner_mfa_invalid_code", 401);
    await withOwnerTransaction(async (session) => {
      const updated = await mfa.updateOne(
        { _id: record._id, state: "pending", pendingExpiresAt: { $gt: at }, lastUsedStep: { $lt: step } },
        { $set: { state: "enabled", enabledAt: at, lastUsedStep: step, updatedAt: at }, $unset: { pendingExpiresAt: "" } },
        { session }
      );
      if (updated.modifiedCount !== 1) throw new OwnerSecurityError("owner_mfa_code_replayed", 409);
      await writeAudit(userId, "owner.mfa.enabled", at, { targetType: "owner_account", targetId: String(id), reason: "owner_verified_totp_factor" }, session);
    });
    return { enabled: true };
  }

  async function createOwnerSession({ userId, email, code }) {
    const user = await loadEligibleOwner(userId, email);
    const at = now();
    await recordAttemptLimit(userId, at);
    const record = await mfa.findOne({ userId: user._id, state: "enabled" });
    if (!record) throw new OwnerSecurityError("owner_mfa_setup_required", 403);
    const secret = decryptTotpSecret(record.encryptedSecret, encryptionKey);
    const step = verifyTotp(secret, code, at);
    if (step === null) throw new OwnerSecurityError("owner_mfa_invalid_code", 401);
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(at.getTime() + sessionTtlMs);
    const tokenHash = createHmac("sha256", sessionSecret).update(token).digest("hex");
    const ownerSessionId = new ObjectId();
    await withOwnerTransaction(async (session) => {
      const consumed = await mfa.updateOne(
        { _id: record._id, state: "enabled", lastUsedStep: { $lt: step } },
        { $set: { lastUsedStep: step, updatedAt: at } },
        { session }
      );
      if (consumed.modifiedCount !== 1) throw new OwnerSecurityError("owner_mfa_code_replayed", 409);
      await sessions.insertOne({ _id: ownerSessionId, userId: user._id, tokenHash, expiresAt, createdAt: at, schemaVersion: 1 }, { session });
      await writeAudit(userId, "owner.session.issued", at, { targetType: "owner_session", targetId: String(ownerSessionId), reason: "owner_verified_totp_login" }, session);
    });
    return { token, expiresAt, owner: { id: String(user._id), email: user.emailNormalized } };
  }

  async function findOwnerSession(token) {
    if (typeof token !== "string" || token.length < 32) return null;
    const at = now();
    const tokenHash = createHmac("sha256", sessionSecret).update(token).digest("hex");
    const session = await sessions.findOne({ tokenHash, revokedAt: { $exists: false }, expiresAt: { $gt: at } });
    if (!session) return null;
    const user = await users.findOne({ _id: session.userId, status: "active", emailVerifiedAt: { $type: "date" } });
    if (!user || !allowedOwners.has(user.emailNormalized)) return null;
    const factor = await mfa.findOne({ userId: user._id, state: "enabled" });
    if (!factor) return null;
    return { userId: String(user._id), email: user.emailNormalized, expiresAt: session.expiresAt };
  }

  async function revokeOwnerSession(token) {
    if (typeof token !== "string" || token.length < 32) return false;
    const at = now();
    const tokenHash = createHmac("sha256", sessionSecret).update(token).digest("hex");
    const sessionRecord = await sessions.findOne({ tokenHash, revokedAt: { $exists: false }, expiresAt: { $gt: at } });
    if (!sessionRecord) return false;
    return withOwnerTransaction(async (session) => {
      const result = await sessions.updateOne(
        { _id: sessionRecord._id, revokedAt: { $exists: false }, expiresAt: { $gt: at } },
        { $set: { revokedAt: at } },
        { session }
      );
      if (result.modifiedCount !== 1) return false;
      await writeAudit(String(sessionRecord.userId), "owner.session.revoked", at, { targetType: "owner_session", targetId: String(sessionRecord._id), reason: "owner_requested_logout" }, session);
      return true;
    });
  }

  async function getMfaStatus({ userId, email }) {
    await loadEligibleOwner(userId, email);
    const record = await mfa.findOne({ userId: userObjectId(userId) });
    return { enabled: record?.state === "enabled", enrollmentPending: record?.state === "pending" && record.pendingExpiresAt > now() };
  }

  return Object.freeze({ beginMfaEnrollment, confirmMfaEnrollment, createOwnerSession, findOwnerSession, revokeOwnerSession, getMfaStatus });
}
