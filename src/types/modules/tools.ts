/**
 * Tool, Resource, and Prompt Types
 *
 * Type definitions for MCP tools, resources, prompts, filtering,
 * and adapter capabilities.
 */

import type { z } from "zod";
import type { OAuthScope, RequestContext } from "./oauth.js";
import type { ErrorResponse } from "./error-types.js";
import type { ZodRawShape, ZodType } from "zod";

/**
 * Tool group identifiers for MySQL
 */
export type ToolGroup =
  | "core" // Basic CRUD, schema operations
  | "json" // JSON operations (MySQL 5.7+)
  | "text" // Text processing (LIKE, REGEXP)
  | "fulltext" // FULLTEXT search
  | "performance" // EXPLAIN, query analysis
  | "optimization" // Index hints, recommendations
  | "admin" // OPTIMIZE, ANALYZE, FLUSH
  | "monitoring" // PROCESSLIST, status variables
  | "backup" // Export, import, mysqldump
  | "replication" // Master/slave, binlog
  | "partitioning" // Partition management
  | "transactions" // Transaction control
  | "router" // MySQL Router management
  | "proxysql" // ProxySQL management
  | "shell" // MySQL Shell utilities
  // New tool groups (v2.0.0)
  | "schema" // Schema object management
  | "events" // Event Scheduler
  | "sysschema" // sys schema diagnostics
  | "stats" // Statistical analysis
  | "spatial" // GIS/Spatial functions
  | "security" // Security and auditing
  | "cluster" // Group Replication & InnoDB Cluster
  | "roles" // Role management
  | "docstore" // Document Store / X DevAPI
  | "introspection" // Schema introspection and cascade analysis
  | "migration" // Schema migration and version tracking
  | "vector" // Vector / AI operations
  | "codemode"; // Code Mode sandbox execution

/**
 * Meta-group identifiers for common multi-group selections
 * These are shortcuts that expand to multiple ToolGroups
 */
export type MetaGroup =
  | "starter" // Recommended default (Core, JSON, Trans, Text, Code Mode) 43 tools
  | "essential" // Minimal footprint (Core, Trans, Code Mode) 20 tools
  | "dev-power" // Power Developer (Core, Schema, Perf, Fulltext, Trans, Code Mode) 48 tools
  | "dev-analytics" // Developer Analytics (Core, Stats, Perf, Code Mode) 44 tools
  | "ai-data-nosql" // AI Data NoSQL (Core, JSON, DocStore, Code Mode) 39 tools
  | "ai-search" // AI Search (Core, Text, Fulltext, Vector, Code Mode) 35 tools
  | "ai-spatial" // AI Spatial Analyst (Core, Spatial, Trans, Code Mode) 32 tools
  | "ai-vector" // AI Vector Analyst (Core, Vector, Fulltext, Code Mode) 29 tools
  | "dba-monitor" // DBA Monitoring (Core, Monitor, Perf, SysSchema, Opt, Code Mode) 43 tools
  | "dba-manage" // DBA Management (Core, Admin, Backup, Repl, Parts, Events, Code Mode) 44 tools
  | "dba-secure" // DBA Security (Core, Security, Roles, Trans, Code Mode) 37 tools
  | "dba-schema" // DBA Schema (Core, Schema, Introspection, Migration, Code Mode) 37 tools
  | "base-relational" // Base: Relational (Core, Trans, Text, Schema, Code Mode) 38 tools
  | "base-analytics" // Base: Analytics (Stats, Events, Code Mode) 27 tools
  | "base-nosql" // Base: NoSQL (DocStore, Spatial, Vector, Code Mode) 33 tools
  | "ecosystem"; // External Tools + Cluster + Code Mode 41 tools

/**
 * MySQL Router REST API configuration
 */
export interface RouterConfig {
  /** Router REST API base URL (e.g., https://localhost:8443) */
  url?: string;

  /** Router API username */
  username?: string;

  /** Router API password */
  password?: string;

  /** Skip TLS certificate verification (for self-signed certs) */
  insecure?: boolean;

  /** API version path (default: /api/20190715) */
  apiVersion?: string;
}

/**
 * MySQL Shell configuration
 */
export interface MySQLShellConfig {
  /** Path to mysqlsh binary (defaults to 'mysqlsh' from PATH) */
  binPath?: string;

  /** Timeout for shell commands in milliseconds (default: 300000 = 5 min) */
  timeout?: number;

  /** Working directory for dump/load operations */
  workDir?: string;
}

/**
 * Tool filter rule
 */
export interface ToolFilterRule {
  /** Rule type: include or exclude */
  type: "include" | "exclude";

  /** Target: group name or tool name */
  target: string;

  /** Whether target is a group (true) or individual tool (false) */
  isGroup: boolean;
}

/**
 * Parsed tool filter configuration
 */
export interface ToolFilterConfig {
  /** Original filter string */
  raw: string;

  /** Parsed rules in order */
  rules: ToolFilterRule[];

  /** Set of enabled tool names after applying rules */
  enabledTools: Set<string>;
}

/**
 * Capabilities supported by a database adapter
 */
export interface AdapterCapabilities {
  /** Supports JSON operations */
  json: boolean;

  /** Supports full-text search */
  fullTextSearch: boolean;

  /** Supports vector/embedding operations */
  vector: boolean;

  /** Supports geospatial operations */
  geospatial: boolean;

  /** Supports transactions */
  transactions: boolean;

  /** Supports prepared statements */
  preparedStatements: boolean;

  /** Supports connection pooling */
  connectionPooling: boolean;

  /** Supports partitioning */
  partitioning: boolean;

  /** Supports replication */
  replication: boolean;

  /** Additional capability flags */
  [key: string]: boolean;
}

/**
 * MCP Tool Annotations (MCP Spec 2025-11-25)
 *
 * Behavioral hints for AI clients to understand tool characteristics.
 * These are hints only - clients may ignore them.
 */
export interface ToolAnnotations {
  /**
   * Tool does not modify state (idempotent reads).
   * AI clients may auto-execute read-only tools without confirmation.
   */
  readOnlyHint?: boolean;

  /**
   * Tool may permanently delete/destroy data.
   * AI clients should require explicit confirmation.
   */
  destructiveHint?: boolean;

  /**
   * Repeated calls with same args produce same result.
   * Useful for caching or retry logic.
   */
  idempotentHint?: boolean;

  /**
   * Tool interacts with external services (network, APIs).
   * May have side effects outside the server.
   */
  openWorldHint?: boolean;

  /**
   * Tool accesses or modifies highly sensitive data (PII, credentials, etc.)
   * or performs critical operations. AI clients should exercise extreme caution.
   */
  sensitiveHint?: boolean;
}

/**
 * Tool definition for registration
 */
export interface ToolDefinition {
  /** Unique tool name */
  name: string;

  /** Human-readable description */
  description: string;

  /** Tool group for filtering */
  group: ToolGroup;

  /** Zod schema for input validation */
  inputSchema: ZodRawShape | ZodType;

  /** Required OAuth scopes */
  requiredScopes?: OAuthScope[];

  /** Tool handler function */
  handler: (params: unknown, context: RequestContext) => Promise<unknown>;

  // MCP 2025-11-25 Tool Enhancements

  /** Human-readable display title (defaults to name if not provided) */
  title?: string;

  /** Zod schema for structured tool output (enables SDK structured output validation) */
  outputSchema?: z.ZodType;

  /** Behavioral hints for AI clients */
  annotations?: ToolAnnotations;
  /** True when the handler itself runs full Zod validation (skips duplicate outer validation in Code Mode) */
  selfValidating?: boolean;
}

/**
 * Tool definition with compile-time `outputSchema` return checking
 * (mirrors `@modelcontextprotocol/server` 2.5.0 `ToolCallback<Input, Output>`).
 */
export interface TypedToolDefinition<TOutput extends ZodType>
  extends Omit<ToolDefinition, "outputSchema" | "handler"> {
  outputSchema: TOutput;
  handler: (
    params: unknown,
    context: RequestContext,
  ) => Promise<z.output<TOutput> | ErrorResponse>;
}

/**
 * Opt-in compile-time helper checking that a tool handler resolves to
 * `z.output<TOutput> | ErrorResponse` whenever `outputSchema` is declared.
 */
export function defineTool<TOutput extends ZodType>(
  tool: TypedToolDefinition<TOutput>,
): ToolDefinition;
export function defineTool(
  tool: Omit<ToolDefinition, "outputSchema">,
): ToolDefinition;
export function defineTool(tool: ToolDefinition): ToolDefinition {
  return tool;
}

/**
 * MCP Resource Annotations (MCP Spec 2025-11-25)
 *
 * Metadata hints for AI clients to understand resource characteristics.
 */
export interface ResourceAnnotations {
  /**
   * Intended audience for this resource.
   * 'user' = display to human, 'assistant' = use in AI context.
   */
  audience?: ("user" | "assistant")[];

  /**
   * Importance level from 0.0 (optional) to 1.0 (required).
   * AI clients may use this for context prioritization.
   */
  priority?: number;

  /**
   * ISO 8601 timestamp of when resource was last modified.
   * Useful for cache invalidation and freshness checks.
   */
  lastModified?: string;
}

/**
 * Resource definition for MCP
 */
export interface ResourceDefinition {
  /** Resource URI template */
  uri: string;

  /** Human-readable name */
  name: string;

  /** Description */
  description: string;

  /** MIME type */
  mimeType?: string;

  /** Resource handler */
  handler: (uri: string, context: RequestContext) => Promise<unknown>;

  // MCP 2025-11-25 Resource Enhancements

  /** Human-readable display title */
  title?: string;

  /** Size in bytes (if known) */
  size?: number;

  /** Time-to-Live for the resource in milliseconds (0 means do not cache) */
  ttlMs?: number;

  /** Cache scope ('public' for shared cache, 'private' for user-specific) */
  cacheScope?: "public" | "private";

  /** Resource metadata annotations */
  annotations?: ResourceAnnotations;
}

/**
 * Prompt definition for MCP
 */
export interface PromptDefinition {
  /** Prompt name */
  name: string;

  /** Description */
  description: string;

  /** Argument definitions */
  arguments?: {
    name: string;
    description: string;
    required?: boolean;
  }[];

  /** Prompt handler */
  handler: (
    args: Record<string, string>,
    context: RequestContext,
  ) => Promise<unknown>;
}
