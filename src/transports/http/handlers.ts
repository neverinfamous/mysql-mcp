/**
 * mysql-mcp - HTTP Transport Handlers
 *
 * Utility endpoint handlers for health, root info, and OAuth metadata.
 */

import type { ServerResponse } from "node:http";
import type { HttpTransportConfig } from "./types.js";

// =============================================================================
// Health Check
// =============================================================================

/**
 * Handle GET /health — returns server health status.
 * Health checks bypass rate limiting so monitoring probes always succeed.
 */
export function handleHealthCheck(
  res: ServerResponse,
  config: HttpTransportConfig,
  activeSessions?: number,
): void {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      status: "healthy",
      timestamp: new Date().toISOString(),
      oauthEnabled: !!(config.resourceServer && config.tokenValidator),
      ...(activeSessions !== undefined && { activeSessions }),
    }),
  );
}

// =============================================================================
// Root Info
// =============================================================================

const ROOT_INFO_JSON = JSON.stringify({
  name: "mysql-mcp",
  description: "MySQL MCP Server with Streamable HTTP transport",
  endpoints: {
    "POST /mcp": "JSON-RPC requests (Streamable HTTP, MCP 2025-03-26)",
    "GET /mcp": "SSE stream for server-to-client notifications",
    "DELETE /mcp": "Session termination",
    "GET /health": "Health check",
  },
  documentation: "https://github.com/neverinfamous/mysql-mcp",
});

const protectedMetadataJsonCache = new WeakMap<
  object,
  { meta: unknown; json: string }
>();

/**
 * Handle GET / — helpful for browser visitors and debugging.
 */
export function handleRootInfo(res: ServerResponse): void {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(ROOT_INFO_JSON);
}

// =============================================================================
// OAuth Protected Resource Metadata
// =============================================================================

const OAUTH_NOT_CONFIGURED_JSON = JSON.stringify({ error: "OAuth not configured" });

/**
 * Handle GET /.well-known/oauth-protected-resource
 */
export function handleProtectedResourceMetadata(
  res: ServerResponse,
  config: HttpTransportConfig,
): void {
  if (!config.resourceServer) {
    res.writeHead(404);
    res.end(OAUTH_NOT_CONFIGURED_JSON);
    return;
  }

  const metadata = config.resourceServer.getMetadata();
  const cached = protectedMetadataJsonCache.get(config.resourceServer);
  let json: string;
  if (cached?.meta === metadata) {
    json = cached.json;
  } else {
    json = JSON.stringify(metadata);
    protectedMetadataJsonCache.set(config.resourceServer, {
      meta: metadata,
      json,
    });
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(json);
}
