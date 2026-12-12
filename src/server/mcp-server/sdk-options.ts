/**
 * mysql-mcp - MCP SDK Server Options & Diagnostics Logger
 *
 * Centralizes `SdkMcpServer` construction options across primary (stdio) and
 * per-session HTTP servers, routing `@modelcontextprotocol/server` local
 * diagnostics through `mysql-mcp`'s sanitized stderr logger.
 */

import type { McpServerOptions, SdkLogger } from "@modelcontextprotocol/server";
import type { McpServerConfig } from "../../types/index.js";
import { logger } from "../../utils/logger.js";
import { safeSanitizedJsonStringify } from "../../utils/log-sanitizer.js";

/** Maximum number of variadic SDK diagnostic arguments formatted per call. */
export const MAX_SDK_LOG_ARGS = 16;

/** Maximum character length of a formatted SDK diagnostic message. */
export const MAX_SDK_LOG_CHARS = 4096;

const TRUNCATED_SUFFIX = "...[truncated]";

function formatSdkArg(arg: unknown): string {
  if (typeof arg === "string") return arg;
  if (arg instanceof Error) {
    return arg.message ? `${arg.name}: ${arg.message}` : arg.name;
  }
  if (
    typeof arg === "number" ||
    typeof arg === "boolean" ||
    typeof arg === "bigint" ||
    typeof arg === "symbol" ||
    arg === null ||
    arg === undefined
  ) {
    return String(arg);
  }
  return safeSanitizedJsonStringify(arg);
}

function formatSdkArgs(args: readonly unknown[]): string {
  if (args.length === 0) return "";
  const limit = Math.min(args.length, MAX_SDK_LOG_ARGS);
  const parts: string[] = [];
  for (let i = 0; i < limit; i++) {
    parts.push(formatSdkArg(args[i]));
  }
  if (args.length > MAX_SDK_LOG_ARGS) {
    parts.push(`[+${String(args.length - MAX_SDK_LOG_ARGS)} more args]`);
  }
  const joined = parts.join(" ");
  if (joined.length <= MAX_SDK_LOG_CHARS) {
    return joined;
  }
  return `${joined.slice(0, MAX_SDK_LOG_CHARS - TRUNCATED_SUFFIX.length)}${TRUNCATED_SUFFIX}`;
}

/**
 * [INVARIANT]: Frozen module-level singleton to avoid per-request closure allocation
 * in stateless HTTP sessions. Delegates C0/C1 stripping and inline credential redaction
 * to `logger.logWithModule()`'s single-pass `sanitizeLogText()` pipeline on stderr only.
 */
export const SDK_LOGGER: SdkLogger = Object.freeze({
  debug(...args: unknown[]): void {
    if (!logger.isLevelEnabled("debug")) return;
    logger.logWithModule("SERVER", "debug", formatSdkArgs(args), {
      code: "MCP_SDK",
    });
  },
  warn(...args: unknown[]): void {
    if (!logger.isLevelEnabled("warning")) return;
    logger.logWithModule("SERVER", "warning", formatSdkArgs(args), {
      code: "MCP_SDK",
    });
  },
});

/**
 * Build `SdkMcpServer` constructor options shared by primary and HTTP session servers.
 */
export function buildSdkServerOptions(
  config: McpServerConfig,
  instructions: string,
  options?: { stateless?: boolean },
): McpServerOptions {
  const stateless = options?.stateless === true;
  return {
    capabilities: {
      logging: {},
      resources: stateless ? {} : { subscribe: true },
    },
    instructions,
    logger: SDK_LOGGER,
    ...(config.openTelemetry === true ? { openTelemetry: true } : {}),
  };
}
