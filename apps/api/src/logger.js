const SENSITIVE_KEY = /password|secret|token|authorization|cookie|credential|mongodb(uri)?|email|phone|address|otp/i;

function redact(value, depth = 0) {
  if (depth > 5) return "[TRUNCATED]";
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redact(item, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).slice(0, 50).map(([key, item]) => [
      key,
      SENSITIVE_KEY.test(key) ? "[REDACTED]" : redact(item, depth + 1)
    ]));
  }
  if (typeof value === "string") return value.slice(0, 500);
  return value;
}

function write(level, message, context = {}) {
  const record = {
    timestamp: new Date().toISOString(),
    level,
    message: String(message).slice(0, 200),
    ...redact(context)
  };

  const output = `${JSON.stringify(record)}\n`;
  if (level === "error") process.stderr.write(output);
  else process.stdout.write(output);
}

export const logger = Object.freeze({
  info: (message, context) => write("info", message, context),
  warn: (message, context) => write("warn", message, context),
  error: (message, context) => write("error", message, context)
});
