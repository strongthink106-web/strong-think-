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
import { createDatabaseWriteGate } from "./backup/write-gate.js";
import { createBackupRuntime } from "./backup/runtime.js";
import { createTenantAccessService } from "./authorization/tenant-access.js";
import { createMediaService } from "./media/service.js";
import { createMediaProcessor } from "./media/processor.js";
import { createR2ObjectStorage } from "./storage/r2-object-storage.js";
import { createAuditService } from "./audit/service.js";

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
let mediaService = null;
let tenantAccessService = null;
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
    // Backup readiness is granted only by a fresh R2 archive whose isolated restore
    // and checksum verification have completed successfully.
    checks.backup = backupRuntime?.status().ready ? "ok" : "unavailable";
    checks.media = mediaService ? "ok" : "unavailable";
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
  media: Object.freeze({
    isAvailable: () => Boolean(mediaService),
    upload: (...args) => mediaService ? mediaService.upload(...args) : Promise.reject(new Error("media_service_unavailable")),
    list: (...args) => mediaService ? mediaService.list(...args) : Promise.reject(new Error("media_service_unavailable")),
    usage: (...args) => mediaService ? mediaService.usage(...args) : Promise.reject(new Error("media_service_unavailable")),
    get: (...args) => mediaService ? mediaService.get(...args) : Promise.reject(new Error("media_service_unavailable")),
    remove: (...args) => mediaService ? mediaService.remove(...args) : Promise.reject(new Error("media_service_unavailable"))
  }),
  mediaAccess: async ({ userId, tenantId, permission }) => {
    if (!tenantAccessService) throw new Error("media_access_unavailable");
    const context = await tenantAccessService.authorizeTenantAccess({ userId, tenantId, permission });
    const subscription = await database.getDb().collection("subscriptions").findOne({
      tenantId: context.tenantId,
      status: { $in: ["active", "trial"] },
      plan: { $in: ["standard", "premium"] },
      expiresAt: { $gt: new Date() }
    }, { projection: { plan: 1, _id: 0 } });
    if (!subscription) {
      const error = new Error("media_entitlement_unavailable");
      error.code = "media_entitlement_unavailable";
      error.statusCode = 403;
      throw error;
    }
    return { tenantId: context.tenantId, plan: subscription.plan };
  },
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
        tenantAccessService = createTenantAccessService({ db });
        if (config.r2Configured) {
          const mediaStorage = createR2ObjectStorage(config.r2);
          const mediaAudit = createAuditService({ db });
          mediaService = createMediaService({
            db,
            storage: mediaStorage,
            processor: createMediaProcessor(),
            onQuotaThreshold: async (event) => mediaAudit.recordEvent({
              eventType: "media.quota.threshold",
              tenantId: event.tenantId,
              payload: {
                level: event.level,
                percent: event.percent,
                usedBytes: event.usedBytes,
                limitBytes: event.limitBytes,
                imageCount: event.imageCount,
                videoCount: event.videoCount
              },
              dedupeKey: "media.quota:" + event.tenantId.toHexString() + ":" + event.level + ":" + new Date().toISOString().slice(0, 10)
            })
          });
          logger.info("Media storage service initialized with private R2 object storage and server-side image/video processing");
        } else {
          logger.warn("Media APIs are disabled until private R2 object storage is configured");
        }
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
        if (config.backupR2Configured) {
          backupRuntime = createBackupRuntime({
            db,
            mongoUri: config.mongodbUri,
            databaseName: config.databaseName,
            r2Config: config.backupR2,
            writeGate,
            log: logger,
            workerId: "stm-backup-" + process.pid,
            backupIntervalHours: config.backupIntervalHours,
            expirySweepIntervalHours: config.backupExpirySweepHours,
            onReady: async (backupState) => {
              if (config.retentionPurgeEnabled && backupState.ready && retentionRuntime) {
                const enabled = await retentionRuntime.enablePurge();
                if (enabled) logger.info("Tenant retention purge enabled after verified production backup readiness", {
                  backupRef: backupState.lastBackupRef
                });
              }
            }
          });
          const backupStart = await backupRuntime.start();
          retentionRuntime = createRetentionRuntime({
            db,
            r2Config: config.r2,
            log: logger,
            workerId: "stm-retention-" + process.pid,
            writeGate,
            backupReady: () => backupRuntime?.status() ?? ({ ready: false })
          });
          const retentionStart = await retentionRuntime.start({
            enablePurge: config.retentionPurgeEnabled && backupStart.ready
          });
          retentionReady = true;
          logger.info("Phase 9 backup and retention runtimes initialized", {
            backupReady: backupStart.ready,
            backupRef: backupStart.lastBackupRef,
            restoredTenantsReconciled: retentionStart.restoreReconciliation.reconciled,
            restoredTenantsPending: retentionStart.restoreReconciliation.pending.length,
            purgeWorkerEnabled: retentionStart.purgeEnabled
          });
          if (config.retentionPurgeEnabled && !backupStart.ready) {
            logger.error("Tenant purge remains disabled until the production R2 archive and isolated restore drill pass");
          }
        } else {
          logger.warn("Phase 9 backup and retention runtimes are disabled; configure all R2 credentials before enabling production backup, restore or tenant deletion.");
          if (config.retentionPurgeEnabled) {
            logger.error("RETENTION_PURGE_ENABLED cannot authorize deletion without a verified production backup and isolated restore");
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
      await retentionRuntime?.stop();
    } catch {
      logger.error("Retention worker shutdown failed");
      process.exitCode = 1;
    }
    retentionReady = false;
    try {
      await backupRuntime?.stop();
    } catch {
      logger.error("Backup scheduler shutdown failed");
      process.exitCode = 1;
    }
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
