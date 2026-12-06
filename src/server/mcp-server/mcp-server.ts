/**
 * mysql-mcp - MCP Server
 *
 * Main MCP server implementation with adapter registration,
 * tool filtering, and transport handling.
 */
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import {
  McpServer as SdkMcpServer,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import { INSTRUCTIONS } from "../../constants/server-instructions.js";
import { CODEMODE_HELP } from "../../constants/instructions/codemode.js";
import type { DatabaseAdapter } from "../../adapters/database-adapter/index.js";
import { SubscriptionManager } from "../subscription-manager.js";
import type * as http from "node:http";
import path from "node:path";
import type {
  McpServerConfig,
  TransportType,
  ToolFilterConfig,
} from "../../types/index.js";
import {
  parseToolFilter,
  getExplicitlyExcludedTools,
  getFilterSummary,
} from "../../filtering/tool-filter.js";
import { assertHttpBindIsSafe } from "../../transports/http/server/allowed-hosts.js";
import { logger } from "../../utils/logger.js";
import { mcpLogger } from "../../logging/mcp-logging.js";
import { progressFactory } from "../../progress/progress-reporter.js";
import { AuditLogger } from "../../audit/logger.js";
import { BackupManager } from "../../audit/backup-manager/index.js";
import { createAuditInterceptor } from "../../audit/interceptor.js";
import { metrics } from "../../observability/metrics/index.js";
import { SystemDb } from "../../observability/system-db.js";
import { cleanupCodeMode } from "../../adapters/mysql/tools/codemode/index.js";

import { applySdkPatch } from "./sdk-patch.js";
import { loadBundledSkillCatalog } from "./bundled-skills.js";
import type { SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import { DEFAULT_CONFIG } from "./config.js";
import {
  registerHelpResources,
  registerAuditResource,
  registerObservabilityResource,
  registerDynamicTableResource,
} from "./resources.js";
import { setupSubscriptions } from "./subscriptions.js";
import {
  createConfiguredHttpTransport,
  startStdioMetricsServer,
} from "./transport-factory.js";

applySdkPatch();

export function buildServerInstructions(enabledTools: ReadonlySet<string>): string {
  const hasCodeMode = enabledTools.has("mysql_execute_code");
  return hasCodeMode ? `${INSTRUCTIONS}\n\n${CODEMODE_HELP}` : INSTRUCTIONS;
}

/**
 * MySQL MCP Server
 */
export class McpServer {
  private server: SdkMcpServer;
  private adapters = new Map<string, DatabaseAdapter>();
  private config: McpServerConfig;
  private toolFilter: ToolFilterConfig;
  private readonly instructions: string;
  private started = false;
  private stdioConnected = false;
  private activeTransport: { stop(): Promise<void> } | null = null;
  private auditLogger: AuditLogger | null = null;
  private backupManager: BackupManager | null = null;
  private systemDb: SystemDb | null = null;
  private systemDbInitPromise: Promise<void> | null = null;
  public readonly subscriptionManager: SubscriptionManager;
  private healthInterval: NodeJS.Timeout | null = null;
  private metricsHttpServer: http.Server | null = null;
  private skillCatalog: SkillCatalog | null = null;
  private skillsAttached = false;
  private stdinCloseHandler: (() => void) | null = null;
  private stopPromise: Promise<void> | null = null;

  constructor(config: Partial<McpServerConfig> = {}) {
    let normalizedAuthToken: string | undefined;
    if (config.authToken !== undefined) {
      normalizedAuthToken = config.authToken.trim();
      if (normalizedAuthToken === "") {
        throw new Error("authToken must not be blank or whitespace-only");
      }
    }
    this.config = {
      ...DEFAULT_CONFIG,
      ...config,
      ...(normalizedAuthToken !== undefined ? { authToken: normalizedAuthToken } : {}),
    };
    this.toolFilter = parseToolFilter(this.config.toolFilter);
    this.instructions = buildServerInstructions(this.toolFilter.enabledTools);

    this.server = new SdkMcpServer(
      { name: this.config.name, version: this.config.version },
      {
        capabilities: { logging: {}, resources: { subscribe: true } },
        instructions: this.instructions,
      },
    );

    this.subscriptionManager = new SubscriptionManager(this.server);
    setupSubscriptions(
      this.server,
      this.subscriptionManager,
      () => this.adapters.values().next().value?.getDefaultDatabase(),
    );

    this.healthInterval = setInterval(() => {
      if (this.subscriptionManager.hasSubscribers("mysql://health")) {
        void this.subscriptionManager.notifyResourceUpdated("mysql://health");
      }
    }, 60_000);
    this.healthInterval.unref();

    registerHelpResources(this);
    registerObservabilityResource(this.server);
    registerDynamicTableResource(this);
    mcpLogger.setServer(this.server);

    if (this.config.auditConfig?.enabled) {
      this.initAuditSubsystem(this.config.auditConfig);
    }
    if (
      this.systemDb === null &&
      (this.config.metricsExport === "prometheus" || this.config.metricsExport === true)
    ) {
      metrics.enableHistoricalJsonlSync();
    }

    progressFactory.setServer(this.server);
    if (this.toolFilter.rules.length > 0) {
      logger.info(getFilterSummary(this.toolFilter));
    }
    logger.info("MCP Server initialized", {
      name: this.config.name,
      version: this.config.version,
      toolFilter: this.config.toolFilter ?? "none",
      capabilities: ["logging"],
    });
  }

  private initAuditSubsystem(
    auditConfig: NonNullable<McpServerConfig["auditConfig"]>,
  ): void {
    this.auditLogger = new AuditLogger(auditConfig);
    metrics.setAuditLogger(this.auditLogger);
    if (auditConfig.backup?.enabled) {
      this.backupManager = new BackupManager(auditConfig.backup, auditConfig.logPath);
    }
    registerAuditResource(this.server, this.auditLogger, this.backupManager);

    const isExporter =
      this.config.metricsExport === "prometheus" || this.config.metricsExport === true;
    if (!isExporter && auditConfig.logPath.trim().toLowerCase() !== "stderr") {
      const dbPath = auditConfig.logPath.replace(/\.jsonl$/, "") + ".sqlite";
      const db = new SystemDb({ dbPath });
      this.systemDb = db;
      metrics.setSystemDb(db);
      this.systemDbInitPromise = db
        .init()
        .then(() => {
          this.auditLogger?.setSystemDb(db);
        })
        .catch((err: unknown) => {
          logger.error("Failed to initialize SystemDb", { error: String(err) });
        });
    }
  }

  /**
   * Register a database adapter
   */
  registerAdapter(adapter: DatabaseAdapter, alias?: string): void {
    const key = alias ?? `${adapter.type}:default`;

    if (this.adapters.has(key)) {
      logger.warn(`Adapter already registered: ${key}`);
      return;
    }

    this.adapters.set(key, adapter);

    const allTools = adapter.getToolDefinitions();
    const allResources = adapter.getResourceDefinitions();
    const allPrompts = adapter.getPromptDefinitions();

    if (this.auditLogger) {
      const interceptor = createAuditInterceptor(
        this.auditLogger,
        this.backupManager ?? undefined,
        adapter,
      );
      adapter.setAuditInterceptor(interceptor);
      adapter.setAuditLogger(this.auditLogger);
      if (this.backupManager) {
        adapter.setBackupManager(this.backupManager);
      }
    }

    // [INVARIANT]: setAllowedIoRoots/setExcludedTools/setEnabledTools must precede registerTools so Code Mode bindings honor active filter/roots.
    adapter.setAllowedIoRoots(this.config.allowedIoRoots);
    if (typeof adapter.setExcludedTools === "function") {
      adapter.setExcludedTools(getExplicitlyExcludedTools(this.toolFilter));
    }
    if (typeof adapter.setEnabledTools === "function") {
      adapter.setEnabledTools(this.toolFilter.enabledTools);
    }

    adapter.registerTools(this.server, this.toolFilter.enabledTools);
    adapter.registerResources(this.server);
    adapter.registerPrompts(this.server);

    adapter.on("schemaChanged", () => {
      void this.subscriptionManager.notifySchemaSubscribers();
    });

    const enabledToolCount = allTools.filter((t) =>
      this.toolFilter.enabledTools.has(t.name),
    ).length;

    if (!this.config.toolFilter && enabledToolCount > 50) {
      logger.warn(`CONTEXT BLOAT WARNING: ${enabledToolCount} tools are being registered without a tool filter.`);
      logger.warn(`  This may consume excessive context window in the LLM. Consider using '--tool-filter codemode' or '--tool-filter starter' to save tokens.`);
    }

    logger.info(`Registered adapter: ${adapter.name} (${key})`);
    logger.info(`  Tools: ${enabledToolCount}/${allTools.length} enabled`);
    logger.info(`  Resources: ${allResources.length}`);
    logger.info(`  Prompts: ${allPrompts.length}`);
    mcpLogger.info(
      `Database adapter registered: ${adapter.name} (${enabledToolCount} tools, ${allResources.length} resources, ${allPrompts.length} prompts)`,
    );
  }

  getAdapter(key: string): DatabaseAdapter | undefined {
    return this.adapters.get(key);
  }

  getAdapters(): Map<string, DatabaseAdapter> {
    return this.adapters;
  }

  async start(): Promise<void> {
    if (this.started) {
      logger.warn("Server already started");
      return;
    }

    // [INVARIANT]: Do NOT await systemDbInitPromise here;
    // blocking start() delays the MCP initialize handshake, causing
    // clients to throw 'context deadline exceeded' under heavy machine load.
    // AuditLogger safely queues entries until the system database is ready.

    logger.info("Starting MCP server...");

    const validIoRoots = (this.config.allowedIoRoots ?? []).filter(
      (root) => root.trim() !== "" && path.isAbsolute(root.trim()),
    );

    if (
      (this.config.transport === "http" || this.config.transport === "sse") &&
      validIoRoots.length === 0
    ) {
      const msg =
        "CRITICAL SECURITY ERROR: HTTP transport requires ALLOWED_IO_ROOTS to be configured.";
      logger.error(msg);
      throw new ProtocolError(ProtocolErrorCode.InvalidRequest, msg);
    }

    if (validIoRoots.length === 0) {
      logger.warn(
        "SECURITY WARNING: ALLOWED_IO_ROOTS is empty. Tools that require filesystem access will be blocked.",
      );
    }

    try {
      // [INTENT] Serve bundled skills (SEP-2640) before any transport connects.
      if (!this.skillsAttached) {
        this.skillCatalog ??= (await loadBundledSkillCatalog()) ?? null;
        this.skillCatalog?.attach(this.server);
        this.skillsAttached = true;
      }

      await this.startTransport(this.config.transport);
      this.started = true;

      if (this.config.transport === "stdio") {
        mcpLogger.setConnected(true);
        mcpLogger.info("MySQL MCP server ready", {
          transport: this.config.transport,
        });
      }

      logger.info("Server started successfully");
    } catch (error) {
      logger.error("Failed to start server", { error: String(error) });
      throw error;
    }
  }

  private async startTransport(transport: TransportType): Promise<void> {
    switch (transport) {
      case "stdio":
        await this.startStdioTransport();
        break;
      case "http":
      case "sse": {
        const hasAuth =
          this.config.oauth?.enabled === true ||
          (this.config.authToken !== undefined && this.config.authToken !== "");
        assertHttpBindIsSafe(this.config.host ?? "127.0.0.1", hasAuth);
        const httpTransport = await createConfiguredHttpTransport(this);

        if (!hasAuth) {
          logger.warn(
            "WARNING: HTTP transport started without authentication. " +
              "Use --oauth-enabled or --auth-token for production deployments.",
          );
        }

        await httpTransport.start();
        this.activeTransport = httpTransport;
        break;
      }
      default:
        throw new ProtocolError(ProtocolErrorCode.InvalidRequest, `Unknown transport: ${String(transport)}`);
    }
  }

  private async startStdioTransport(): Promise<void> {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    this.stdioConnected = true;

    // Bust agent IDE caches (force tool/resource reload on reconnect)
    try {
      this.server.sendToolListChanged();
      this.server.sendResourceListChanged();
    } catch (e) {
      logger.warn("Failed to notify list change", { error: String(e) });
    }

    // If stdin closes, it means the client has disconnected.
    // We must shut down gracefully to ensure metrics and audit logs are flushed.
    if (this.stdinCloseHandler === null) {
      this.stdinCloseHandler = () => {
        logger.info("Stdio transport closed, triggering graceful shutdown");
        void this.stop().finally(() => {
          if (process.env["NODE_ENV"] !== "test") {
            process.exit(0);
          }
        });
      };
      process.stdin.on("close", this.stdinCloseHandler);
    }

    if (
      this.config.metricsExport === "prometheus" ||
      this.config.metricsExport === true
    ) {
      this.metricsHttpServer = startStdioMetricsServer(this.config);
    }
  }

  async stop(): Promise<void> {
    if (this.stopPromise !== null) {
      return this.stopPromise;
    }
    this.stopPromise = this.performStop().finally(() => {
      this.stopPromise = null;
    });
    return this.stopPromise;
  }

  private async performStop(): Promise<void> {
    if (this.stdinCloseHandler !== null) {
      process.stdin.off("close", this.stdinCloseHandler);
      this.stdinCloseHandler = null;
    }

    const wasStarted = this.started;
    if (wasStarted) {
      logger.info("Stopping MCP server...");
      mcpLogger.setConnected(false);

      await Promise.allSettled(
        [...this.adapters.entries()].map(async ([key, adapter]) => {
          try {
            await adapter.disconnect();
            logger.info(`Disconnected adapter: ${key}`);
          } catch (error) {
            logger.error(`Error disconnecting adapter ${key}`, {
              error: String(error),
            });
          }
        }),
      );

      if (this.activeTransport) {
        try {
          await this.activeTransport.stop();
        } catch (error) {
          logger.error("Error stopping transport", { error: String(error) });
        }
        this.activeTransport = null;
      }
    }

    if (this.backupManager) {
      await this.backupManager.flush();
      this.backupManager = null;
    }
    // [INVARIANT]: Shutdown ordering — flush backupManager, await systemDbInitPromise, close auditLogger and metrics before systemDb.close() to avoid dropping buffered writes.
    if (this.systemDbInitPromise) {
      await this.systemDbInitPromise;
      this.systemDbInitPromise = null;
    }
    if (this.auditLogger) {
      await this.auditLogger.close();
      this.auditLogger = null;
    }
    metrics.close();
    if (this.systemDb) {
      this.systemDb.close();
      this.systemDb = null;
    }

    if (this.healthInterval) {
      clearInterval(this.healthInterval);
      this.healthInterval = null;
    }

    if (this.metricsHttpServer) {
      await new Promise<void>((resolve) => {
        this.metricsHttpServer?.close(() => resolve());
        this.metricsHttpServer?.closeIdleConnections?.();
      });
      this.metricsHttpServer = null;
    }

    cleanupCodeMode();

    if (wasStarted || this.stdioConnected) {
      await this.server.close();
      this.started = false;
      this.stdioConnected = false;
      logger.info("Server stopped");
    }
  }

  getConfig(): McpServerConfig {
    return { ...this.config };
  }

  getToolFilter(): ToolFilterConfig {
    return this.toolFilter;
  }

  getInstructions(): string {
    return this.instructions;
  }

  getAuditLogger(): AuditLogger | null {
    return this.auditLogger;
  }

  getBackupManager(): BackupManager | null {
    return this.backupManager;
  }

  isRunning(): boolean {
    return this.started;
  }

  getSdkServer(): SdkMcpServer {
    return this.server;
  }

  getSkillCatalog(): SkillCatalog | null {
    return this.skillCatalog;
  }
}

/**
 * Create a new MCP server instance
 */
export function createServer(config: Partial<McpServerConfig> = {}): McpServer {
  return new McpServer(config);
}
