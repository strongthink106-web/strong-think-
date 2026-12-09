import { loadConfig } from "./config.js";
import { createApp } from "./app.js";
import { logger } from "./logger.js";
import { createDatabase } from "./database/client.js";
import { ensureDatabaseSchema } from "./database/schema.js";

const config = loadConfig();
const database = createDatabase({
  uri: config.mongodbUri,
  databaseName: config.databaseName,
  log: logger
});
const server = createApp({
  config,
  log: logger,
  readiness: database.readiness
});

server.requestTimeout = config.requestTimeoutMs;
server.headersTimeout = config.headersTimeoutMs;
server.keepAliveTimeout = 5_000;
server.maxHeadersCount = 100;

server.listen(config.port, config.host, () => {
  logger.info("API bootstrap listening", {
    host: config.host,
    port: config.port,
    environment: config.appEnv
  });

  if (config.mongodbUri) {
    database.connect()
      .then((db) => ensureDatabaseSchema(db))
      .then((result) => {
        database.markSchemaReady();
        logger.info("MongoDB schema is ready", result);
      })
      .catch((error) => {
        logger.error("MongoDB initialization failed; API remains not ready", {
          errorName: error?.name ?? "Error",
          errorCode: error?.code ?? "UNKNOWN"
        });
      });
  }
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;

  logger.info("Shutdown requested", { signal });
  const forceExit = setTimeout(() => {
    logger.error("Graceful shutdown deadline exceeded");
    process.exit(1);
  }, 10_000);
  forceExit.unref();

  server.close(async (error) => {
    clearTimeout(forceExit);
    try {
      await database.close();
    } catch {
      logger.error("MongoDB shutdown failed");
      process.exitCode = 1;
    }
    if (error) {
      logger.error("Graceful shutdown failed", { message: error.message });
      process.exitCode = 1;
      return;
    }
    logger.info("API bootstrap stopped");
  });
  server.closeIdleConnections?.();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
