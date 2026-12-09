import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

function sendJson(response, statusCode, payload) {
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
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

export function createApp({ config, log, readiness = async () => ({ database: "not_configured" }) }) {
  if (!config || !log) throw new TypeError("createApp requires validated config and a logger");

  return createServer(async (request, response) => {
    const requestId = randomUUID();
    applySecurityHeaders(response, requestId);
    response.setHeader("connection", "close");

    const origin = request.headers.origin;
    if (origin) {
      if (!config.allowedOrigins?.includes(origin)) {
        sendJson(response, 403, { error: "origin_not_allowed", requestId });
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
      sendJson(response, 400, { error: "bad_request", requestId });
      return;
    }

    if (request.method === "OPTIONS") {
      response.setHeader("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
      response.setHeader("access-control-allow-headers", "content-type, x-csrf-token, idempotency-key");
      response.setHeader("access-control-max-age", "600");
      response.writeHead(204);
      response.end();
      return;
    }

    const contentLength = Number(request.headers["content-length"] ?? 0);
    if (!Number.isFinite(contentLength) || contentLength < 0 || contentLength > config.maxRequestBytes) {
      sendJson(response, 413, { error: "payload_too_large", requestId });
      request.destroy();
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
