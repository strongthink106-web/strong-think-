function write(level, message, context = {}) {
  const record = {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...context
  };

  const output = `${JSON.stringify(record)}\n`;
  if (level === "error") {
    process.stderr.write(output);
    return;
  }
  process.stdout.write(output);
}

export const logger = Object.freeze({
  info: (message, context) => write("info", message, context),
  warn: (message, context) => write("warn", message, context),
  error: (message, context) => write("error", message, context)
});
