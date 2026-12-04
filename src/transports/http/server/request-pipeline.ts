/**
 * mysql-mcp - HTTP Transport Request Pipeline Helpers
 *
 * Extracted from http-transport.ts to keep modules modular and under 450 lines.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import type { RedisClientType } from "redis";
import { validateAuth, formatOAuthError } from "../../../auth/middleware.js";
import type { AuthenticatedContext } from "../../../auth/middleware.js";
import type { HttpTransportConfig, RateLimitEntry } from "../types.js";
import { checkRateLimit, verifyBearerToken } from "../security.js";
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

/**
 * Build host header allowlist for DNS-rebinding protection.
 */
export function buildAllowedHosts(config: HttpTransportConfig): string[] {
  if (config.allowedHosts !== undefined) {
    return Array.from(new Set(config.allowedHosts));
  }
  const hosts = ["localhost", "127.0.0.1", "[::1]"];
  if (
    config.host !== undefined &&
    config.host !== "" &&
    config.host !== "0.0.0.0" &&
    config.host !== "::" &&
    !hosts.includes(config.host)
  ) {
    hosts.push(config.host);
  }
  const envHosts = process.env["ALLOWED_HOSTS"];
  if (envHosts !== undefined && envHosts.trim() !== "") {
    for (const raw of envHosts.split(",")) {
      const trimmed = raw.trim();
      if (trimmed !== "" && !hosts.includes(trimmed)) {
        hosts.push(trimmed);
      }
    }
  }
  return hosts;
}

/**
 * Wrap `res.write` and `res.end` to track outbound HTTP byte volume.
 */
export function attachByteTracking(
  req: IncomingMessage,
  res: ServerResponse,
  rxBytes: number,
): void {
  let txBytes = 0;
  const origWrite: unknown = Reflect.get(res, "write");
  const origEnd: unknown = Reflect.get(res, "end");
  const rawWrite = (...args: unknown[]): boolean => {
    if (typeof origWrite !== "function") return false;
    const r: unknown = Reflect.apply(origWrite, res, args);
    return r === true;
  };
  const rawEnd = (...args: unknown[]): ServerResponse => {
    if (typeof origEnd === "function") Reflect.apply(origEnd, res, args);
    return res;
  };

  const trackedWrite: typeof res.write = (
    chunk: unknown,
    encodingOrCb?: unknown,
    cb?: unknown,
  ): boolean => {
    if (
      typeof chunk === "string" ||
      Buffer.isBuffer(chunk) ||
      chunk instanceof Uint8Array
    ) {
      txBytes += Buffer.byteLength(chunk);
    }
    return cb !== undefined
      ? rawWrite(chunk, encodingOrCb, cb)
      : encodingOrCb !== undefined
        ? rawWrite(chunk, encodingOrCb)
        : rawWrite(chunk);
  };

  const trackedEnd: typeof res.end = (
    chunk?: unknown,
    encodingOrCb?: unknown,
    cb?: unknown,
  ): ServerResponse => {
    if (
      typeof chunk === "string" ||
      Buffer.isBuffer(chunk) ||
      chunk instanceof Uint8Array
    ) {
      txBytes += Buffer.byteLength(chunk);
    }
    return cb !== undefined
      ? rawEnd(chunk, encodingOrCb, cb)
      : encodingOrCb !== undefined
        ? rawEnd(chunk, encodingOrCb)
        : chunk !== undefined
          ? rawEnd(chunk)
          : rawEnd();
  };

  res.write = trackedWrite;
  res.end = trackedEnd;
  res.on("finish", () => {
    metrics.recordHttpTransportBytes(rxBytes, txBytes);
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
    res.end(
      JSON.stringify({
        error: "bad_request",
        error_description: "Invalid Content-Length header.",
      }),
    );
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
  redisClient?: RedisClientType,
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
  res.end(
    JSON.stringify({
      error: "rate_limit_exceeded",
      error_description: "Too many requests. Please try again later.",
    }),
  );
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
    res.end(
      JSON.stringify({
        error: "unauthorized",
        error_description: "Bearer token required",
      }),
    );
    metrics.recordHttpError(401);
    return false;
  }
  if (authToken === undefined || !verifyBearerToken(authHeader, authToken)) {
    res.writeHead(401, {
      "Content-Type": "application/json",
      "WWW-Authenticate": 'Bearer realm="mysql-mcp", error="invalid_token"',
    });
    res.end(
      JSON.stringify({
        error: "unauthorized",
        error_description: "Invalid bearer token",
      }),
    );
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
      res.end(
        JSON.stringify({
          error: "server_error",
          error_description: "OAuth resource server misconfigured: missing tokenValidator",
        }),
      );
      return { ok: false };
    }
    const oauthResult = await authenticateOAuth(req, res, config);
    return oauthResult.ok
      ? { ok: true, context: oauthResult.context }
      : { ok: false };
  }
  return { ok: true };
}
