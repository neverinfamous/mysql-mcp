import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { Transport } from "@modelcontextprotocol/server";
import {
  hostHeaderValidation,
  type NodeStreamableHTTPServerTransport,
} from "@modelcontextprotocol/node";
import type { AuthenticatedContext } from "../../../auth/middleware.js";
import { formatOAuthError } from "../../../auth/middleware.js";
import { InsufficientScopeError } from "../../../auth/errors.js";
import { authorizeResourceScope } from "../../../auth/scope-enforcement.js";
import { logger } from "../../../utils/logger.js";
import { assertHttpBindIsSafe } from "./allowed-hosts.js";
import type { HttpTransportConfig, RateLimitEntry } from "../types.js";
import {
  DEFAULT_RATE_LIMIT_WINDOW_MS,
  DEFAULT_RATE_LIMIT_MAX_REQUESTS,
  DEFAULT_MAX_BODY_SIZE,
  HTTP_REQUEST_TIMEOUT_MS,
  HTTP_KEEP_ALIVE_TIMEOUT_MS,
  HTTP_HEADERS_TIMEOUT_MS,
} from "../types.js";
import { SessionManager } from "../session-manager.js";
import { setSecurityHeaders, setCorsHeaders } from "../security.js";
import type { RedisClientType } from "redis";
import {
  handleHealthCheck,
  handleRootInfo,
  handleProtectedResourceMetadata,
} from "../handlers.js";
import { metrics } from "../../../observability/metrics/index.js";
import { handleStreamableRequest, handleStatelessRequest } from "./streamable.js";

import {
  attachByteTracking,
  authenticateRequest,
  buildAllowedHosts,
  checkRateLimitOrRespond,
  parseAndValidateContentLength,
  parsePositiveIntEnv,
} from "./request-pipeline.js";

const INTERNAL_SERVER_ERROR_JSON = JSON.stringify({ error: "Internal server error" });
const NOT_FOUND_JSON = JSON.stringify({ error: "Not found" });
const MALFORMED_URL_JSON = JSON.stringify({ error: "Bad Request: Malformed URL" });

const SIMPLE_PATHNAME_RE = /^\/[^\s\\?#]*$/;

export function extractRequestPathname(
  rawUrl: string | undefined,
  hostHeader: string | undefined,
): string | null {
  const pathStr = rawUrl ?? "/";
  if (pathStr.startsWith("/") && !pathStr.startsWith("//")) {
    const qIdx = pathStr.indexOf("?");
    const hIdx = pathStr.indexOf("#");
    const cutIdx =
      qIdx === -1 ? hIdx : hIdx === -1 ? qIdx : Math.min(qIdx, hIdx);
    const candidate = cutIdx === -1 ? pathStr : pathStr.slice(0, cutIdx);
    if (SIMPLE_PATHNAME_RE.test(candidate)) {
      return candidate;
    }
  }
  try {
    return new URL(pathStr, `http://${hostHeader ?? "localhost"}`).pathname;
  } catch {
    return null;
  }
}

/**
 * HTTP Transport for MCP
 *
 * Uses the Streamable HTTP transport (2025-03-26) via `/mcp`.
 */
export class HttpTransport {
  private server: ReturnType<typeof createServer> | null = null;
  private readonly config: HttpTransportConfig;
  private readonly onConnect?: (transport: Transport) => void | Promise<void>;
  private readonly validateHost: (
    req: IncomingMessage,
    res: ServerResponse,
  ) => boolean;
  private readonly mcpRequestOptions: {
    maxBodySize: number;
    defaultDatabase?: string;
    onSessionClose?: (sessionId: string) => void;
  };

  private readonly sessionManager = new SessionManager();

  private readonly rateLimitMap = new Map<string, RateLimitEntry>();
  private rateLimitCleanupInterval: NodeJS.Timeout | null = null;
  private redisClient: RedisClientType | undefined;
  private redisInitPromise: Promise<void> | null = null;
  private stopped = false;
  private stopPromise: Promise<void> | null = null;

  constructor(
    config: HttpTransportConfig,
    onConnect?: (transport: Transport) => void | Promise<void>,
  ) {
    let normalizedAuthToken: string | undefined;
    if (config.authToken !== undefined) {
      normalizedAuthToken = config.authToken.trim();
      if (normalizedAuthToken === "") {
        throw new Error(
          "HttpTransport authToken must not be blank or whitespace-only",
        );
      }
    }
    this.config = {
      ...config,
      ...(normalizedAuthToken !== undefined
        ? { authToken: normalizedAuthToken }
        : {}),
      host: config.host ?? "localhost",
      publicPaths: config.publicPaths ?? ["/", "/health", "/.well-known/*"],
      enableRateLimit: config.enableRateLimit ?? true,
      rateLimitWindowMs:
        config.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS,
      rateLimitMaxRequests:
        config.rateLimitMaxRequests ??
        parsePositiveIntEnv(
          process.env["MCP_RATE_LIMIT_MAX"],
          DEFAULT_RATE_LIMIT_MAX_REQUESTS,
        ),
      maxBodySize: config.maxBodySize ?? DEFAULT_MAX_BODY_SIZE,
      enableHSTS:
        config.enableHSTS ?? process.env["MCP_ENABLE_HSTS"] === "true",
      trustProxy: config.trustProxy ?? process.env["TRUST_PROXY"] === "true",
      stateless: config.stateless ?? false,
    };
    this.validateHost = hostHeaderValidation(buildAllowedHosts(this.config));
    this.mcpRequestOptions = {
      maxBodySize: this.config.maxBodySize ?? DEFAULT_MAX_BODY_SIZE,
      ...(this.config.defaultDatabase !== undefined
        ? { defaultDatabase: this.config.defaultDatabase }
        : {}),
      ...(this.config.onSessionClose !== undefined
        ? { onSessionClose: this.config.onSessionClose }
        : {}),
    };
    if (this.config.resourceServer && !this.config.tokenValidator) {
      throw new Error(
        "HttpTransport configured with resourceServer requires tokenValidator",
      );
    }
    if (onConnect) {
      this.onConnect = onConnect;
    }
  }

  /**
   * Start the HTTP server
   */
  async start(): Promise<void> {
    const hasAuth =
      (this.config.authToken !== undefined && this.config.authToken !== "") ||
      this.config.resourceServer !== undefined;
    assertHttpBindIsSafe(this.config.host ?? "127.0.0.1", hasAuth);
    return new Promise((resolve, reject) => {
      this.server = createServer((req, res) => {
        this.handleRequest(req, res).catch((error: unknown) => {
          logger.error("HTTP request handler error", { error: String(error) });
          if (!res.headersSent) {
            res.writeHead(500);
            res.end(INTERNAL_SERVER_ERROR_JSON);
          }
        });
      });

      this.server.setTimeout(HTTP_REQUEST_TIMEOUT_MS);
      this.server.requestTimeout = HTTP_REQUEST_TIMEOUT_MS;
      this.server.keepAliveTimeout = HTTP_KEEP_ALIVE_TIMEOUT_MS;
      this.server.headersTimeout = HTTP_HEADERS_TIMEOUT_MS;

      if (this.config.enableRateLimit) {
        this.rateLimitCleanupInterval = setInterval(() => {
          const now = Date.now();
          for (const [ip, entry] of this.rateLimitMap) {
            if (now > entry.resetTime) {
              this.rateLimitMap.delete(ip);
            }
          }
        }, 60_000);
        this.rateLimitCleanupInterval.unref();
      }

      this.server.on("error", (err: Error) => {
        if (this.rateLimitCleanupInterval) {
          clearInterval(this.rateLimitCleanupInterval);
          this.rateLimitCleanupInterval = null;
        }
        this.server = null;
        reject(err);
      });

      this.stopped = false;
      this.server.listen(this.config.port, this.config.host, () => {
        if (this.stopped) {
          resolve();
          return;
        }
        logger.info(
          `HTTP transport listening on ${this.config.host ?? "localhost"}:${String(this.config.port)} (stateless: ${String(this.config.stateless)})`,
        );
        if (!this.config.stateless) {
          this.sessionManager.startSweep();
        }
        this.redisInitPromise = this.initRedisClient();
        resolve();
      });
    });
  }

  private async initRedisClient(): Promise<void> {
    if (!process.env["REDIS_URL"] || this.stopped) {
      return;
    }
    let client: RedisClientType | undefined;
    try {
      const { createClient } = await import("redis");
      if (this.stopped) return;
      client = createClient({
        url: process.env["REDIS_URL"],
        disableOfflineQueue: true,
        socket: {
          connectTimeout: 3000,
          reconnectStrategy: (retries: number) =>
            retries >= 3 ? false : Math.min(retries * 200, 1000),
        },
      });
      client.on("error", (err: unknown) => {
        logger.error("Redis Client Error", {
          error: err instanceof Error ? err : new Error(String(err)),
        });
      });
      this.redisClient = client;
      await client.connect();
      if (this.stopped) {
        await this.closeRedisClient();
      }
    } catch (err: unknown) {
      if (client) {
        try {
          client.destroy();
        } catch {
          // Ignore destroy failure during failed connect cleanup
        }
      }
      this.redisClient = undefined;
      if (!this.stopped) {
        logger.error("Redis connection failed in HttpTransport", {
          error: err instanceof Error ? err : new Error(String(err)),
        });
      }
    } finally {
      this.redisInitPromise = null;
    }
  }

  private async closeRedisClient(): Promise<void> {
    if (this.redisClient === undefined) return;
    const client = this.redisClient;
    this.redisClient = undefined;
    try {
      if (client.isOpen) {
        await client.quit();
      } else {
        client.destroy();
      }
    } catch (e) {
      logger.error("Error gracefully closing Redis client", { error: e });
      try {
        client.destroy();
      } catch (e2) {
        logger.error("Error force disconnecting Redis client", { error: e2 });
      }
    }
  }

  /**
   * Stop the HTTP server
   */
  stop(): Promise<void> {
    if (this.stopPromise !== null) {
      return this.stopPromise;
    }

    this.stopped = true;
    this.stopPromise = (async () => {
      if (this.rateLimitCleanupInterval) {
        clearInterval(this.rateLimitCleanupInterval);
        this.rateLimitCleanupInterval = null;
      }

      if (this.redisInitPromise !== null) {
        await this.redisInitPromise;
      }
      await this.closeRedisClient();
      await this.sessionManager.closeAll();

      await new Promise<void>((resolve) => {
        if (this.server) {
          this.server.close(() => {
            logger.info("HTTP transport stopped");
            this.server = null;
            resolve();
          });
          this.server.closeIdleConnections?.();
        } else {
          resolve();
        }
      });
    })().finally(() => {
      this.stopPromise = null;
    });

    return this.stopPromise;
  }

  private handleMetricsEndpoint(
    res: ServerResponse,
    authContext?: AuthenticatedContext,
  ): void {
    if (authContext !== undefined) {
      const scopeResult = authorizeResourceScope(
        authContext.scopes,
        "mysql://metrics",
      );
      if (!scopeResult.allowed) {
        const formatted = formatOAuthError(
          new InsufficientScopeError([scopeResult.requiredScope], scopeResult.reason),
        );
        res.writeHead(formatted.status, {
          "Content-Type": "application/json",
          ...(formatted.wwwAuthenticate !== undefined
            ? { "WWW-Authenticate": formatted.wwwAuthenticate }
            : {}),
        });
        res.end(JSON.stringify(formatted.body));
        return;
      }
    }
    res.writeHead(200, {
      "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
    });
    res.end(metrics.toPrometheus());
  }

  private async dispatchEndpoint(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    authContext?: AuthenticatedContext,
  ): Promise<void> {
    if (
      req.method === "GET" &&
      pathname === "/metrics" &&
      (this.config.metricsExport === "prometheus" ||
        this.config.metricsExport === true)
    ) {
      this.handleMetricsEndpoint(res, authContext);
      return;
    }

    if (pathname === "/" && req.method === "GET") {
      handleRootInfo(res);
      return;
    }

    if (pathname === "/mcp") {
      if (this.config.stateless) {
        await handleStatelessRequest(
          req,
          res,
          authContext,
          this.onConnect,
          this.mcpRequestOptions,
        );
      } else {
        await handleStreamableRequest(
          req,
          res,
          this.sessionManager,
          authContext,
          this.onConnect,
          this.mcpRequestOptions,
        );
      }
      return;
    }

    metrics.recordHttpError(404);
    res.writeHead(404);
    res.end(NOT_FOUND_JSON);
  }

  /**
   * Handle incoming HTTP request
   * [BOUNDARY]: Preserve security pipeline order (Content-Length -> security/CORS headers -> OPTIONS -> Host -> pathname -> public endpoints -> rate limit -> auth -> dispatch).
   */
  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const maxBodySize = this.config.maxBodySize ?? DEFAULT_MAX_BODY_SIZE;
    const lenCheck = parseAndValidateContentLength(req, res, maxBodySize);
    if (!lenCheck.valid) {
      return;
    }

    setSecurityHeaders(res, this.config);
    setCorsHeaders(req, res, this.config);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (!this.validateHost(req, res)) {
      metrics.recordHttpError(403);
      return;
    }

    const pathname = extractRequestPathname(req.url, req.headers.host);
    if (pathname === null) {
      metrics.recordHttpError(400);
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(MALFORMED_URL_JSON);
      return;
    }

    attachByteTracking(req, res, lenCheck.rxBytes);

    if (pathname === "/.well-known/oauth-protected-resource") {
      handleProtectedResourceMetadata(res, this.config);
      return;
    }

    if (pathname === "/health") {
      handleHealthCheck(res, this.config, this.sessionManager.size);
      return;
    }

    if (
      !(await checkRateLimitOrRespond(
        req,
        res,
        this.config,
        this.rateLimitMap,
        this.redisClient,
      ))
    ) {
      return;
    }

    const authResult = await authenticateRequest(
      req,
      res,
      pathname,
      this.config,
    );
    if (!authResult.ok) {
      return;
    }

    await this.dispatchEndpoint(
      req,
      res,
      pathname,
      authResult.context,
    );
  }

  /**
   * Get all active transports (for testing/introspection)
   */
  getTransports(): Map<string, NodeStreamableHTTPServerTransport> {
    return this.sessionManager.getTransports();
  }
}
