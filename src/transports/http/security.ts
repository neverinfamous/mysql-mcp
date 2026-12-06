/**
 * mysql-mcp - HTTP Transport Security
 *
 * Security utilities: rate limiting, headers, CORS, body parsing, client IP.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { HttpTransportConfig, RateLimitEntry } from "./types.js";
import {
  DEFAULT_RATE_LIMIT_WINDOW_MS,
  DEFAULT_RATE_LIMIT_MAX_REQUESTS,
  DEFAULT_MAX_BODY_SIZE,
  DEFAULT_HSTS_MAX_AGE,
} from "./types.js";
import { logger } from "../../utils/logger.js";

const MAX_RATE_LIMIT_ENTRIES = 10_000;

const REDIS_HTTP_RL_LUA = `
local current = redis.call('INCR', KEYS[1])
local pttl = redis.call('PTTL', KEYS[1])
if current == 1 or pttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  pttl = tonumber(ARGV[1])
end
return {current, pttl}
`;

/**
 * Minimal structural Redis client interface for distributed HTTP rate limiting.
 */
export interface RateLimitRedisClient {
  isOpen: boolean;
  eval(
    script: string,
    options: { keys: string[]; arguments: string[] },
  ): Promise<unknown>;
  pTTL(key: string): Promise<number>;
}

/**
 * Error thrown when an incoming HTTP body exceeds `maxBodySize`.
 */
export class PayloadTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Request body exceeds maximum size of ${String(maxBytes)} bytes.`);
    this.name = "PayloadTooLargeError";
  }
}

let cachedExpectedToken = "";
let cachedExpectedHash: Buffer | null = null;

/**
 * Constant-time Bearer token comparison using SHA-256 digests so
 * neither token length nor prefix bytes leak via timing side-channels.
 */
export function verifyBearerToken(
  authHeader: string | undefined,
  expectedToken: string,
): boolean {
  if (authHeader === undefined || expectedToken.trim() === "") {
    return false;
  }
  const match = /^Bearer\s+(.+)$/i.exec(authHeader);
  const provided = match?.[1];
  if (provided === undefined || provided.trim() === "") {
    return false;
  }
  const providedHash = createHash("sha256").update(provided, "utf8").digest();
  if (cachedExpectedHash === null || cachedExpectedToken !== expectedToken) {
    cachedExpectedToken = expectedToken;
    cachedExpectedHash = createHash("sha256")
      .update(expectedToken, "utf8")
      .digest();
  }
  return timingSafeEqual(providedHash, cachedExpectedHash);
}

// =============================================================================
// Rate Limiting
// =============================================================================

/**
 * Extract client IP, respecting trustProxy configuration.
 * When trustProxy is enabled, reads the rightmost valid IP from X-Forwarded-For
 * (appended by the trusted reverse proxy rather than attacker-controlled leftmost hops).
 */
export function getClientIp(
  req: IncomingMessage,
  trustProxy?: boolean,
): string {
  if (trustProxy) {
    const rawHeader = req.headers["x-forwarded-for"];
    const forwarded = Array.isArray(rawHeader)
      ? rawHeader[rawHeader.length - 1]
      : rawHeader;
    if (typeof forwarded === "string") {
      const hops = forwarded
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      const rightmost = hops[hops.length - 1];
      if (rightmost !== undefined && isIP(rightmost) !== 0) {
        return rightmost;
      }
    }
  }
  return req.socket.remoteAddress ?? "unknown";
}

/**
 * Check rate limit for a request.
 * Returns object with `allowed` flag and optional `retryAfterSeconds`.
 */
export async function checkRateLimit(
  req: IncomingMessage,
  config: HttpTransportConfig,
  rateLimitMap: Map<string, RateLimitEntry>,
  redisClient?: RateLimitRedisClient,
): Promise<{ allowed: boolean; retryAfterSeconds?: number }> {
  if (!config.enableRateLimit) {
    return { allowed: true };
  }

  const clientIp = getClientIp(req, config.trustProxy);
  const now = Date.now();
  const windowMs = config.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;
  const maxRequests =
    config.rateLimitMaxRequests ?? DEFAULT_RATE_LIMIT_MAX_REQUESTS;

  if (redisClient?.isOpen) {
    try {
      const key = `http:rl:${clientIp}`;
      const evalResult: unknown = await redisClient.eval(REDIS_HTTP_RL_LUA, {
        keys: [key],
        arguments: [windowMs.toString()],
      });
      let current: number;
      let ttlMs: number | undefined;
      if (Array.isArray(evalResult)) {
        current = Number(evalResult[0]);
        ttlMs = Number(evalResult[1]);
      } else {
        current = typeof evalResult === "number" ? evalResult : Number(evalResult);
      }

      if (current > maxRequests) {
        const ttl =
          ttlMs !== undefined && Number.isFinite(ttlMs)
            ? ttlMs
            : await redisClient.pTTL(key);
        const retryAfterSeconds = Math.ceil(Math.max(0, ttl) / 1000);
        return { allowed: false, retryAfterSeconds };
      }
      return { allowed: true };
    } catch (err) {
      logger.error("Redis HTTP rate limit error, falling back to memory", {
        error: err instanceof Error ? err : new Error(String(err)),
      });
    }
  }

  const entry = rateLimitMap.get(clientIp);

  if (!entry || now > entry.resetTime) {
    if (!entry && rateLimitMap.size >= MAX_RATE_LIMIT_ENTRIES) {
      const oldestKey = rateLimitMap.keys().next().value;
      if (oldestKey !== undefined) rateLimitMap.delete(oldestKey);
    }
    rateLimitMap.set(clientIp, { count: 1, resetTime: now + windowMs });
    return { allowed: true };
  }

  if (entry.count >= maxRequests) {
    const retryAfterSeconds = Math.ceil((entry.resetTime - now) / 1000);
    return { allowed: false, retryAfterSeconds };
  }

  entry.count++;
  return { allowed: true };
}

// =============================================================================
// Security Headers
// =============================================================================

/**
 * Set security headers for all responses.
 *
 * Headers applied:
 * 1. X-Content-Type-Options — prevent MIME type sniffing
 * 2. X-Frame-Options — prevent clickjacking
 * 3. Cache-Control — prevent caching of API responses
 * 4. Content-Security-Policy — no content to load
 * 5. Permissions-Policy — restrict browser features
 * 6. Referrer-Policy — no referrer header on navigation
 * 7. Strict-Transport-Security — HSTS (opt-in via enableHSTS)
 */
export function setSecurityHeaders(
  res: ServerResponse,
  config: HttpTransportConfig,
): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; frame-ancestors 'none'",
  );
  res.setHeader(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=()",
  );
  res.setHeader("Referrer-Policy", "no-referrer");

  if (config.enableHSTS) {
    const maxAge = config.hstsMaxAge ?? DEFAULT_HSTS_MAX_AGE;
    res.setHeader(
      "Strict-Transport-Security",
      `max-age=${String(maxAge)}; includeSubDomains`,
    );
  }
}

// =============================================================================
// CORS
// =============================================================================

/**
 * Match a CORS origin against an allowed pattern, returning the safe origin or undefined.
 * [INVARIANT]: Uses `undefined` rather than `null` so CodeQL `js/cors-misconfiguration-for-credentials`
 * (`NullToStringValue`) does not see a `NullLiteral` in the `setCorsHeaders` dataflow path.
 */
function matchCorsOrigin(origin: string, pattern: string): string | undefined {
  if (pattern === origin) return pattern;
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1); // ".example.com"
    if (origin.endsWith(suffix) && origin.length > suffix.length) {
      const prefix = origin.slice(0, origin.length - suffix.length);
      // Require HTTPS and valid RFC-1035 subdomain label(s) on wildcard origins
      if (/^https:\/\/(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(prefix)) {
        return `${prefix}${suffix}`;
      }
    }
  }
  return undefined;
}

/**
 * Get a safe CORS origin if it matches a pattern.
 * Supports exact match and wildcard subdomain patterns (e.g., `*.example.com`).
 * Validates the prefix with a strict regex to satisfy CodeQL taint tracking and prevent injection.
 */
export function getSafeCorsOrigin(
  origin: string,
  pattern: string,
): string | null {
  return matchCorsOrigin(origin, pattern) ?? null;
}

/**
 * Set CORS headers for browser-based MCP client support.
 */
export function setCorsHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  config: HttpTransportConfig,
): void {
  const origin = req.headers.origin;
  const allowAll = config.corsOrigins?.includes("*");

  if (allowAll) {
    res.setHeader("Access-Control-Allow-Origin", "*");
  } else if (origin && origin !== "null" && config.corsOrigins) {
    let safeOrigin: string | undefined;
    for (const pattern of config.corsOrigins) {
      safeOrigin = matchCorsOrigin(origin, pattern);
      if (safeOrigin) break;
    }

    if (safeOrigin) {
      res.setHeader("Access-Control-Allow-Origin", safeOrigin);
      res.setHeader("Vary", "Origin");
    } else {
      return;
    }
  } else {
    return;
  }

  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
  );
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
  res.setHeader("Access-Control-Max-Age", "86400");

  if (config.corsAllowCredentials && !allowAll) {
    res.setHeader("Access-Control-Allow-Credentials", "true");
  }
}

// =============================================================================
// Body Parsing
// =============================================================================

/**
 * Read and parse JSON body from an incoming request with streaming byte cap.
 * Returns undefined for GET/DELETE/OPTIONS (no body expected).
 */
export async function readBody(
  req: IncomingMessage,
  maxBodySize: number = DEFAULT_MAX_BODY_SIZE,
): Promise<unknown> {
  if (
    req.method === "GET" ||
    req.method === "DELETE" ||
    req.method === "OPTIONS"
  ) {
    return undefined;
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = (): void => {
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
      req.removeListener("close", onClose);
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk: Buffer): void => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBodySize) {
        settled = true;
        req.pause();
        req.unpipe();
        cleanup();
        reject(new PayloadTooLargeError(maxBodySize));
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      const firstChunk = chunks[0];
      const raw =
        firstChunk !== undefined && chunks.length === 1
          ? firstChunk.toString("utf-8")
          : chunks.length === 0
            ? ""
            : Buffer.concat(chunks).toString("utf-8");
      if (!raw) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON in request body"));
      }
    };

    const onError = (err: Error): void => {
      fail(err);
    };

    const onClose = (): void => {
      if (!settled && !req.complete) {
        fail(new Error("Request connection closed before body completed"));
      }
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("close", onClose);
  });
}
