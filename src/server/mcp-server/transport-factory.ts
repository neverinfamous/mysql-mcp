/**
 * mysql-mcp - Transport Factory
 *
 * Creates isolated per-session SdkMcpServer instances for HTTP transports
 * and configures HTTP/Prometheus metrics servers securely.
 */

import * as http from "node:http";
import { McpServer as SdkMcpServer } from "@modelcontextprotocol/server";
import type { Transport } from "@modelcontextprotocol/server";
import type { McpServerConfig } from "../../types/index.js";
import type { McpServer } from "./mcp-server.js";
import { logger } from "../../utils/logger.js";
import { metrics } from "../../observability/metrics/index.js";
import {
  HTTP_HEADERS_TIMEOUT_MS,
  HTTP_KEEP_ALIVE_TIMEOUT_MS,
  HTTP_REQUEST_TIMEOUT_MS,
  type HttpTransportConfig,
} from "../../transports/http/types.js";
import {
  assertHttpBindIsSafe,
  buildAllowedHosts,
} from "../../transports/http/server/allowed-hosts.js";
import { extractRequestPathname } from "../../transports/http/server/http-transport.js";
import {
  registerAuditResource,
  registerDynamicTableResource,
  registerHelpResources,
  registerObservabilityResource,
} from "./resources.js";
import { setupSubscriptions } from "./subscriptions.js";

interface HttpTransportHandle {
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Create a fresh, isolated SdkMcpServer instance bound to the shared adapters,
 * resources, prompts, subscriptions, and tool filter for an HTTP session.
 */
export function createSessionSdkServer(
  mcpServer: McpServer,
  options?: { stateless?: boolean },
): SdkMcpServer {
  const config = mcpServer.getConfig();
  const toolFilter = mcpServer.getToolFilter();
  const stateless = options?.stateless === true;

  const sessionServer = new SdkMcpServer(
    {
      name: config.name,
      version: config.version,
    },
    {
      capabilities: {
        logging: {},
        resources: stateless ? {} : { subscribe: true },
      },
      instructions: mcpServer.getInstructions(),
    },
  );

  if (!stateless) {
    setupSubscriptions(
      sessionServer,
      mcpServer.subscriptionManager,
      () => mcpServer.getAdapters().values().next().value?.getDefaultDatabase(),
    );
  }
  registerHelpResources(mcpServer, sessionServer);
  registerObservabilityResource(sessionServer, true);
  registerDynamicTableResource(mcpServer, sessionServer);

  const auditLogger = mcpServer.getAuditLogger();
  if (auditLogger !== null) {
    registerAuditResource(
      sessionServer,
      auditLogger,
      mcpServer.getBackupManager(),
      true,
    );
  }

  for (const adapter of mcpServer.getAdapters().values()) {
    adapter.registerTools(sessionServer, toolFilter.enabledTools, true);
    adapter.registerResources(sessionServer, true);
    adapter.registerPrompts(sessionServer, true);
  }

  mcpServer.getSkillCatalog()?.attach(sessionServer);

  return sessionServer;
}

function buildHttpTransportOptions(
  mcpServer: McpServer,
  oauthConfig: Partial<HttpTransportConfig>,
): HttpTransportConfig {
  const config = mcpServer.getConfig();
  let firstDefaultDb: string | undefined;
  for (const adapter of mcpServer.getAdapters().values()) {
    firstDefaultDb = adapter.getDefaultDatabase();
    if (firstDefaultDb !== undefined) break;
  }
  let normalizedAuthToken: string | undefined;
  if (config.authToken !== undefined) {
    normalizedAuthToken = config.authToken.trim();
    if (normalizedAuthToken === "") {
      throw new Error("authToken must not be blank or whitespace-only");
    }
  }
  return {
    port: config.port ?? 3000,
    host: config.host ?? "localhost",
    corsOrigins: config.corsOrigins ?? [],
    ...(config.corsAllowCredentials !== undefined ? { corsAllowCredentials: config.corsAllowCredentials } : {}),
    ...(config.publicPaths !== undefined ? { publicPaths: config.publicPaths } : {}),
    ...(config.allowedHosts !== undefined ? { allowedHosts: config.allowedHosts } : {}),
    ...(normalizedAuthToken !== undefined ? { authToken: normalizedAuthToken } : {}),
    stateless: config.stateless ?? false,
    ...(config.enableHSTS !== undefined ? { enableHSTS: config.enableHSTS } : {}),
    ...(config.trustProxy !== undefined ? { trustProxy: config.trustProxy } : {}),
    ...(firstDefaultDb !== undefined ? { defaultDatabase: firstDefaultDb } : {}),
    ...(config.metricsExport !== undefined ? { metricsExport: config.metricsExport } : {}),
    onSessionClose: (sid: string) => {
      mcpServer.subscriptionManager.unsubscribeSession(sid);
    },
    ...oauthConfig,
  };
}

/**
 * Resolve OAuth validator (including async JWKS discovery) and create an
 * unstarted isolated-per-session HTTP transport handle (started by `McpServer.startTransport`).
 */
export async function createConfiguredHttpTransport(
  mcpServer: McpServer,
): Promise<HttpTransportHandle> {
  const config = mcpServer.getConfig();
  const [{ createHttpTransport }, oauthModule] = await Promise.all([
    import("../../transports/http/index.js"),
    config.oauth?.enabled ? import("./auth.js") : Promise.resolve(null),
  ]);

  const oauthConfig =
    config.oauth?.enabled && oauthModule !== null
      ? {
          resourceServer: oauthModule.createOAuthResourceServer(config),
          tokenValidator: await oauthModule.resolveTokenValidator(config),
        }
      : {};

  const isStateless = config.stateless === true;
  // [INVARIANT]: Stateless SdkMcpServer instances re-enter statelessPool only after sessionServer.close() resolves; pendingReturns prevents double-connecting.
  const statelessPool: SdkMcpServer[] = [];
  const pendingReturns = new Set<Promise<void>>();
  const MAX_STATELESS_POOL = 64;

  return createHttpTransport(
    buildHttpTransportOptions(mcpServer, oauthConfig),
    async (mcpTransport: Transport) => {
      if (!isStateless) {
        logger.debug("New client connection");
      }
      let sessionServer: SdkMcpServer;
      if (isStateless) {
        let pooled = statelessPool.pop();
        if (!pooled && pendingReturns.size > 0) {
          const nextClose = pendingReturns.values().next().value;
          if (nextClose !== undefined) {
            await nextClose;
            pooled = statelessPool.pop();
          }
        }
        sessionServer =
          pooled ?? createSessionSdkServer(mcpServer, { stateless: true });
      } else {
        sessionServer = createSessionSdkServer(mcpServer);
      }
      const prevOnClose = mcpTransport.onclose;
      mcpTransport.onclose = () => {
        try {
          prevOnClose?.();
        } finally {
          if (!isStateless) {
            mcpServer.subscriptionManager.unregisterServer(sessionServer);
          }
          const closePromise = sessionServer
            .close()
            .then(() => {
              if (isStateless && statelessPool.length < MAX_STATELESS_POOL) {
                statelessPool.push(sessionServer);
              }
            })
            .catch((err: unknown) => {
              logger.warn("Error closing session MCP server", {
                error: String(err),
              });
            })
            .finally(() => {
              pendingReturns.delete(closePromise);
            });
          if (isStateless) {
            pendingReturns.add(closePromise);
          }
        }
      };

      await sessionServer.connect(mcpTransport);
    },
  );
}

type HostValidator = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
) => boolean;

function handleStdioMetricsHttpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  validateHost: HostValidator,
): void {
  if (!validateHost(req, res)) {
    metrics.recordHttpError(403);
    return;
  }

  const pathname = extractRequestPathname(req.url, "localhost");
  if (pathname === null) {
    metrics.recordHttpError(400);
    res.writeHead(400);
    res.end("Bad request");
    return;
  }

  if (req.method === "GET" && pathname === "/metrics") {
    res.writeHead(200, {
      "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
    });
    res.end(metrics.toPrometheus());
  } else {
    metrics.recordHttpError(404);
    res.writeHead(404);
    res.end("Not found");
  }
}

/**
 * Start a loopback-bound standalone Prometheus metrics server for stdio mode.
 */
export function startStdioMetricsServer(config: McpServerConfig): http.Server {
  const port = config.port ?? 3000;
  const host = config.host ?? "127.0.0.1";
  assertHttpBindIsSafe(host, false);
  const allowedHosts = buildAllowedHosts({
    port,
    host,
    ...(config.allowedHosts !== undefined ? { allowedHosts: config.allowedHosts } : {}),
  });
  let cachedValidateHost: HostValidator | null = null;
  const validateHostPromise = import("@modelcontextprotocol/node").then((mod) => {
    cachedValidateHost = mod.hostHeaderValidation(allowedHosts);
    return cachedValidateHost;
  });

  const server = http.createServer((req, res) => {
    if (cachedValidateHost !== null) {
      try {
        handleStdioMetricsHttpRequest(req, res, cachedValidateHost);
      } catch (err: unknown) {
        logger.error("Error handling standalone metrics request", { error: String(err) });
        if (!res.headersSent) {
          res.writeHead(500);
          res.end("Internal error");
        }
      }
      return;
    }
    void validateHostPromise
      .then((validateHost) => {
        handleStdioMetricsHttpRequest(req, res, validateHost);
      })
      .catch((err: unknown) => {
        logger.error("Error handling standalone metrics request", { error: String(err) });
        if (!res.headersSent) {
          res.writeHead(500);
          res.end("Internal error");
        }
      });
  });

  server.setTimeout(HTTP_REQUEST_TIMEOUT_MS);
  server.keepAliveTimeout = HTTP_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HTTP_HEADERS_TIMEOUT_MS;

  server.listen(port, host, () => {
    logger.info(
      `Standalone Prometheus metrics server listening on ${host}:${String(port)} (stdio transport)`,
    );
  });

  server.on("error", (error) => {
    logger.error("Failed to start standalone metrics server", {
      error: String(error),
    });
  });

  return server;
}
