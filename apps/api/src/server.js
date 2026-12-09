import { loadConfig } from "./config.js";
import { createApp } from "./app.js";
import { logger } from "./logger.js";

const config = loadConfig();
const server = createApp({ config, log: logger });

server.listen(config.port, config.host, () => {
  logger.info("API bootstrap listening", {
    host: config.host,
    port: config.port,
    environment: config.appEnv
  });
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;

  logger.info("Shutdown requested", { signal });
  server.close((error) => {
    if (error) {
      logger.error("Graceful shutdown failed", { message: error.message });
      process.exitCode = 1;
      return;
    }
    logger.info("API bootstrap stopped");
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
