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
  if (emailConfigured && !/^[^\s@]+@[^\s@]+\\.[^\s@]+$/.test(emailFrom)) {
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
  if (databaseName && !/^[a-zA-Z0-9_-]{1,64}$/.test(databaseName)) {
    throw new Error("MONGODB_DB_NAME must be 1-64 letters, numbers, underscores or hyphens");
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
    allowedOrigins: Object.freeze(allowedOrigins),
    requestTimeoutMs: 15_000,
    headersTimeoutMs: 10_000,
    maxRequestBytes: 1_048_576
  });
}
