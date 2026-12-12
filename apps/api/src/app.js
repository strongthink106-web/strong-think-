import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

const ALLOWED_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const ALLOW_METHODS_HEADER = "GET, POST, PUT, PATCH, DELETE, OPTIONS";

function sendJson(response, statusCode, payload, headers = {}) {
  if (response.headersSent || response.destroyed) return;
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers
  });
  response.end(JSON.stringify(payload));
}

function applySecurityHeaders(response, requestId) {
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("x-frame-options", "DENY");
  response.setHeader("referrer-policy", "no-referrer");
  response.setHeader("permissions-policy", "camera=(), microphone=(), geolocation=()");
  response.setHeader("content-security-policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  response.setHeader("cross-origin-resource-policy", "same-origin");
  response.setHeader("x-request-id", requestId);
}

function declaredBodyLength(request) {
  const raw = request.headers["content-length"];
  if (raw === undefined) return null;
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return NaN;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : NaN;
}

async function enforceBodyLimit(request, response, maxBytes, requestId) {
  const declaredLength = declaredBodyLength(request);
  if (Number.isNaN(declaredLength)) {
    sendJson(response, 400, { error: "bad_request", requestId }, { connection: "close" });
    response.once("finish", () => request.destroy());
    return false;
  }
  if (declaredLength !== null && declaredLength > maxBytes) {
    sendJson(response, 413, { error: "payload_too_large", requestId }, { connection: "close" });
    response.once("finish", () => request.destroy());
    return false;
  }

  let received = 0;
  const chunks = [];
  try {
    for await (const chunk of request) {
      received += chunk.length;
      chunks.push(Buffer.from(chunk));
      if (received > maxBytes) {
        sendJson(response, 413, { error: "payload_too_large", requestId }, { connection: "close" });
        response.once("finish", () => request.destroy());
        return false;
      }
    }
  } catch {
    if (!response.headersSent) {
      sendJson(response, 400, { error: "bad_request", requestId }, { connection: "close" });
    }
    return false;
  }

  if (declaredLength !== null && received !== declaredLength) {
    sendJson(response, 400, { error: "bad_request", requestId });
    return false;
  }
  return Buffer.concat(chunks);
}

function parseJsonBody(buffer) {
  if (!buffer.length) return {};
  try {
    const value = JSON.parse(buffer.toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function readCookie(request, cookieName) {
  const cookie = request.headers.cookie ?? "";
  for (const part of cookie.split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === cookieName) {
      try { return decodeURIComponent(value.join("=")); }
      catch { return ""; }
    }
  }
  return "";
}

function readSessionCookie(request) {
  return readCookie(request, "__Host-stm_session");
}

function readOwnerSessionCookie(request) {
  return readCookie(request, "__Host-stm_owner_session");
}

export function createApp({ config, log, readiness = async () => ({ database: "not_configured" }), auth, tenants, ownerSecurity, writeGate, media, mediaAccess }) {
  if (!config || !log) throw new TypeError("createApp requires validated config and a logger");

  return createServer(async (request, response) => {
    const requestId = randomUUID();
    applySecurityHeaders(response, requestId);
    response.setHeader("connection", "close");

    if (writeGate && ["POST", "PUT", "PATCH", "DELETE"].includes(request.method ?? "")) {
      let releaseWrite;
      try {
        releaseWrite = await writeGate.enterWrite();
      } catch {
        sendJson(response, 503, { error: "platform_write_gate_unavailable", requestId }, { "retry-after": "30" });
        return;
      }
      if (typeof releaseWrite !== "function") {
        sendJson(response, 503, { error: "platform_maintenance", requestId }, { "retry-after": "30" });
        return;
      }
      let released = false;
      const releaseOnce = () => {
        if (released) return;
        released = true;
        Promise.resolve(releaseWrite()).catch(() => {
          log.error("Platform write-gate lease release failed", { requestId });
        });
      };
      response.once("finish", releaseOnce);
      response.once("close", releaseOnce);
    }

    const origin = request.headers.origin;
    if (origin) {
      if (!config.allowedOrigins?.includes(origin)) {
        sendJson(response, 403, { error: "origin_not_allowed", requestId }, { connection: "close" });
        response.once("finish", () => request.destroy());
        return;
      }
      response.setHeader("access-control-allow-origin", origin);
      response.setHeader("vary", "Origin");
      response.setHeader("access-control-allow-credentials", "true");
    }

    let pathname;
    try {
      pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    } catch {
      sendJson(response, 400, { error: "bad_request", requestId }, { connection: "close" });
      response.once("finish", () => request.destroy());
      return;
    }

    // Cookie-authenticated state changes require a browser Origin on the exact
    // allowlist. SameSite=Lax remains defense in depth; missing Origin is not trusted.
    const isSessionMutation = request.method !== "GET" && request.method !== "HEAD" &&
      request.method !== "OPTIONS" &&
      (pathname === "/auth/logout" || pathname === "/tenants" || pathname.startsWith("/tenants/") || pathname.startsWith("/owner/") || pathname.startsWith("/media/"));
    if (isSessionMutation && (!origin || !config.allowedOrigins?.includes(origin))) {
      sendJson(response, 403, { error: "origin_not_allowed", requestId }, { connection: "close" });
      response.once("finish", () => request.destroy());
      return;
    }

    if (!ALLOWED_METHODS.has(request.method ?? "")) {
      sendJson(response, 405, { error: "method_not_allowed", requestId }, {
        allow: ALLOW_METHODS_HEADER,
        connection: "close"
      });
      response.once("finish", () => request.destroy());
      return;
    }

    const mediaUpload = pathname.startsWith("/media/") && request.method === "POST";
    const requestBody = await enforceBodyLimit(request, response, mediaUpload ? (config.maxMediaUploadBytes ?? 268_435_456) : config.maxRequestBytes, requestId);
    if (requestBody === false) return;

    if (request.method === "OPTIONS") {
      response.setHeader("access-control-allow-methods", ALLOW_METHODS_HEADER);
      response.setHeader("access-control-allow-headers", "content-type, x-csrf-token, idempotency-key, x-media-file-name");
      response.setHeader("access-control-max-age", "600");
      response.writeHead(204);
      response.end();
      return;
    }


    if (pathname.startsWith("/auth/")) {
      if (!auth) {
        sendJson(response, 503, { error: "authentication_unavailable", requestId });
        return;
      }
      const body = parseJsonBody(requestBody);
      if (request.method === "POST" && ["/auth/register", "/auth/verify", "/auth/login", "/auth/login/verify"].includes(pathname) && body === null) {
        sendJson(response, 400, { error: "invalid_json", requestId });
        return;
      }
      try {
        if (request.method === "POST" && pathname === "/auth/register") {
          const result = await auth.requestRegistrationOtp(body.email, body.language === "bn" ? "bn" : "en");
          sendJson(response, 202, { status: "verification_sent", expiresInSeconds: result.expiresInSeconds, requestId });
          return;
        }
        if (request.method === "POST" && pathname === "/auth/login") {
          const result = await auth.requestLoginOtp(body.email, body.language === "bn" ? "bn" : "en");
          sendJson(response, 202, { status: "verification_sent", expiresInSeconds: result.expiresInSeconds, requestId });
          return;
        }
        if (request.method === "POST" && ["/auth/verify", "/auth/login/verify"].includes(pathname)) {
          const verify = pathname === "/auth/verify" ? auth.verifyRegistrationOtp : auth.verifyLoginOtp;
          const result = await verify({ email: body.email, otp: body.otp });
          const maxAge = Math.max(0, Math.floor((result.expiresAt.getTime() - Date.now()) / 1000));
          const cookie = "__Host-stm_session=" + encodeURIComponent(result.sessionToken) + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=" + maxAge;
          response.setHeader("set-cookie", cookie);
          sendJson(response, 200, { user: result.user, requestId });
          return;
        }
        if (request.method === "GET" && pathname === "/auth/me") {
          if (request.method === "POST" && pathname === "/owner/logout") {
          const token = readOwnerSessionCookie(request);
          if (token) await ownerSecurity.revokeOwnerSession(token);
          response.setHeader("set-cookie", "__Host-stm_owner_session=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0");
          sendJson(response, 200, { status: "logged_out", requestId });
          return;
        }

        const session = await auth.findActiveSession(readSessionCookie(request));
          if (!session) {
            sendJson(response, 401, { error: "unauthenticated", requestId });
            return;
          }
          sendJson(response, 200, { user: { id: session.userId, email: session.email }, requestId });
          return;
        }
        if (request.method === "POST" && pathname === "/auth/logout") {
          const sessionToken = readSessionCookie(request);
          if (sessionToken) await auth.revokeSession(sessionToken);
          response.setHeader("set-cookie", "__Host-stm_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0");
          sendJson(response, 200, { status: "logged_out", requestId });
          return;
        }
      } catch (error) {
        const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
        const code = typeof error?.code === "string" && /^[a-z0-9_]+$/.test(error.code) ? error.code : "authentication_failed";
        if (status >= 500) log.error("Authentication operation failed", { requestId, errorName: error?.name ?? "Error" });
        sendJson(response, status, { error: code, requestId });
        return;
      }
    }

    if (pathname === "/owner" || pathname.startsWith("/owner/")) {
      if (!auth || !ownerSecurity) {
        sendJson(response, 503, { error: "owner_security_unavailable", requestId });
        return;
      }
      const body = parseJsonBody(requestBody);
      if (request.method === "POST" && body === null) {
        sendJson(response, 400, { error: "invalid_json", requestId });
        return;
      }
      try {
        if (request.method === "GET" && pathname === "/owner/me") {
          const owner = await ownerSecurity.findOwnerSession(readOwnerSessionCookie(request));
          if (!owner) {
            sendJson(response, 401, { error: "owner_unauthenticated", requestId });
            return;
          }
          sendJson(response, 200, { owner, requestId });
          return;
        }

        if (request.method === "POST" && pathname === "/owner/logout") {
          const token = readOwnerSessionCookie(request);
          if (token) await ownerSecurity.revokeOwnerSession(token);
          response.setHeader("set-cookie", "__Host-stm_owner_session=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0");
          sendJson(response, 200, { status: "logged_out", requestId });
          return;
        }

        const session = await auth.findActiveSession(readSessionCookie(request));
        if (!session) {
          sendJson(response, 401, { error: "unauthenticated", requestId });
          return;
        }

        if (request.method === "GET" && pathname === "/owner/mfa/status") {
          const status = await ownerSecurity.getMfaStatus({ userId: session.userId, email: session.email });
          sendJson(response, 200, { mfa: status, requestId });
          return;
        }
        if (request.method === "POST" && pathname === "/owner/mfa/enroll") {
          const enrollment = await ownerSecurity.beginMfaEnrollment({ userId: session.userId, email: session.email });
          sendJson(response, 201, { enrollment, requestId });
          return;
        }
        if (request.method === "POST" && pathname === "/owner/mfa/confirm") {
          const result = await ownerSecurity.confirmMfaEnrollment({ userId: session.userId, email: session.email, code: body.code });
          sendJson(response, 200, { status: "mfa_enabled", ...result, requestId });
          return;
        }
        if (request.method === "POST" && pathname === "/owner/session") {
          const result = await ownerSecurity.createOwnerSession({ userId: session.userId, email: session.email, code: body.code });
          const maxAge = Math.max(0, Math.floor((result.expiresAt.getTime() - Date.now()) / 1000));
          response.setHeader("set-cookie", "__Host-stm_owner_session=" + encodeURIComponent(result.token) + "; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=" + maxAge);
          sendJson(response, 200, { owner: result.owner, expiresAt: result.expiresAt, requestId });
          return;
        }
        sendJson(response, 404, { error: "not_found", requestId });
      } catch (error) {
        const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
        const code = typeof error?.code === "string" && /^[a-z0-9_]+$/.test(error.code) ? error.code : "owner_security_failed";
        if (status >= 500) log.error("Owner security operation failed", { requestId, errorName: error?.name ?? "Error" });
        sendJson(response, status, { error: code, requestId });
      }
      return;
    }

    if (pathname === "/tenants" || pathname.startsWith("/tenants/")) {
      if (!auth || !tenants) {
        sendJson(response, 503, { error: "tenant_service_unavailable", requestId });
        return;
      }
      if (request.method === "POST" && pathname === "/tenants" && parseJsonBody(requestBody) === null) {
        sendJson(response, 400, { error: "invalid_json", requestId });
        return;
      }
      try {
        const session = await auth.findActiveSession(readSessionCookie(request));
        if (!session) {
          sendJson(response, 401, { error: "unauthenticated", requestId });
          return;
        }
        if (request.method === "GET" && pathname === "/tenants") {
          const items = await tenants.listTenantsForUser(session.userId);
          sendJson(response, 200, { items, requestId });
          return;
        }
        if (request.method === "POST" && pathname === "/tenants") {
          const body = parseJsonBody(requestBody);
          const tenant = await tenants.createTenant({
            ownerUserId: session.userId,
            name: body.name,
            slug: body.slug,
            category: body.category
          });
          sendJson(response, 201, { tenant, requestId });
          return;
        }
        const match = pathname.match(/^\/tenants\/([a-f0-9]{24})$/i);
        if (request.method === "GET" && match) {
          const tenant = await tenants.getTenantForUser({
            ownerUserId: session.userId,
            tenantId: match[1]
          });
          if (!tenant) {
            sendJson(response, 404, { error: "tenant_not_found", requestId });
            return;
          }
          sendJson(response, 200, { tenant, requestId });
          return;
        }
        sendJson(response, 404, { error: "not_found", requestId });
      } catch (error) {
        const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
        const code = typeof error?.code === "string" && /^[a-z0-9_]+$/.test(error.code) ? error.code : "tenant_operation_failed";
        if (status >= 500) log.error("Tenant operation failed", { requestId, errorName: error?.name ?? "Error" });
        sendJson(response, status, { error: code, requestId });
      }
      return;
    }

    if (pathname === "/media" || pathname.startsWith("/media/")) {
      if (!media || !mediaAccess || !auth || (typeof media.isAvailable === "function" && !media.isAvailable())) {
        sendJson(response, 503, { error: "media_service_unavailable", requestId });
        return;
      }
      const segments = pathname.split("/").filter(Boolean);
      if ((segments.length !== 2 && segments.length !== 3) || segments[0] !== "media" ||
          !/^[a-f0-9]{24}$/i.test(segments[1]) ||
          (segments[2] !== undefined && !/^[a-f0-9]{24}$/i.test(segments[2]))) {
        sendJson(response, 404, { error: "not_found", requestId });
        return;
      }
      const tenantId = segments[1];
      const assetId = segments[2] ?? null;
      try {
        const session = await auth.findActiveSession(readSessionCookie(request));
        if (!session) {
          sendJson(response, 401, { error: "unauthenticated", requestId });
          return;
        }
        const permission = request.method === "POST" || request.method === "DELETE" ? "media:manage" : "media:read";
        const entitlement = await mediaAccess({ userId: session.userId, tenantId, permission });
        if (!entitlement || !["standard", "premium"].includes(entitlement.plan)) {
          sendJson(response, 403, { error: "media_entitlement_unavailable", requestId });
          return;
        }
        if (request.method === "GET" && !assetId && new URL(request.url ?? "/", "http://localhost").searchParams.get("view") === "usage") {
          const usage = await media.usage({ tenantId: entitlement.tenantId, plan: entitlement.plan });
          sendJson(response, 200, { usage, requestId });
          return;
        }
        if (request.method === "GET" && !assetId) {
          const result = await media.list({ tenantId: entitlement.tenantId });
          sendJson(response, 200, { ...result, requestId });
          return;
        }
        if (request.method === "POST" && !assetId) {
          const fileName = request.headers["x-media-file-name"];
          const mimeType = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
          const result = await media.upload({ tenantId: entitlement.tenantId, plan: entitlement.plan, fileName, mimeType, body: requestBody });
          sendJson(response, 201, { media: result, requestId });
          return;
        }
        if (request.method === "GET" && assetId) {
          const result = await media.get({ tenantId: entitlement.tenantId, assetId });
          const safeFileName = encodeURIComponent(result.fileName).replace(/[!'()*]/g, (character) => "%" + character.charCodeAt(0).toString(16).toUpperCase());
          response.writeHead(200, {
            "content-type": result.contentType,
            "content-length": String(result.contentLength),
            "content-disposition": "attachment; filename*=UTF-8''" + safeFileName,
            "cache-control": "private, no-store",
            "x-content-type-options": "nosniff"
          });
          if (Buffer.isBuffer(result.body)) response.end(result.body);
          else result.body.pipe(response);
          return;
        }
        if (request.method === "DELETE" && assetId) {
          const result = await media.remove({ tenantId: entitlement.tenantId, assetId, plan: entitlement.plan });
          sendJson(response, 200, { ...result, requestId });
          return;
        }
        sendJson(response, 405, { error: "method_not_allowed", requestId }, { allow: "GET, POST, DELETE" });
      } catch (error) {
        const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
        const code = typeof error?.code === "string" && /^[a-z0-9_]+$/.test(error.code) ? error.code : "media_operation_failed";
        if (status >= 500) log.error("Media operation failed", { requestId, errorName: error?.name ?? "Error" });
        sendJson(response, status, { error: code, requestId });
      }
      return;
    }

    if (request.method === "GET" && pathname === "/healthz") {
      sendJson(response, 200, {
        status: "ok",
        service: "strong-think-mastermind-api",
        requestId
      });
      return;
    }

    if (request.method === "GET" && pathname === "/readyz") {
      try {
        const checks = await readiness();
        const ready = checks && Object.values(checks).every((value) => value === "ok");
        sendJson(response, ready ? 200 : 503, {
          status: ready ? "ready" : "not_ready",
          service: "strong-think-mastermind-api",
          checks: checks ?? { database: "not_configured" },
          requestId
        });
      } catch {
        sendJson(response, 503, {
          status: "not_ready",
          service: "strong-think-mastermind-api",
          checks: { dependency: "unavailable" },
          requestId
        });
        log.warn("Readiness dependency check failed", { requestId });
      }
      return;
    }

    sendJson(response, 404, { error: "not_found", requestId });
  }).on("clientError", (error, socket) => {
    log.warn("Malformed client request", { code: error.code ?? "UNKNOWN" });
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });
}
