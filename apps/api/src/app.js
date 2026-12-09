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
  try {
    for await (const chunk of request) {
      received += chunk.length;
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
  return true;
}

export function createApp({ config, log, readiness = async () => ({ database: "not_configured" }) }) {
  if (!config || !log) throw new TypeError("createApp requires validated config and a logger");

  return createServer(async (request, response) => {
    const requestId = randomUUID();
    applySecurityHeaders(response, requestId);
    response.setHeader("connection", "close");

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

    if (!ALLOWED_METHODS.has(request.method ?? "")) {
      sendJson(response, 405, { error: "method_not_allowed", requestId }, {
        allow: ALLOW_METHODS_HEADER,
        connection: "close"
      });
      response.once("finish", () => request.destroy());
      return;
    }

    const bodyWithinLimit = await enforceBodyLimit(request, response, config.maxRequestBytes, requestId);
    if (!bodyWithinLimit) return;

    if (request.method === "OPTIONS") {
      response.setHeader("access-control-allow-methods", ALLOW_METHODS_HEADER);
      response.setHeader("access-control-allow-headers", "content-type, x-csrf-token, idempotency-key");
      response.setHeader("access-control-max-age", "600");
      response.writeHead(204);
      response.end();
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
