const ALLOWED_ENVIRONMENTS = new Set(["development", "test", "production"]);

function requiredSecret(value, name, minimumLength = 32) {
  const secret = String(value ?? "");
  if (secret.length < minimumLength) {
    throw new Error(`${name} must be configured with at least ${minimumLength} characters`);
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
  const sessionSecret = appEnv === "production"
    ? requiredSecret(env.SESSION_SECRET, "SESSION_SECRET")
    : String(env.SESSION_SECRET ?? "");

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
    sessionSecret,
    allowedOrigins: Object.freeze(allowedOrigins),
    requestTimeoutMs: 15_000,
    headersTimeoutMs: 10_000,
    maxRequestBytes: 1_048_576
  });
}
