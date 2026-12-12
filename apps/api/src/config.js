const ALLOWED_ENVIRONMENTS = new Set(["development", "test", "production"]);

function requiredSecret(value, name, minimumLength = 32) {
  const secret = String(value ?? "");
  if (secret.length < minimumLength) {
    throw new Error(`${name} must contain at least ${minimumLength} characters`);
  }
  return secret;
}

export function loadConfig(env = process.env) {
  const appEnv = env.APP_ENV ?? "development";
  if (!ALLOWED_ENVIRONMENTS.has(appEnv)) {
    throw new Error(`APP_ENV must be one of: ${[...ALLOWED_ENVIRONMENTS].join(", ")}`);
  }

  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }

  const host = String(env.HOST ?? "0.0.0.0").trim();
  if (!host) throw new Error("HOST must not be empty");

  const mongodbUri = String(env.MONGODB_URI ?? "").trim();
  const databaseName = String(env.MONGODB_DB_NAME ?? (appEnv === "production" ? "" : "strong_think_mastermind_dev")).trim();
  const r2AccountId = String(env.R2_ACCOUNT_ID ?? "").trim();
  const r2Bucket = String(env.R2_BUCKET ?? "").trim();
  const r2AccessKeyId = String(env.R2_ACCESS_KEY_ID ?? "").trim();
  const r2SecretAccessKey = String(env.R2_SECRET_ACCESS_KEY ?? "").trim();
  const r2Values = [r2AccountId, r2Bucket, r2AccessKeyId, r2SecretAccessKey];
  const r2Configured = r2Values.every(Boolean);
  const backupR2AccountId = String(env.BACKUP_R2_ACCOUNT_ID ?? "").trim();
  const backupR2Bucket = String(env.BACKUP_R2_BUCKET ?? "").trim();
  const backupR2AccessKeyId = String(env.BACKUP_R2_ACCESS_KEY_ID ?? "").trim();
  const backupR2SecretAccessKey = String(env.BACKUP_R2_SECRET_ACCESS_KEY ?? "").trim();
  const backupR2Values = [backupR2AccountId, backupR2Bucket, backupR2AccessKeyId, backupR2SecretAccessKey];
  const backupR2Configured = backupR2Values.every(Boolean);
  const retentionPurgeRaw = String(env.RETENTION_PURGE_ENABLED ?? "false").trim().toLowerCase();
  if (retentionPurgeRaw !== "true" && retentionPurgeRaw !== "false") {
    throw new Error("RETENTION_PURGE_ENABLED must be exactly true or false");
  }
  const retentionPurgeEnabled = retentionPurgeRaw === "true";
  const backupIntervalHours = Number(env.BACKUP_INTERVAL_HOURS ?? 24);
  if (!Number.isInteger(backupIntervalHours) || backupIntervalHours < 6 || backupIntervalHours > 168) throw new Error("BACKUP_INTERVAL_HOURS must be an integer between 6 and 168");
  const backupExpirySweepHours = Number(env.BACKUP_EXPIRY_SWEEP_HOURS ?? 12);
  if (!Number.isInteger(backupExpirySweepHours) || backupExpirySweepHours < 1 || backupExpirySweepHours > 168) throw new Error("BACKUP_EXPIRY_SWEEP_HOURS must be an integer between 1 and 168");
  if (retentionPurgeEnabled && (!r2Configured || !backupR2Configured)) {
    throw new Error("RETENTION_PURGE_ENABLED requires complete R2 configuration: separate complete media R2 and backup R2 configurations");
  }
  if (r2Values.some(Boolean) && !r2Configured) {
    throw new Error("R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY must be configured together");
  }
  if (r2Configured && (!/^[a-f0-9]{32}$/i.test(r2AccountId) || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(r2Bucket) || r2AccessKeyId.length < 8 || r2AccessKeyId.length > 128 || r2SecretAccessKey.length < 16 || r2SecretAccessKey.length > 256)) {
    throw new Error("R2 media storage configuration is invalid");
  }
  if (backupR2Values.some(Boolean) && !backupR2Configured) {
    throw new Error("BACKUP_R2_ACCOUNT_ID, BACKUP_R2_BUCKET, BACKUP_R2_ACCESS_KEY_ID and BACKUP_R2_SECRET_ACCESS_KEY must be configured together");
  }
  if (backupR2Configured && (!/^[a-f0-9]{32}$/i.test(backupR2AccountId) || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(backupR2Bucket) || backupR2AccessKeyId.length < 8 || backupR2AccessKeyId.length > 128 || backupR2SecretAccessKey.length < 16 || backupR2SecretAccessKey.length > 256)) {
    throw new Error("R2 backup storage configuration is invalid");
  }
  if (r2Configured && backupR2Configured && r2AccountId.toLowerCase() === backupR2AccountId.toLowerCase() && r2Bucket.toLowerCase() === backupR2Bucket.toLowerCase()) {
    throw new Error("Media and backup storage must use different R2 buckets");
  }
  if (backupR2Configured && !r2Configured) {
    throw new Error("The separate backup bucket requires the media R2 configuration for the retention runtime");
  }
  const platformBaseDomain = String(env.PLATFORM_BASE_DOMAIN ?? "").trim().toLowerCase();
  if (platformBaseDomain) {
    let parsedDomain;
    try { parsedDomain = new URL("https://" + platformBaseDomain); }
    catch { throw new Error("PLATFORM_BASE_DOMAIN must be a valid hostname"); }
    if (parsedDomain.hostname !== platformBaseDomain || parsedDomain.pathname !== "/" || parsedDomain.port || parsedDomain.username || parsedDomain.password) {
      throw new Error("PLATFORM_BASE_DOMAIN must be a hostname only, without protocol, path or port");
    }
  }
  const sessionSecretValue = String(env.SESSION_SECRET ?? "");
  const resendApiKey = String(env.RESEND_API_KEY ?? "").trim();
  const smtpHost = String(env.SMTP_HOST ?? "").trim();
  const smtpUser = String(env.SMTP_USER ?? "").trim();
  const rawSmtpAppPassword = String(env.SMTP_APP_PASSWORD ?? "").trim();
  const smtpAppPassword = smtpHost.toLowerCase() === "smtp.gmail.com"
    ? rawSmtpAppPassword.replace(/\s+/g, "")
    : rawSmtpAppPassword;
  const smtpPort = Number(env.SMTP_PORT ?? 465);
  const smtpSecure = String(env.SMTP_SECURE ?? "true").toLowerCase() === "true";
  const emailFrom = String(env.EMAIL_FROM ?? "").trim();
  const resendConfigured = Boolean(resendApiKey && emailFrom);
  const smtpConfigured = Boolean(smtpHost && smtpUser && smtpAppPassword && emailFrom);
  if (Boolean(resendApiKey) !== Boolean(emailFrom) && !smtpHost) {
    throw new Error("RESEND_API_KEY and EMAIL_FROM must be configured together");
  }
  if ([smtpHost, smtpUser, smtpAppPassword].some(Boolean) && !smtpConfigured) {
    throw new Error("SMTP_HOST, SMTP_USER, SMTP_APP_PASSWORD and EMAIL_FROM must be configured together");
  }
  if (resendConfigured && smtpConfigured) {
    throw new Error("Configure only one email provider: Resend or SMTP");
  }
  if (smtpConfigured && (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535)) {
    throw new Error("SMTP_PORT must be an integer between 1 and 65535");
  }
  if (smtpConfigured && smtpSecure !== true) {
    throw new Error("SMTP_SECURE must be true; insecure SMTP transport is not allowed");
  }
  if (smtpConfigured && emailFrom.toLowerCase() !== smtpUser.toLowerCase()) {
    throw new Error("EMAIL_FROM must match SMTP_USER for authenticated SMTP");
  }
  const emailConfigured = resendConfigured || smtpConfigured;
  const sessionSecret = appEnv === "production" || emailConfigured
    ? requiredSecret(sessionSecretValue, "SESSION_SECRET")
    : sessionSecretValue;
  if (emailConfigured && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailFrom)) {
    throw new Error("EMAIL_FROM must be a valid sender email address");
  }
  if (resendConfigured && !resendApiKey.startsWith("re_")) {
    throw new Error("RESEND_API_KEY must be a valid Resend API key");
  }
  if (smtpConfigured && smtpHost.toLowerCase() === "smtp.gmail.com" && smtpPort !== 465) {
    throw new Error("Gmail SMTP with implicit TLS must use port 465");
  }
  const otpPepper = emailConfigured
    ? requiredSecret(env.OTP_PEPPER, "OTP_PEPPER")
    : String(env.OTP_PEPPER ?? "");
  if (emailConfigured && sessionSecret === otpPepper) {
    throw new Error("SESSION_SECRET and OTP_PEPPER must be different secrets");
  }

  if (appEnv === "production" && !mongodbUri) {
    throw new Error("MONGODB_URI is required in production; refusing to start without persistence");
  }
  if (appEnv === "production" && !databaseName) {
    throw new Error("MONGODB_DB_NAME is required in production; refusing to use an implicit database");
  }
  if (databaseName && !/^[a-zA-Z0-9_-]{1,38}$/.test(databaseName)) {
    throw new Error("MONGODB_DB_NAME must be 1-38 letters, numbers, underscores or hyphens");
  }

  const ownerEmails = String(env.OWNER_EMAILS ?? "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
  if (ownerEmails.some((email) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    throw new Error("OWNER_EMAILS must contain valid comma-separated email addresses");
  }
  if (ownerEmails.length > 1) {
    throw new Error("OWNER_EMAILS must identify only the single platform-owner account");
  }
  if (new Set(ownerEmails).size !== ownerEmails.length) {
    throw new Error("OWNER_EMAILS must not contain duplicate addresses");
  }
  const ownerMfaEncryptionKeyRaw = String(env.OWNER_MFA_ENCRYPTION_KEY ?? "").trim();
  let ownerMfaEncryptionKey = null;
  if (ownerEmails.length) {
    if (!/^[A-Za-z0-9+/]{43}=$/.test(ownerMfaEncryptionKeyRaw)) {
      throw new Error("OWNER_MFA_ENCRYPTION_KEY must be a Base64-encoded 32-byte key when OWNER_EMAILS is configured");
    }
    ownerMfaEncryptionKey = Buffer.from(ownerMfaEncryptionKeyRaw, "base64");
    if (ownerMfaEncryptionKey.length !== 32 || ownerMfaEncryptionKey.toString("base64") !== ownerMfaEncryptionKeyRaw) {
      throw new Error("OWNER_MFA_ENCRYPTION_KEY must be a canonical Base64-encoded 32-byte key");
    }
    if (ownerMfaEncryptionKeyRaw === sessionSecretValue || ownerMfaEncryptionKeyRaw === String(env.OTP_PEPPER ?? "")) {
      throw new Error("Owner MFA encryption key must be independent from other platform secrets");
    }
  } else if (ownerMfaEncryptionKeyRaw) {
    throw new Error("OWNER_MFA_ENCRYPTION_KEY cannot be configured without OWNER_EMAILS");
  }

  if (ownerEmails.length) {
    requiredSecret(sessionSecretValue, "SESSION_SECRET");
    if (ownerMfaEncryptionKeyRaw === sessionSecretValue) {
      throw new Error("OWNER_MFA_ENCRYPTION_KEY and SESSION_SECRET must be different secrets");
    }
  }

  const allowedOrigins = String(env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  for (const origin of allowedOrigins) {
    let parsed;
    try { parsed = new URL(origin); } catch { throw new Error("ALLOWED_ORIGINS contains an invalid URL"); }
    if (appEnv === "production" && parsed.protocol !== "https:") {
      throw new Error("Production ALLOWED_ORIGINS must use HTTPS");
    }
  }

  return Object.freeze({
    appEnv,
    host,
    port,
    mongodbUri,
    databaseName,
    r2Configured,
    backupR2Configured,
    retentionPurgeEnabled,
    backupIntervalHours,
    backupExpirySweepHours,
    r2: r2Configured ? Object.freeze({ accountId: r2AccountId, bucket: r2Bucket, accessKeyId: r2AccessKeyId, secretAccessKey: r2SecretAccessKey }) : null,
    backupR2: backupR2Configured ? Object.freeze({ accountId: backupR2AccountId, bucket: backupR2Bucket, accessKeyId: backupR2AccessKeyId, secretAccessKey: backupR2SecretAccessKey }) : null,
    platformBaseDomain,
    sessionSecret,
    otpPepper,
    resendApiKey,
    smtpHost,
    smtpPort,
    smtpSecure,
    smtpUser,
    smtpAppPassword,
    emailFrom,
    emailProvider: resendConfigured ? "resend" : smtpConfigured ? "smtp" : null,
    emailConfigured,
    ownerEmails: Object.freeze(ownerEmails),
    ownerMfaEncryptionKey,
    allowedOrigins: Object.freeze(allowedOrigins),
    requestTimeoutMs: 15_000,
    headersTimeoutMs: 10_000,
    maxRequestBytes: 1_048_576,
    maxMediaUploadBytes: 268_435_456
  });
}
