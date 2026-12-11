import { loadConfig } from "./config.js";
import { createApp } from "./app.js";
import { logger } from "./logger.js";
import { createDatabase } from "./database/client.js";
import { ensureDatabaseSchema } from "./database/schema.js";
import { createAuthService, AuthError } from "./auth/service.js";
import { createResendMailer } from "./auth/resend-mailer.js";
import { createSmtpMailer } from "./auth/smtp-mailer.js";
import { createTenantService, TenantError } from "./tenants/service.js";
import { createOwnerSecurityService, OwnerSecurityError } from "./owner/security.js";
import { createRetentionRuntime } from "./retention/runtime.js";
import { createBackupRuntime } from "./backup/runtime.js";
import { createDatabaseWriteGate } from "./backup/write-gate.js";

const config = loadConfig();
const database = createDatabase({
  uri: config.mongodbUri,
  databaseName: config.databaseName,
  log: logger
});
let authService = null;
let tenantService = null;
let ownerSecurityService = null;
let retentionRuntime = null;
let backupRuntime = null;
let writeGate = null;
let retentionReady = false;
const readiness = async () => {
  const checks = await database.readiness();
  if (writeGate) {
    const gate = await writeGate.status();
    checks.writeGate = gate.ready ? "ok" : "unavailable";
  } else {
    checks.writeGate = "unavailable";
  }
  if (config.appEnv === "production") {
    checks.retention = retentionReady ? "ok" : "unavailable";
    checks.backup = backupRuntime?.status().ready ? "ok" : "unavailable";
  }
  return checks;
};
const authUnavailable = () => new AuthError("authentication_unavailable", 503);
const tenantUnavailable = () => new TenantError("tenant_service_unavailable", 503);
const ownerSecurityUnavailable = () => new OwnerSecurityError("owner_security_unavailable", 503);
const auth = Object.freeze({
  requestRegistrationOtp: (...args) => authService ? authService.requestRegistrationOtp(...args) : Promise.reject(authUnavailable()),
  verifyRegistrationOtp: (...args) => authService ? authService.verifyRegistrationOtp(...args) : Promise.reject(authUnavailable()),
  requestLoginOtp: (...args) => authService ? authService.requestLoginOtp(...args) : Promise.reject(authUnavailable()),
  verifyLoginOtp: (...args) => authService ? authService.verifyLoginOtp(...args) : Promise.reject(authUnavailable()),
  findActiveSession: (...args) => authService ? authService.findActiveSession(...args) : Promise.reject(authUnavailable()),
  revokeSession: (...args) => authService ? authService.revokeSession(...args) : Promise.reject(authUnavailable())
});
const tenants = Object.freeze({
  createTenant: (...args) => tenantService ? tenantService.createTenant(...args) : Promise.reject(tenantUnavailable()),
  listTenantsForUser: (...args) => tenantService ? tenantService.listTenantsForUser(...args) : Promise.reject(tenantUnavailable()),
  getTenantForUser: (...args) => tenantService ? tenantService.getTenantForUser(...args) : Promise.reject(tenantUnavailable())
});
const ownerSecurity = Object.freeze({
  beginMfaEnrollment: (...args) => ownerSecurityService ? ownerSecurityService.beginMfaEnrollment(...args) : Promise.reject(ownerSecurityUnavailable()),
  confirmMfaEnrollment: (...args) => ownerSecurityService ? ownerSecurityService.confirmMfaEnrollment(...args) : Promise.reject(ownerSecurityUnavailable()),
  createOwnerSession: (...args) => ownerSecurityService ? ownerSecurityService.createOwnerSession(...args) : Promise.reject(ownerSecurityUnavailable()),
  findOwnerSession: (...args) => ownerSecurityService ? ownerSecurityService.findOwnerSession(...args) : Promise.reject(ownerSecurityUnavailable()),
  revokeOwnerSession: (...args) => ownerSecurityService ? ownerSecurityService.revokeOwnerSession(...args) : Promise.reject(ownerSecurityUnavailable()),
  getMfaStatus: (...args) => ownerSecurityService ? ownerSecurityService.getMfaStatus(...args) : Promise.reject(ownerSecurityUnavailable())
});
const server = createApp({
  config,
  log: logger,
  readiness,
  auth,
  tenants,
  ownerSecurity,
  writeGate: {
    enterWrite: (...args) => writeGate ? writeGate.enterWrite(...args) : Promise.resolve(null)
  }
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
      .then(async (db) => {
        const result = await ensureDatabaseSchema(db);
        writeGate = createDatabaseWriteGate({ db });
        await writeGate.initialize();
        database.markSchemaReady();
        tenantService = createTenantService({ db, platformBaseDomain: config.platformBaseDomain });
        if (config.ownerEmails.length) {
          ownerSecurityService = createOwnerSecurityService({
            db,
            ownerEmails: config.ownerEmails,
            encryptionKey: config.ownerMfaEncryptionKey,
            sessionSecret: config.sessionSecret
          });
          logger.info("Owner security boundary is configured", { ownerAllowlistEntries: config.ownerEmails.length });
        } else {
          logger.warn("Owner Super Admin is disabled; configure OWNER_EMAILS and OWNER_MFA_ENCRYPTION_KEY");
        }
        if (config.emailConfigured) {
          authService = createAuthService({
            db,
            mailer: config.emailProvider === "smtp"
              ? createSmtpMailer({ host: config.smtpHost, port: config.smtpPort, secure: config.smtpSecure, user: config.smtpUser, appPassword: config.smtpAppPassword, from: config.emailFrom })
              : createResendMailer({ apiKey: config.resendApiKey, from: config.emailFrom }),
            otpPepper: config.otpPepper,
            sessionSecret: config.sessionSecret
          });
          logger.info("Email OTP authentication is configured", { provider: config.emailProvider });
        } else {
          logger.warn("Email OTP authentication is disabled; configure either Resend or secure SMTP email settings");
        }
        if (config.r2Configured) {
          backupRuntime = createBackupRuntime({
            db,
            mongoUri: config.mongodbUri,
            databaseName: config.databaseName,
            r2Config: config.r2,
            writeGate,
            log: logger,
            workerId: "stm-backup-" + process.pid,
            backupIntervalHours: config.backupIntervalHours,
            expirySweepIntervalHours: config.backupExpirySweepHours,
            onReady: async (backupStatus) => {
              if (config.retentionPurgeEnabled && retentionRuntime) {
                await retentionRuntime.queue.enqueue({
                  jobType: "tenant.retention.sweep",
                  idempotencyKey: "retention-sweep-backup-ready:" + backupStatus.lastBackupRef + ":" + (backupStatus.lastVerifiedAt?.getTime?.() ?? 0),
                  runAt: new Date()
                });
              }
            }
          });
          const backupStart = await backupRuntime.start();
          if (backupStart.ready) {
            logger.info("Phase 9 logical backup and isolated restore runtime is ready", {
              lastBackupRef: backupStart.lastBackupRef,
              nextBackupAt: backupStart.nextBackupAt?.toISOString() ?? null
            });
          } else {
            logger.error("Phase 9 backup runtime is not ready; tenant deletion remains fail-closed");
          }

          retentionRuntime = createRetentionRuntime({
            db,
            r2Config: config.r2,
            log: logger,
            workerId: "stm-retention-" + process.pid,
            writeGate,
            backupReady: () => backupRuntime?.status() ?? { ready: false }
          });
          const retentionStart = await retentionRuntime.start({ enablePurge: config.retentionPurgeEnabled });
          retentionReady = true;
          logger.info("Phase 9 retention runtime initialized", {
            restoredTenantsReconciled: retentionStart.restoreReconciliation.reconciled,
            restoredTenantsPending: retentionStart.restoreReconciliation.pending.length,
            purgeWorkerEnabled: retentionStart.purgeEnabled,
            backupReady: backupRuntime.status().ready
          });
          if (config.retentionPurgeEnabled && !backupRuntime.status().ready) {
            logger.warn("Retention worker remains fail-closed until a fresh verified backup is available");
          } else if (!config.retentionPurgeEnabled) {
            logger.info("Automatic tenant purge remains disabled by RETENTION_PURGE_ENABLED=false");
          }
        } else {
          logger.warn("Phase 9 backup and retention runtimes are disabled; configure the approved R2 bucket and credentials before enabling tenant deletion");
          if (config.retentionPurgeEnabled) {
            logger.error("RETENTION_PURGE_ENABLED cannot authorize deletion without configured and verified backup storage");
          }
        }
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
    } catch {
      logger.error("Backup scheduler shutdown failed");
      process.exitCode = 1;
    }
    try {
      await retentionRuntime?.stop();
    } catch {
      logger.error("Retention worker shutdown failed");
      process.exitCode = 1;
    }
    try {
      await backupRuntime?.stop();
    } catch {
      logger.error("Backup scheduler shutdown failed");
      process.exitCode = 1;
    }
    retentionReady = false;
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
