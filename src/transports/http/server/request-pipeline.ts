/**
 * mysql-mcp - HTTP Transport Request Pipeline Helpers
 *
 * Extracted from http-transport.ts to keep modules modular.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { validateAuth, formatOAuthError } from "../../../auth/middleware.js";
import type { AuthenticatedContext } from "../../../auth/middleware.js";
import type { HttpTransportConfig, RateLimitEntry } from "../types.js";
import { checkRateLimit, verifyBearerToken, type RateLimitRedisClient } from "../security.js";
import { metrics } from "../../../observability/metrics/index.js";
import { isPublicPath } from "./utils.js";

/**
 * Strictly parse a positive safe integer environment variable.
 */
export function parsePositiveIntEnv(
  raw: string | undefined,
  fallback: number,
): number {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export { buildAllowedHosts } from "./allowed-hosts.js";

const ERR_INVALID_CONTENT_LENGTH_JSON = JSON.stringify({
  error: "bad_request",
  error_description: "Invalid Content-Length header.",
});
const ERR_RATE_LIMIT_JSON = JSON.stringify({
  error: "rate_limit_exceeded",
  error_description: "Too many requests. Please try again later.",
});
const ERR_BEARER_REQUIRED_JSON = JSON.stringify({
  error: "unauthorized",
  error_description: "Bearer token required",
});
const ERR_INVALID_BEARER_JSON = JSON.stringify({
  error: "unauthorized",
  error_description: "Invalid bearer token",
});
const ERR_OAUTH_MISCONFIGURED_JSON = JSON.stringify({
  error: "server_error",
  error_description: "OAuth resource server misconfigured: missing tokenValidator",
});

/**
 * Wrap `res.write` and `res.end` to track outbound HTTP byte volume.
 */
export function attachByteTracking(
  req: IncomingMessage,
  res: ServerResponse,
  rxBytes: number,
): void {
  let txBytes = 0;
  const origWrite: typeof res.write = res.write.bind(res);
  const origEnd: typeof res.end = res.end.bind(res);

  const trackedWrite: typeof res.write = (
    chunk: unknown,
    encodingOrCb?: BufferEncoding | ((error: Error | null | undefined) => void),
    cb?: (error: Error | null | undefined) => void,
  ): boolean => {
    if (typeof chunk === "string") {
      txBytes += Buffer.byteLength(chunk);
    } else if (chunk instanceof Uint8Array) {
      txBytes += chunk.byteLength;
    }
    if (typeof encodingOrCb === "function") {
      return origWrite(chunk, encodingOrCb);
    }
    if (encodingOrCb !== undefined) {
      return cb !== undefined
        ? origWrite(chunk, encodingOrCb, cb)
        : origWrite(chunk, encodingOrCb);
    }
    return cb !== undefined ? origWrite(chunk, cb) : origWrite(chunk);
  };

  const trackedEnd: typeof res.end = (
    chunk?: unknown,
    encodingOrCb?: BufferEncoding | (() => void),
    cb?: () => void,
  ): ServerResponse => {
    if (typeof chunk === "string") {
      txBytes += Buffer.byteLength(chunk);
    } else if (chunk instanceof Uint8Array) {
      txBytes += chunk.byteLength;
    }
    if (typeof chunk === "function") {
      return origEnd(() => {
        Reflect.apply(chunk, res, []);
      });
    }
    if (encodingOrCb !== undefined) {
      if (typeof encodingOrCb === "function") {
        return origEnd(chunk, encodingOrCb);
      }
      return cb !== undefined
        ? origEnd(chunk, encodingOrCb, cb)
        : origEnd(chunk, encodingOrCb);
    }
    if (cb !== undefined) {
      return origEnd(chunk, cb);
    }
    return chunk !== undefined ? origEnd(chunk) : origEnd();
  };

  res.write = trackedWrite;
  res.end = trackedEnd;
  res.on("finish", () => {
    metrics.recordHttpTransportBytes(rxBytes, txBytes);
    // [SIDE-EFFECT]: Drain unread request bytes on finish so early 401/403/413 responses do not poison keep-alive sockets.
    req.resume();
  });
}

/**
 * Validate numeric Content-Length header against `maxBodySize`.
 */
export function parseAndValidateContentLength(
  req: IncomingMessage,
  res: ServerResponse,
  maxBodySize: number,
): { valid: true; rxBytes: number } | { valid: false } {
  const rawHeader = req.headers["content-length"];
  if (rawHeader === undefined) {
    return { valid: true, rxBytes: 0 };
  }
  const firstHeader: unknown = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  const headerValue: string | undefined =
    typeof firstHeader === "string" ? firstHeader : undefined;
  if (headerValue === undefined || !/^\d+$/.test(headerValue)) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(ERR_INVALID_CONTENT_LENGTH_JSON);
    metrics.recordHttpError(400);
    return { valid: false };
  }
  const rxBytes = Number.parseInt(headerValue, 10);
  if (rxBytes > maxBodySize) {
    res.writeHead(413, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        error: "payload_too_large",
        error_description: `Request body exceeds maximum size of ${String(maxBodySize)} bytes.`,
      }),
    );
    metrics.recordHttpError(413);
    return { valid: false };
  }
  return { valid: true, rxBytes };
}

/**
 * Enforce rate limit and emit HTTP 429 on exhaustion.
 */
export async function checkRateLimitOrRespond(
  req: IncomingMessage,
  res: ServerResponse,
  config: HttpTransportConfig,
  rateLimitMap: Map<string, RateLimitEntry>,
  redisClient?: RateLimitRedisClient,
): Promise<boolean> {
  const rateLimitResult = await checkRateLimit(
    req,
    config,
    rateLimitMap,
    redisClient,
  );
  if (rateLimitResult.allowed) {
    return true;
  }
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (rateLimitResult.retryAfterSeconds !== undefined) {
    headers["Retry-After"] = String(rateLimitResult.retryAfterSeconds);
  }
  res.writeHead(429, headers);
  res.end(ERR_RATE_LIMIT_JSON);
  metrics.recordHttpError(429);
  return false;
}

function authenticateSimpleBearer(
  req: IncomingMessage,
  res: ServerResponse,
  authToken: string | undefined,
): boolean {
  const authHeader = req.headers.authorization;
  if (authHeader === undefined || !/^Bearer\s+/i.test(authHeader)) {
    res.writeHead(401, {
      "Content-Type": "application/json",
      "WWW-Authenticate": 'Bearer realm="mysql-mcp"',
    });
    res.end(ERR_BEARER_REQUIRED_JSON);
    metrics.recordHttpError(401);
    return false;
  }
  if (authToken === undefined || !verifyBearerToken(authHeader, authToken)) {
    res.writeHead(401, {
      "Content-Type": "application/json",
      "WWW-Authenticate": 'Bearer realm="mysql-mcp", error="invalid_token"',
    });
    res.end(ERR_INVALID_BEARER_JSON);
    metrics.recordHttpError(401);
    return false;
  }
  return true;
}

async function authenticateOAuth(
  req: IncomingMessage,
  res: ServerResponse,
  config: HttpTransportConfig,
): Promise<{ ok: true; context: AuthenticatedContext } | { ok: false }> {
  if (config.tokenValidator === undefined) {
    return { ok: false };
  }
  try {
    const context = await validateAuth(req.headers.authorization, {
      tokenValidator: config.tokenValidator,
      required: true,
    });
    return { ok: true, context };
  } catch (error) {
    const { status, wwwAuthenticate, body } = formatOAuthError(error);
    res.writeHead(status, {
      "Content-Type": "application/json",
      "WWW-Authenticate": wwwAuthenticate ?? "Bearer",
    });
    metrics.recordHttpError(status);
    res.end(JSON.stringify(body));
    return { ok: false };
  }
}

/**
 * Authenticate an HTTP request against simple bearer token or OAuth resource server.
 */
export async function authenticateRequest(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  config: HttpTransportConfig,
): Promise<{ ok: true; context?: AuthenticatedContext } | { ok: false }> {
  if (isPublicPath(pathname, config.publicPaths)) {
    return { ok: true };
  }
  if (config.authToken && !config.resourceServer) {
    return authenticateSimpleBearer(req, res, config.authToken)
      ? { ok: true }
      : { ok: false };
  }
  if (config.resourceServer) {
    if (!config.tokenValidator) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(ERR_OAUTH_MISCONFIGURED_JSON);
      return { ok: false };
    }
    const oauthResult = await authenticateOAuth(req, res, config);
    return oauthResult.ok
      ? { ok: true, context: oauthResult.context }
      : { ok: false };
  }
  return { ok: true };
}
