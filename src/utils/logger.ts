/**
 * mysql-mcp - Structured Logger
 *
 * Centralized logging utility with RFC 5424 severity levels and structured output.
 * Supports dual-mode logging: stderr for local debugging and MCP protocol notifications.
 *
 * Format: [timestamp] [LEVEL] [MODULE] [CODE] message {context}
 * Example: [2025-12-18T01:30:00Z] [ERROR] [ADAPTER] [MYSQL_CONNECT_FAILED] Failed to connect {"host":"localhost"}
 */

/**
 * RFC 5424 syslog severity levels
 * @see https://datatracker.ietf.org/doc/html/rfc5424#section-6.2.1
 */
import {
  sanitizeLogText,
  safeSanitizedJsonStringify,
} from "./log-sanitizer.js";

export type LogLevel =
  | "debug" // 7 - Debug-level messages
  | "info" // 6 - Informational messages
  | "notice" // 5 - Normal but significant condition
  | "warning" // 4 - Warning conditions
  | "error" // 3 - Error conditions
  | "critical" // 2 - Critical conditions
  | "alert" // 1 - Action must be taken immediately
  | "emergency"; // 0 - System is unusable

/**
 * Module identifiers for log categorization
 */
export type LogModule =
  | "SERVER" // MCP server lifecycle
  | "ADAPTER" // Database adapter operations
  | "AUTH" // OAuth/authentication
  | "TOOLS" // Tool execution
  | "RESOURCES" // Resource handlers
  | "PROMPTS" // Prompt handlers
  | "TRANSPORT" // HTTP/SSE/stdio transport
  | "QUERY" // SQL query execution
  | "POOL" // Connection pool
  | "FILTER" // Tool filtering
  | "ROUTER" // MySQL Router
  | "PROXYSQL" // ProxySQL
  | "SHELL" // MySQL Shell
  | "CLI" // Command line interface
  | "CODEMODE"; // Code Mode sandbox execution

/**
 * Structured log context following MCP logging standards
 */
export interface LogContext {
  /** Module identifier */
  module?: LogModule;
  /** Module-prefixed error/event code (e.g., MYSQL_CONNECT_FAILED) */
  code?: string;
  /** Operation being performed (e.g., executeQuery, connect) */
  operation?: string;
  /** Entity identifier (e.g., table name, connection id) */
  entityId?: string;
  /** Request identifier for tracing */
  requestId?: string;
  /** Error stack trace */
  stack?: string;
  /** Additional context fields */
  [key: string]: unknown;
}

interface LogEntry {
  level: LogLevel;
  module?: LogModule | undefined;
  code?: string | undefined;
  message: string;
  timestamp: string;
  context?: LogContext | undefined;
}

/**
 * RFC 5424 severity priority (lower number = higher severity)
 */
const LEVEL_PRIORITY: Record<LogLevel, number> = {
  emergency: 0,
  alert: 1,
  critical: 2,
  error: 3,
  warning: 4,
  notice: 5,
  info: 6,
  debug: 7,
};

/**
 * MCP-aware structured logger with dual-mode output
 *
 * Follows MCP Server Logging Standards:
 * - Centralized logger writing to stderr only (stdout reserved for MCP protocol)
 * - Include: module, operation, entityId, context, stack traces
 * - Module-prefixed codes (e.g., MYSQL_CONNECT_FAILED, AUTH_TOKEN_INVALID)
 * - Severity: RFC 5424 levels
 * - Format: [timestamp] [LEVEL] [MODULE] [CODE] message {context}
 */
class Logger {
  private minLevel: LogLevel = "info";
  private loggerName = "mysql-mcp";
  private defaultModule: LogModule = "SERVER";

  /**
   * Set the minimum log level
   */
  setLevel(level: LogLevel): void {
    this.minLevel = level;
  }

  /**
   * Get the current minimum log level
   */
  getLevel(): LogLevel {
    return this.minLevel;
  }

  /**
   * Set the logger name
   */
  setLoggerName(name: string): void {
    this.loggerName = name;
  }

  /**
   * Get the logger name
   */
  getLoggerName(): string {
    return this.loggerName;
  }

  /**
   * Set the default module for logs without explicit module
   */
  setDefaultModule(module: LogModule): void {
    this.defaultModule = module;
  }

  private shouldLog(level: LogLevel): boolean {
    return LEVEL_PRIORITY[level] <= LEVEL_PRIORITY[this.minLevel];
  }

  /**
   * Check whether a given severity level will be emitted under the current minLevel.
   */
  isLevelEnabled(level: LogLevel): boolean {
    return this.shouldLog(level);
  }

  /**
   * Format log entry according to MCP logging standard
   * Format: [timestamp] [LEVEL] [MODULE] [CODE] message {context}
   */
  private formatEntry(entry: LogEntry): string {
    const parts: string[] = [
      `[${entry.timestamp}]`,
      `[${entry.level.toUpperCase()}]`,
    ];

    // Add module if present
    if (entry.module) {
      parts.push(`[${entry.module}]`);
    }

    // Add code if present
    if (entry.code) {
      parts.push(`[${entry.code}]`);
    }

    // Add message
    parts.push(entry.message);

    // Add context if present (excluding module and code which are already in the format)
    if (entry.context) {
      if ("module" in entry.context || "code" in entry.context) {
        const restContext: Record<string, unknown> = {};
        let hasRest = false;
        for (const [key, value] of Object.entries(entry.context)) {
          if (key !== "module" && key !== "code") {
            restContext[key] = value;
            hasRest = true;
          }
        }
        if (hasRest) {
          parts.push(safeSanitizedJsonStringify(restContext));
        }
      } else if (Object.keys(entry.context).length > 0) {
        parts.push(safeSanitizedJsonStringify(entry.context));
      }
    }

    return parts.join(" ");
  }

  /**
   * Core logging method
   */
  private log(
    level: LogLevel,
    message: string,
    context?: LogContext,
    explicitModule?: LogModule,
  ): void {
    if (!this.shouldLog(level)) {
      return;
    }

    const sanitizedMessage = sanitizeLogText(message);

    const entry: LogEntry = {
      level,
      module: context?.module ?? explicitModule ?? this.defaultModule,
      code: context?.code !== undefined ? sanitizeLogText(context.code) : undefined,
      message: sanitizedMessage,
      timestamp: new Date().toISOString(),
      context,
    };

    const formatted = this.formatEntry(entry);

    // Write to stderr to avoid interfering with MCP stdio transport
    // Sanitize newlines to prevent log injection
    const safeOutput =
      formatted.includes("\n") || formatted.includes("\r")
        ? formatted.replace(/\n|\r/g, " ")
        : formatted;
    console.error(safeOutput);
  }

  /** @internal Module-scoped logging helper avoiding context cloning */
  logWithModule(
    module: LogModule,
    level: LogLevel,
    message: string,
    context?: LogContext,
  ): void {
    this.log(level, message, context, module);
  }

  // =========================================================================
  // Convenience methods for each log level
  // =========================================================================

  debug(message: string, context?: LogContext): void {
    this.log("debug", message, context);
  }

  info(message: string, context?: LogContext): void {
    this.log("info", message, context);
  }

  notice(message: string, context?: LogContext): void {
    this.log("notice", message, context);
  }

  warn(message: string, context?: LogContext): void {
    this.log("warning", message, context);
  }

  warning(message: string, context?: LogContext): void {
    this.log("warning", message, context);
  }

  error(message: string, context?: LogContext): void {
    this.log("error", message, context);
  }

  critical(message: string, context?: LogContext): void {
    this.log("critical", message, context);
  }

  alert(message: string, context?: LogContext): void {
    this.log("alert", message, context);
  }

  emergency(message: string, context?: LogContext): void {
    this.log("emergency", message, context);
  }

  // =========================================================================
  // Module-scoped logging helpers
  // =========================================================================

  /**
   * Create a child logger scoped to a specific module
   */
  forModule(module: LogModule): ModuleLogger {
    return new ModuleLogger(this, module);
  }
}

/**
 * Module-scoped logger for cleaner code in specific modules
 */
class ModuleLogger {
  constructor(
    private parent: Logger,
    private module: LogModule,
  ) {}

  debug(message: string, context?: LogContext): void {
    this.parent.logWithModule(this.module, "debug", message, context);
  }

  info(message: string, context?: LogContext): void {
    this.parent.logWithModule(this.module, "info", message, context);
  }

  notice(message: string, context?: LogContext): void {
    this.parent.logWithModule(this.module, "notice", message, context);
  }

  warn(message: string, context?: LogContext): void {
    this.parent.logWithModule(this.module, "warning", message, context);
  }

  warning(message: string, context?: LogContext): void {
    this.parent.logWithModule(this.module, "warning", message, context);
  }

  error(message: string, context?: LogContext): void {
    this.parent.logWithModule(this.module, "error", message, context);
  }

  critical(message: string, context?: LogContext): void {
    this.parent.logWithModule(this.module, "critical", message, context);
  }

  alert(message: string, context?: LogContext): void {
    this.parent.logWithModule(this.module, "alert", message, context);
  }

  emergency(message: string, context?: LogContext): void {
    this.parent.logWithModule(this.module, "emergency", message, context);
  }
}

export const logger = new Logger();

const LOG_LEVELS: readonly LogLevel[] = [
  "emergency",
  "alert",
  "critical",
  "error",
  "warning",
  "notice",
  "info",
  "debug",
];

function resolveLogLevel(rawLevel: string): LogLevel | null {
  if (rawLevel === "warn") {
    return "warning";
  }
  return LOG_LEVELS.find((l) => l === rawLevel) ?? null;
}

// Initialize log level from environment
const envLevel = process.env["LOG_LEVEL"]?.toLowerCase();
if (envLevel !== undefined && envLevel !== "") {
  const resolved = resolveLogLevel(envLevel);
  if (resolved !== null) {
    logger.setLevel(resolved);
  }
}
