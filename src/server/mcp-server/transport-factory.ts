/**
 * mysql-mcp - Transport Factory
 *
 * Creates isolated per-session SdkMcpServer instances for HTTP transports
 * and configures HTTP/Prometheus metrics servers securely.
 */

import * as http from "node:http";
import { McpServer as SdkMcpServer } from "@modelcontextprotocol/server";
import type { Transport } from "@modelcontextprotocol/server";
import { hostHeaderValidation } from "@modelcontextprotocol/node";
import type { McpServerConfig } from "../../types/index.js";
import type { McpServer } from "./mcp-server.js";
import { logger } from "../../utils/logger.js";
import { mcpLogger } from "../../logging/mcp-logging.js";
import { metrics } from "../../observability/metrics/index.js";
import {
  HTTP_HEADERS_TIMEOUT_MS,
  HTTP_KEEP_ALIVE_TIMEOUT_MS,
  HTTP_REQUEST_TIMEOUT_MS,
} from "../../transports/http/types.js";
import { createOAuthResourceServer, resolveTokenValidator } from "./auth.js";
import { buildAllowedHosts } from "../../transports/http/server/request-pipeline.js";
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
export function createSessionSdkServer(mcpServer: McpServer): SdkMcpServer {
  const config = mcpServer.getConfig();
  const toolFilter = mcpServer.getToolFilter();

  const sessionServer = new SdkMcpServer(
    {
      name: config.name,
      version: config.version,
    },
    {
      capabilities: {
        logging: {},
        resources: {
          subscribe: true,
        },
      },
      instructions: mcpServer.getInstructions(),
    },
  );

  setupSubscriptions(
    sessionServer,
    mcpServer.subscriptionManager,
    () => mcpServer.getAdapters().values().next().value?.getDefaultDatabase(),
  );
  registerHelpResources(mcpServer, sessionServer);
  registerObservabilityResource(sessionServer);
  registerDynamicTableResource(mcpServer, sessionServer);

  const auditLogger = mcpServer.getAuditLogger();
  if (auditLogger !== null) {
    registerAuditResource(
      sessionServer,
      auditLogger,
      mcpServer.getBackupManager(),
    );
  }

  for (const adapter of mcpServer.getAdapters().values()) {
    adapter.registerTools(sessionServer, toolFilter.enabledTools);
    adapter.registerResources(sessionServer);
    adapter.registerPrompts(sessionServer);
  }

  mcpServer.getSkillCatalog()?.attach(sessionServer);

  return sessionServer;
}

function notifySessionListChanges(
  sessionServer: SdkMcpServer,
  transportName: string,
): void {
  try {
    sessionServer.sendToolListChanged();
    sessionServer.sendResourceListChanged();
  } catch (e) {
    logger.warn("Failed to notify list change", { error: String(e) });
  }
  mcpLogger.setConnected(true);
  mcpLogger.info("MySQL MCP server ready", { transport: transportName });
}

/**
 * Resolve OAuth validator (including async JWKS discovery) and start an
 * isolated-per-session HTTP transport.
 */
export async function createConfiguredHttpTransport(
  mcpServer: McpServer,
): Promise<HttpTransportHandle> {
  const { createHttpTransport } = await import(
    "../../transports/http/index.js"
  );
  const config = mcpServer.getConfig();
  const port = config.port ?? 3000;

  let firstDefaultDb: string | undefined;
  for (const adapter of mcpServer.getAdapters().values()) {
    firstDefaultDb = adapter.getDefaultDatabase();
    if (firstDefaultDb !== undefined) {
      break;
    }
  }

  const oauthConfig = config.oauth?.enabled
    ? {
        resourceServer: createOAuthResourceServer(config),
        tokenValidator: await resolveTokenValidator(config),
      }
    : {};

  return createHttpTransport(
    {
      port,
      host: config.host ?? "localhost",
      corsOrigins: config.corsOrigins ?? [],
      ...(config.corsAllowCredentials !== undefined
        ? { corsAllowCredentials: config.corsAllowCredentials }
        : {}),
      ...(config.publicPaths !== undefined
        ? { publicPaths: config.publicPaths }
        : {}),
      ...(config.allowedHosts !== undefined
        ? { allowedHosts: config.allowedHosts }
        : {}),
      ...(config.authToken ? { authToken: config.authToken } : {}),
      stateless: config.stateless ?? false,
      ...(config.enableHSTS !== undefined
        ? { enableHSTS: config.enableHSTS }
        : {}),
      ...(config.trustProxy !== undefined
        ? { trustProxy: config.trustProxy }
        : {}),
      ...(firstDefaultDb !== undefined
        ? { defaultDatabase: firstDefaultDb }
        : {}),
      ...(config.metricsExport !== undefined
        ? { metricsExport: config.metricsExport }
        : {}),
      onSessionClose: (sid: string) => {
        mcpServer.subscriptionManager.unsubscribeSession(sid);
      },
      ...oauthConfig,
    },
    async (mcpTransport: Transport) => {
      logger.info("New client connection");
      const sessionServer = createSessionSdkServer(mcpServer);
      const prevOnClose = mcpTransport.onclose;
      mcpTransport.onclose = () => {
        try {
          prevOnClose?.();
        } finally {
          mcpServer.subscriptionManager.unregisterServer(sessionServer);
          void sessionServer.close().catch((err: unknown) => {
            logger.warn("Error closing session MCP server", {
              error: String(err),
            });
          });
        }
      };

      await sessionServer.connect(mcpTransport);
      notifySessionListChanges(sessionServer, config.transport);
    },
  );
}

/**
 * Start a loopback-bound standalone Prometheus metrics server for stdio mode.
 */
export function startStdioMetricsServer(config: McpServerConfig): http.Server {
  const port = config.port ?? 3000;
  const host = config.host ?? "127.0.0.1";
  const validateHost = hostHeaderValidation(
    buildAllowedHosts({
      port,
      host,
    }),
  );
  const server = http.createServer((req, res) => {
    if (!validateHost(req, res)) {
      metrics.recordHttpError(403);
      return;
    }

    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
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
