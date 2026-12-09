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
  response.setHeader("content-security-policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  response.setHeader("x-request-id", requestId);
}

export function createApp({ config, log }) {
  if (!config || !log) {
    throw new TypeError("createApp requires validated config and a logger");
  }

  return createServer((request, response) => {
    const requestId = randomUUID();
    applySecurityHeaders(response, requestId);
    response.setHeader("connection", "close");

    let pathname;
    try {
      pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    } catch {
      sendJson(response, 400, { error: "bad_request", requestId });
      return;
    }

    if (request.method === "GET" && pathname === "/healthz") {
      sendJson(response, 200, {
        status: "ok",
        service: "strong-think-mastermind-api",
        requestId
      });
      log.info("Health check", { requestId });
      return;
    }

    if (request.method === "GET" && pathname === "/readyz") {
      // Do not report ready until a real database connection check exists.
      const database = config.mongodbUri ? "connection_not_checked" : "not_configured";
      sendJson(response, 503, {
        status: "not_ready",
        service: "strong-think-mastermind-api",
        checks: { database },
        requestId
      });
      return;
    }

    sendJson(response, 404, { error: "not_found", requestId });
  }).on("clientError", (error, socket) => {
    log.warn("Malformed client request", { code: error.code ?? "UNKNOWN" });
    if (socket.writable) {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    }
  });
}
