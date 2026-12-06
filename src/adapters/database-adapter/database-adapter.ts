/**
 * mysql-mcp - Database Adapter Interface
 *
 * Abstract base class that all database adapters must implement.
 * Provides a consistent interface for database operations.
 */

import { EventEmitter } from "node:events";
import type { McpServer } from "@modelcontextprotocol/server";
import type {
  DatabaseType,
  DatabaseConfig,
  QueryResult,
  SchemaInfo,
  TableInfo,
  HealthStatus,
  AdapterCapabilities,
  ToolDefinition,
  ResourceDefinition,
  PromptDefinition,
  RequestContext,
  ToolGroup,
} from "../../types/index.js";
import type { AuditInterceptor } from "../../audit/interceptor.js";
import type { BackupManager } from "../../audit/backup-manager/index.js";
import type { AuditLogger } from "../../audit/logger.js";
import { validateSqlSafety } from "./validation.js";
import {
  registerTools,
  registerTool,
  registerResources,
  registerResource,
  registerPrompts,
  registerPrompt,
} from "./registration.js";

/**
 * Abstract base class for database adapters
 */
export abstract class DatabaseAdapter extends EventEmitter {
  /** Database type identifier */
  abstract readonly type: DatabaseType;

  /** Human-readable adapter name */
  abstract readonly name: string;

  /** Adapter version */
  abstract readonly version: string;

  /** Connection state */
  protected connected = false;

  /**
   * Connect to the database
   * @param config - Database connection configuration
   */
  abstract connect(config: DatabaseConfig): Promise<void>;

  /**
   * Disconnect from the database
   */
  abstract disconnect(): Promise<void>;

  /**
   * Check if connected to the database
   */
  isConnected(): boolean {
    return this.connected;
  }

  /**
   * Get health status of the database connection
   */
  abstract getHealth(): Promise<HealthStatus>;

  /**
   * Execute a read-only query (SELECT)
   * @param sql - SQL query string
   * @param params - Query parameters for prepared statements
   */
  abstract executeReadQuery(
    sql: string,
    params?: unknown[],
  ): Promise<QueryResult>;

  /**
   * Execute a write query (INSERT, UPDATE, DELETE)
   * @param sql - SQL query string
   * @param params - Query parameters for prepared statements
   */
  abstract executeWriteQuery(
    sql: string,
    params?: unknown[],
  ): Promise<QueryResult>;

  /**
   * Execute any query (for admin operations)
   * @param sql - SQL query string
   * @param params - Query parameters for prepared statements
   */
  abstract executeQuery(sql: string, params?: unknown[]): Promise<QueryResult>;

  /**
   * Get full database schema information
   */
  abstract getSchema(): Promise<SchemaInfo>;

  /**
   * List all tables in the database
   */
  abstract listTables(): Promise<TableInfo[]>;

  /**
   * Describe a specific table's structure
   * @param tableName - Name of the table
   */
  abstract describeTable(tableName: string): Promise<TableInfo>;

  /**
   * List available schemas/databases
   */
  abstract listSchemas(): Promise<string[]>;

  /**
   * Get adapter capabilities
   */
  abstract getCapabilities(): AdapterCapabilities;

  /**
   * Get supported tool groups for this adapter
   */
  abstract getSupportedToolGroups(): ToolGroup[];

  /**
   * Get all tool definitions for this adapter
   */
  abstract getToolDefinitions(): ToolDefinition[];

  /**
   * Get all resource definitions for this adapter
   */
  abstract getResourceDefinitions(): ResourceDefinition[];

  /**
   * Get all prompt definitions for this adapter
   */
  abstract getPromptDefinitions(): PromptDefinition[];

  protected auditLogger: AuditLogger | null = null;
  protected auditInterceptor: AuditInterceptor | null = null;
  protected backupManager: BackupManager | null = null;
  protected allowedIoRoots: string[] = [];
  protected excludedTools: ReadonlySet<string> = new Set();
  protected enabledTools: ReadonlySet<string> | null = null;

  /**
   * Inject explicitly excluded tool names from `--tool-filter` rules so Code Mode
   * bindings honor explicit `-group`/`-tool` exclusions.
   */
  setExcludedTools(tools: ReadonlySet<string>): void {
    this.excludedTools = new Set(tools);
  }

  getExcludedTools(): ReadonlySet<string> {
    return this.excludedTools;
  }

  /**
   * Inject the enabled tool set from `--tool-filter` so prompt indexes and
   * helpers reflect the active filter configuration.
   */
  setEnabledTools(tools: ReadonlySet<string> | null): void {
    this.enabledTools = tools !== null ? new Set(tools) : null;
  }

  getEnabledTools(): ReadonlySet<string> | null {
    return this.enabledTools;
  }

  setAllowedIoRoots(roots: string[] | undefined): void {
    this.allowedIoRoots = roots ?? [];
  }

  getAllowedIoRoots(): string[] {
    return this.allowedIoRoots;
  }

  setAuditInterceptor(interceptor: AuditInterceptor): void {
    this.auditInterceptor = interceptor;
  }

  setBackupManager(manager: BackupManager): void {
    this.backupManager = manager;
  }

  setAuditLogger(logger: AuditLogger): void {
    this.auditLogger = logger;
  }

  getAuditLogger(): AuditLogger | null {
    return this.auditLogger;
  }

  getBackupManager(): BackupManager | null {
    return this.backupManager;
  }

  /**
   * Get the audit interceptor (used by Code Mode to wrap inner tool calls).
   */
  getAuditInterceptor(): AuditInterceptor | null {
    return this.auditInterceptor;
  }

  registerTools(server: McpServer, enabledTools: Set<string>, quiet = false): void {
    registerTools(this, server, enabledTools, quiet);
  }

  protected registerTool(server: McpServer, tool: ToolDefinition): void {
    registerTool(this, server, tool);
  }

  registerResources(server: McpServer, quiet = false): void {
    registerResources(this, server, quiet);
  }

  protected registerResource(
    server: McpServer,
    resource: ResourceDefinition,
  ): void {
    registerResource(this, server, resource);
  }

  registerPrompts(server: McpServer, quiet = false): void {
    registerPrompts(this, server, quiet);
  }

  protected registerPrompt(server: McpServer, prompt: PromptDefinition): void {
    registerPrompt(this, server, prompt);
  }

  /**
   * Validate query for safety (SQL injection prevention)
   * @param sql - SQL query to validate
   * @param isReadOnly - Whether to enforce read-only restrictions
   */
  validateQuery(sql: string, isReadOnly: boolean): void {
    validateSqlSafety(sql, isReadOnly);
  }

  /**
   * Return the configured default database/schema name, if any.
   */
  getDefaultDatabase(): string | undefined {
    return undefined;
  }

  /**
   * Create a request context for tool execution
   */
  createContext(
    requestId?: string,
    server?: McpServer,
    progressToken?: string | number,
  ): RequestContext {
    const context: RequestContext = {
      timestamp: new Date(),
      requestId: requestId ?? crypto.randomUUID(),
    };
    if (server !== undefined) {
      context.server = server;
    }
    if (progressToken !== undefined) {
      context.progressToken = progressToken;
    }
    return context;
  }

  /**
   * Get adapter info for logging/debugging
   */
  getInfo(): Record<string, unknown> {
    return {
      type: this.type,
      name: this.name,
      version: this.version,
      connected: this.connected,
      capabilities: this.getCapabilities(),
      toolGroups: this.getSupportedToolGroups(),
    };
  }
}
