import { ObjectId } from "mongodb";
import { createHmac } from "node:crypto";
import {
  normalizeEmail,
  generateOtp,
  hashOtp,
  verifyOtpHash,
  createSessionToken,
  hashSessionToken
} from "./crypto.js";

export class AuthError extends Error {
  constructor(code, statusCode = 400) {
    super(code);
    this.name = "AuthError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function createAuthService({
  db,
  mailer,
  otpPepper,
  sessionSecret,
  now = () => new Date(),
  otpTtlMs = 10 * 60 * 1000,
  resendCooldownMs = 60 * 1000,
  maxOtpAttempts = 5,
  maxOtpRequestsPerEmailPerHour = 5,
  maxOtpRequestsPerEmailPerDay = 10,
  maxOtpRequestsPerHour = 40,
  maxOtpRequestsPerDay = 250,
  rateLimitWindowMs = 60 * 60 * 1000,
  rateLimitDayMs = 24 * 60 * 60 * 1000,
  sessionTtlMs = 30 * 24 * 60 * 60 * 1000
}) {
  if (!db || !mailer || typeof mailer.sendVerification !== "function") {
    throw new TypeError("Auth service requires a database and verification email sender");
  }
  if (!otpPepper || String(otpPepper).length < 32) throw new Error("OTP_PEPPER must contain at least 32 characters");
  if (!sessionSecret || String(sessionSecret).length < 32) throw new Error("SESSION_SECRET must contain at least 32 characters");

  const otps = db.collection("email_otps");
  const users = db.collection("users");
  const sessions = db.collection("sessions");
  const rateLimits = db.collection("auth_rate_limits");

  async function consumeRateLimit(scope, key, limit, at, windowMs = rateLimitWindowMs) {
    const windowStart = Math.floor(at.getTime() / windowMs) * windowMs;
    const windowEndsAt = new Date(windowStart + windowMs);
    const id = createHmac("sha256", otpPepper)
      .update("auth-rate-limit:" + scope + ":" + key + ":" + windowStart)
      .digest("hex");
    try {
      const bucket = await rateLimits.findOneAndUpdate(
        { _id: id },
        {
          $inc: { count: 1 },
          $setOnInsert: {
            scope,
            windowEndsAt,
            expiresAt: new Date(windowEndsAt.getTime() + 24 * 60 * 60 * 1000),
            createdAt: at,
            schemaVersion: 1
          }
        },
        { upsert: true, returnDocument: "after" }
      );
      return Boolean(bucket && bucket.count <= limit);
    } catch (error) {
      if (error?.code === 11000) {
        const retried = await rateLimits.findOneAndUpdate(
          { _id: id },
          { $inc: { count: 1 } },
          { returnDocument: "after" }
        );
        return Boolean(retried && retried.count <= limit);
      }
      throw error;
    }
  }

  function validatedEmail(email) {
    try { return normalizeEmail(email); }
    catch { throw new AuthError("invalid_email", 400); }
  }

  async function enforceOtpRequestLimits(emailNormalized, issuedAt, purpose) {
    // Keep signup and login email quotas separate: anonymous signup probes must not
    // consume the OTP allowance needed by an existing customer to sign in.
    const emailScope = purpose === "login" ? "email-login" : "email-registration";
    const dailyEmailScope = purpose === "login" ? "email-day-login" : "email-day-registration";
    const emailAllowed = await consumeRateLimit(emailScope, emailNormalized, maxOtpRequestsPerEmailPerHour, issuedAt);
    if (!emailAllowed) throw new AuthError("otp_rate_limited", 429);
    const emailDailyAllowed = await consumeRateLimit(dailyEmailScope, emailNormalized, maxOtpRequestsPerEmailPerDay, issuedAt, rateLimitDayMs);
    if (!emailDailyAllowed) throw new AuthError("otp_daily_rate_limited", 429);
    // Keep platform-wide signup and login budgets independent so anonymous
    // registration traffic cannot exhaust the OTP capacity needed by customers
    // who already have accounts.
    const globalAllowed = await consumeRateLimit("global-hour-" + purpose, "otp", maxOtpRequestsPerHour, issuedAt);
    if (!globalAllowed) throw new AuthError("otp_service_rate_limited", 429);
    const globalDailyAllowed = await consumeRateLimit("global-day-" + purpose, "otp", maxOtpRequestsPerDay, issuedAt, rateLimitDayMs);
    if (!globalDailyAllowed) throw new AuthError("otp_service_daily_rate_limited", 429);
  }

  async function issueOtp(emailNormalized, language, purpose, issuedAt) {
    const otp = generateOtp();
    const otpHash = hashOtp({ email: emailNormalized, purpose, otp, pepper: otpPepper });
    try {
      await otps.findOneAndUpdate(
        {
          emailNormalized,
          purpose,
          $or: [{ resendAfter: { $lte: issuedAt } }, { resendAfter: { $exists: false } }]
        },
        {
          $set: {
            otpHash,
            expiresAt: new Date(issuedAt.getTime() + otpTtlMs),
            resendAfter: new Date(issuedAt.getTime() + resendCooldownMs),
            attempts: 0,
            createdAt: issuedAt,
            schemaVersion: 1
          },
          $unset: { consumedAt: "" }
        },
        { upsert: true, returnDocument: "after" }
      );
    } catch (error) {
      if (error?.code === 11000) throw new AuthError("otp_resend_cooldown", 429);
      throw error;
    }

    try {
      await mailer.sendVerification({ to: emailNormalized, otp, language });
    } catch {
      await otps.updateOne(
        { emailNormalized, purpose, otpHash, consumedAt: { $exists: false } },
        { $set: { consumedAt: now() } }
      );
      throw new AuthError("verification_email_unavailable", 503);
    }
    return { accepted: true, expiresInSeconds: Math.floor(otpTtlMs / 1000) };
  }

  async function requestRegistrationOtp(email, language = "en") {
    const emailNormalized = validatedEmail(email);
    const issuedAt = now();
    await enforceOtpRequestLimits(emailNormalized, issuedAt, "registration");
    const existingUser = await users.findOne({ emailNormalized, status: "active" });
    if (existingUser) return { accepted: true, expiresInSeconds: Math.floor(otpTtlMs / 1000) };
    return issueOtp(emailNormalized, language, "registration", issuedAt);
  }

  async function requestLoginOtp(email, language = "en") {
    const emailNormalized = validatedEmail(email);
    const issuedAt = now();
    await enforceOtpRequestLimits(emailNormalized, issuedAt, "login");
    const existingUser = await users.findOne({ emailNormalized, status: "active" });
    if (!existingUser) return { accepted: true, expiresInSeconds: Math.floor(otpTtlMs / 1000) };
    return issueOtp(emailNormalized, language, "login", issuedAt);
  }

  async function verifyOtpAndCreateSession({ email, otp, purpose, createUser }) {
    const emailNormalized = validatedEmail(email);
    const verifiedAt = now();
    if (!/^\d{6}$/.test(String(otp ?? ""))) throw new AuthError("invalid_or_expired_otp");
    const record = await otps.findOne({ emailNormalized, purpose });
    if (!record || record.consumedAt || record.expiresAt <= verifiedAt || record.attempts >= maxOtpAttempts) {
      throw new AuthError("invalid_or_expired_otp");
    }

    if (!verifyOtpHash({
      email: emailNormalized,
      purpose,
      otp,
      pepper: otpPepper,
      expectedHash: record.otpHash
    })) {
      const attempt = await otps.findOneAndUpdate(
        { _id: record._id, otpHash: record.otpHash, consumedAt: { $exists: false }, attempts: { $lt: maxOtpAttempts } },
        { $inc: { attempts: 1 } },
        { returnDocument: "after" }
      );
      if (attempt && attempt.attempts >= maxOtpAttempts) {
        await otps.updateOne(
          { _id: record._id, otpHash: record.otpHash, consumedAt: { $exists: false }, attempts: { $gte: maxOtpAttempts } },
          { $set: { consumedAt: verifiedAt } }
        );
      }
      throw new AuthError("invalid_or_expired_otp");
    }

    const consumed = await otps.findOneAndUpdate(
      {
        _id: record._id,
        otpHash: record.otpHash,
        consumedAt: { $exists: false },
        expiresAt: { $gt: verifiedAt },
        attempts: { $lt: maxOtpAttempts }
      },
      { $set: { consumedAt: verifiedAt } },
      { returnDocument: "after" }
    );
    if (!consumed) throw new AuthError("invalid_or_expired_otp");

    let user;
    if (createUser) {
      try {
        user = await users.findOneAndUpdate(
          { emailNormalized },
          {
            $setOnInsert: {
              emailNormalized,
              status: "active",
              emailVerifiedAt: verifiedAt,
              createdAt: verifiedAt,
              updatedAt: verifiedAt,
              schemaVersion: 1
            }
          },
          { upsert: true, returnDocument: "after" }
        );
      } catch (error) {
        if (error?.code !== 11000) throw error;
        user = await users.findOne({ emailNormalized });
      }
    } else {
      user = await users.findOne({ emailNormalized, status: "active" });
    }
    if (!user || user.status !== "active") throw new AuthError("account_unavailable", 403);

    const sessionToken = createSessionToken();
    const expiresAt = new Date(verifiedAt.getTime() + sessionTtlMs);
    await sessions.insertOne({
      userId: user._id ?? new ObjectId(),
      tokenHash: hashSessionToken(sessionToken, sessionSecret),
      expiresAt,
      createdAt: verifiedAt,
      schemaVersion: 1
    });

    return {
      user: { id: String(user._id), email: user.emailNormalized },
      sessionToken,
      expiresAt
    };
  }

  async function verifyRegistrationOtp(input) {
    return verifyOtpAndCreateSession({ ...input, purpose: "registration", createUser: true });
  }

  async function verifyLoginOtp(input) {
    return verifyOtpAndCreateSession({ ...input, purpose: "login", createUser: false });
  }

  async function revokeSession(sessionToken) {
    if (typeof sessionToken !== "string" || sessionToken.length < 32) return false;
    const tokenHash = hashSessionToken(sessionToken, sessionSecret);
    const revokedAt = now();
    const result = await sessions.updateOne(
      { tokenHash, revokedAt: { $exists: false }, expiresAt: { $gt: revokedAt } },
      { $set: { revokedAt } }
    );
    return result.modifiedCount === 1;
  }

  async function findActiveSession(sessionToken) {
    if (typeof sessionToken !== "string" || sessionToken.length < 32) return null;
    const tokenHash = hashSessionToken(sessionToken, sessionSecret);
    const session = await sessions.findOne({
      tokenHash,
      revokedAt: { $exists: false },
      expiresAt: { $gt: now() }
    });
    if (!session) return null;
    const user = await users.findOne({ _id: session.userId, status: "active" });
    if (!user) return null;
    return { userId: String(user._id), email: user.emailNormalized, expiresAt: session.expiresAt };
  }

  return Object.freeze({ requestRegistrationOtp, verifyRegistrationOtp, requestLoginOtp, verifyLoginOtp, revokeSession, findActiveSession });
}
