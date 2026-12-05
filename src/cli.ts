#!/usr/bin/env node
/**
 * mysql-mcp - Command Line Interface
 *
 * Entry point for running the mysql-mcp server from the command line.
 */

import type { McpServer } from "./server/mcp-server/mcp-server.js";
import type { MySQLAdapter } from "./adapters/mysql/mysql-adapter/index.js";
import type {
  McpServerConfig,
  DatabaseConfig,
  OAuthConfig,
} from "./types/index.js";
import { parseArgs } from "./cli/args/parse-args.js";
import type { logger as LoggerInstance } from "./utils/logger.js";
import { isRecord } from "./utils/type-guards.js";
import { cliError, cliInfo, cliFatal } from "./cli/output.js";

/**
 * Tool groups that don't require a MySQL database connection.
 * These tools connect to external services via HTTP/CLI.
 */
const MYSQL_OPTIONAL_GROUPS = new Set(["router", "proxysql", "shell"]);

/**
 * Check if the tool filter only includes groups that don't need MySQL connection.
 * Returns true if MySQL connection can be skipped.
 */
async function canSkipMySQLConnection(toolFilter: string | undefined): Promise<boolean> {
  if (!toolFilter || toolFilter.trim() === "") return false;
  const { parseToolFilter, getToolGroup } = await import("./filtering/tool-filter.js");
  const { rules, enabledTools } = parseToolFilter(toolFilter);
  if (enabledTools.size === 0 || !rules.some((r) => r.type === "include")) {
    return false;
  }
  const codemodeExplicit = rules.some(
    (r) =>
      r.type === "include" &&
      (r.target === "codemode" || r.target === "mysql_execute_code"),
  );
  let nonAutoInjectedCount = 0;
  for (const toolName of enabledTools) {
    if (toolName === "mysql_execute_code" && !codemodeExplicit) {
      continue;
    }
    nonAutoInjectedCount++;
    const group = getToolGroup(toolName);
    if (!group || !MYSQL_OPTIONAL_GROUPS.has(group)) {
      return false;
    }
  }
  return nonAutoInjectedCount > 0;
}

function redactSslFields(ssl: Record<string, unknown>): void {
  for (const field of ["key", "passphrase", "cert", "ca", "pfx"] as const) {
    if (ssl[field] !== undefined) ssl[field] = "***REDACTED***";
  }
}

function redactDatabaseConfig(db: Record<string, unknown>): void {
  if (typeof db["password"] === "string") db["password"] = "***REDACTED***";
  if (typeof db["connectionString"] === "string") {
    db["connectionString"] = "***REDACTED***";
  }
  const ssl = db["ssl"];
  if (isRecord(ssl)) {
    redactSslFields(ssl);
  } else if (typeof ssl === "string" && ssl !== "true" && ssl !== "false") {
    db["ssl"] = "***REDACTED***";
  }
  const options = db["options"];
  if (isRecord(options)) {
    if (typeof options["password"] === "string") options["password"] = "***REDACTED***";
    if (isRecord(options["ssl"])) {
      redactSslFields(options["ssl"]);
    } else if (typeof options["ssl"] === "string" && options["ssl"] !== "true" && options["ssl"] !== "false") {
      options["ssl"] = "***REDACTED***";
    }
  }
}

function redactConfigForDump(payload: {
  config: Partial<McpServerConfig>;
  databases: DatabaseConfig[];
  oauth: OAuthConfig | undefined;
}): Record<string, unknown> {
  const parsed: unknown = JSON.parse(JSON.stringify(payload));
  const safeConfig: Record<string, unknown> = isRecord(parsed) ? parsed : {};
  const config = safeConfig["config"];
  if (isRecord(config) && typeof config["authToken"] === "string") {
    config["authToken"] = "***REDACTED***";
  }
  const oauth = safeConfig["oauth"];
  if (isRecord(oauth) && typeof oauth["jwksUri"] === "string") {
    oauth["jwksUri"] = "***REDACTED***";
  }
  const databases = safeConfig["databases"];
  if (Array.isArray(databases)) {
    for (const db of databases) {
      if (isRecord(db)) redactDatabaseConfig(db);
    }
  }
  return safeConfig;
}

function registerAdapters(
  server: McpServer,
  AdapterCtor: new () => MySQLAdapter,
  databases: DatabaseConfig[],
  toolFilter: string | undefined,
  skipMySQLConnection: boolean,
  log: typeof LoggerInstance,
): void {
  for (const dbConfig of databases) {
    if (dbConfig.type !== "mysql") continue;
    const adapter = new AdapterCtor();
    const adapterName = `mysql:${dbConfig.database ?? "default"}`;
    server.registerAdapter(adapter, adapterName);

    if (skipMySQLConnection) {
      log.info("Skipping MySQL connection (not needed for selected tools)", { toolFilter });
      continue;
    }

    // Register first, connect asynchronously to prevent client startup deadline timeouts
    adapter.connect(dbConfig).catch((error: unknown) => {
      log.error(
        `Failed to connect to database ${dbConfig.database ?? "default"} in background`,
        { error: String(error) },
      );
    });
  }

  if (databases.length === 0 && skipMySQLConnection) {
    log.info("Running without MySQL connection (external tools only)", { toolFilter });
    server.registerAdapter(new AdapterCtor(), "mysql:external");
  }
}

function setupProcessSignalHandlers(server: McpServer, log: typeof LoggerInstance): void {
  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    cliInfo("Shutting down...");
    try {
      await server.stop();
    } catch (error) {
      log.error("Error stopping server during shutdown", { error: String(error) });
    } finally {
      process.exit(0);
    }
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  process.on("unhandledRejection", (err: unknown) => {
    if (err instanceof Error && err.message === "Script execution timed out.") {
      log.warn("Caught unhandled isolated-vm timeout rejection to prevent server crash", {
        error: err.message,
      });
      return;
    }
    log.error("Unhandled promise rejection", { error: String(err) });
  });
}

/**
 * Main entry point
 */
export async function main(args?: {
  config: Partial<McpServerConfig>;
  databases: DatabaseConfig[];
  oauth: OAuthConfig | undefined;
  shouldExit?: boolean;
  dumpConfig?: boolean;
}): Promise<void> {
  const { config, databases, oauth, shouldExit, dumpConfig } = args ?? await parseArgs();

  if (dumpConfig) {
    const safeConfig = redactConfigForDump({ config, databases, oauth });
    process.stdout.write(JSON.stringify(safeConfig, null, 2) + "\n");
    process.exit(0);
  }

  if (shouldExit) {
    process.exit(0);
  }

  const skipMySQLConnection = await canSkipMySQLConnection(config.toolFilter);
  if (databases.length === 0 && !skipMySQLConnection) {
    cliError("No database connection specified", "Use --mysql or environment variables. Run with --help for usage information.");
    process.exit(1);
  }

  if (oauth?.enabled) {
    cliInfo("OAuth authentication enabled");
  }

  const [{ createServer }, { MySQLAdapter }, { logger }] = await Promise.all([
    import("./server/mcp-server/index.js"),
    import("./adapters/mysql/mysql-adapter/index.js"),
    import("./utils/logger.js"),
  ]);

  const server = createServer({
    ...config,
    databases,
    ...(oauth !== undefined ? { oauth } : {}),
  });
  setupProcessSignalHandlers(server, logger);

  try {
    registerAdapters(
      server,
      MySQLAdapter,
      databases,
      config.toolFilter,
      skipMySQLConnection,
      logger,
    );
    await server.start();
  } catch (error) {
    try {
      await server.stop();
    } catch {
      // Best-effort cleanup before fatal exit
    }
    cliFatal("Server startup failed", error);
  }
}

import { fileURLToPath } from "url";
import { realpathSync } from "fs";

// Only run if this file is the main module (supports global npm symlinks)
const isMainModule = (() => {
  if (!process.argv[1]) return false;
  try {
    const realArgv1 = realpathSync(process.argv[1]);
    const realImportMeta = realpathSync(fileURLToPath(import.meta.url));
    return realArgv1 === realImportMeta;
  } catch {
    return false;
  }
})();

if (isMainModule) {
  main().catch((error: unknown) => {
    cliFatal("Unhandled fatal error", error);
  });
}
