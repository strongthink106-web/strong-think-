const ALLOWED_ENVIRONMENTS = new Set(["development", "test", "production"]);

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

  return Object.freeze({
    appEnv,
    host,
    port,
    mongodbUri: String(env.MONGODB_URI ?? "").trim()
  });
}
