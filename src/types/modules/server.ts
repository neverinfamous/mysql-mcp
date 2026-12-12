/**
 * Server Configuration Types
 *
 * Type definitions for MCP server transport and configuration.
 */

import type { DatabaseConfig } from "./database.js";
import type { OAuthConfig } from "./oauth.js";
import type { AuditConfig } from "../../audit/types.js";

/**
 * Transport type for MCP communication
 */
export type TransportType = "stdio" | "http" | "sse";

/**
 * MCP Server configuration
 */
export interface McpServerConfig {
  /** Server name */
  name: string;

  /** Server version */
  version: string;

  /** Transport configuration */
  transport: TransportType;

  /** HTTP port (for http/sse transports) */
  port?: number;

  /** Host to bind HTTP transport to (default: localhost) */
  host?: string;

  /** Database configurations */
  databases: DatabaseConfig[];

  /** OAuth configuration */
  oauth?: OAuthConfig;

  /** Simple bearer token for HTTP authentication (alternative to OAuth) */
  authToken?: string;

  /** Enable stateless HTTP mode (no sessions, no SSE) */
  stateless?: boolean;
  /** Enable HSTS header for HTTP transport (use when behind HTTPS) */
  enableHSTS?: boolean;

  /** Trust X-Forwarded-For header for client IP (behind reverse proxy) */
  trustProxy?: boolean;

  /** Paths that bypass HTTP authentication */
  publicPaths?: string[];

  /** Allowed CORS origins for HTTP transport */
  corsOrigins?: string[];

  /** Allow credentials in CORS responses */
  corsAllowCredentials?: boolean;

  /** Allowed Host header hostnames for DNS rebinding protection */
  allowedHosts?: string[];

  /** Enable prometheus metrics export */
  metricsExport?: "prometheus" | boolean;

  /**
   * Enable experimental `@modelcontextprotocol/server` OpenTelemetry spans,
   * `mcp.server.operation.duration` metrics, and `_meta` trace-context propagation.
   * Requires a host-registered OpenTelemetry SDK to record; defaults to `false`.
   */
  openTelemetry?: boolean;

  /** Tool filtering configuration */
  toolFilter?: string;

  /** Audit logging and snapshot configuration */
  auditConfig?: AuditConfig;

  /** Allowed file paths for import/export and backup operations */
  allowedIoRoots?: string[];
}
