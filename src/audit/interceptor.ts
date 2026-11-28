/**
 * mysql-mcp — Audit Interceptor
 *
 * Wraps tool execution to produce audit entries for all tool
 * invocations. Write/admin tools are always logged; read-scoped
 * tools are logged only when `--audit-reads` is enabled.
 */

import { performance } from "node:perf_hooks";
import type { AuditLogger } from "./logger.js";
import type { BackupManager, SnapshotQueryAdapter } from "./backup-manager/index.js";
import type { AuditCategory } from "./types.js";
import { getAuthContext } from "../auth/auth-context.js";
import { getRequiredScope } from "../auth/scope-map.js";
import { isRecord } from "../utils/type-guards.js";
import { estimateTokens, estimateObjectTokens } from "../utils/tokens.js";
import { metrics } from "../observability/metrics/index.js";
import { findSuggestion, heuristicCategorize } from "../utils/error-suggestions.js";

/**
 * Audit interceptor interface — used by `DatabaseAdapter.registerTool()`.
 */
export interface AuditInterceptor {
  around<T>(
    toolName: string,
    args: unknown,
    requestId: string,
    fn: () => Promise<T>,
    options?: { logAs?: string },
  ): Promise<T>;
}

const ALWAYS_AUDITED_SCOPES = new Set(["write", "admin"]);

function scopeToCategory(scope: string): AuditCategory {
  if (scope === "admin") return "admin";
  if (scope === "read") return "read";
  return "write";
}

function classifyErrorDetails(errorMessage: string): {
  errorType: string;
  errorCategory: string;
} {
  const match = findSuggestion(errorMessage);
  let errorType = match?.code;
  let errorCategory = match?.category as string | undefined;
  if (!errorType || !errorCategory) {
    const fallback = heuristicCategorize(errorMessage);
    errorType = errorType ?? fallback.type;
    errorCategory = errorCategory ?? fallback.category;
  }
  return { errorType, errorCategory };
}

function extractResultFailure(result: unknown): {
  error: string;
  errorType: string;
  errorCategory: string;
} | null {
  if (typeof result !== "object" || result === null) {
    return null;
  }

  let error: string | undefined;
  if ("isError" in result && result.isError === true) {
    if (
      "structuredContent" in result &&
      typeof result.structuredContent === "object" &&
      result.structuredContent !== null &&
      "error" in result.structuredContent
    ) {
      const scError = (result.structuredContent as Record<string, unknown>)["error"];
      error = typeof scError === "string" ? scError : String(scError);
    } else if (
      "content" in result &&
      Array.isArray(result.content) &&
      result.content.length > 0
    ) {
      const first: unknown = result.content[0];
      if (
        first !== undefined &&
        first !== null &&
        typeof first === "object" &&
        "text" in first
      ) {
        error = String(first.text);
      }
    }
    error ??= "Tool call failed (isError: true)";
  } else if ("success" in result && result.success === false) {
    error =
      "error" in result
        ? typeof result.error === "string"
          ? result.error
          : String(result.error)
        : "Tool call failed (success: false)";
  }

  if (error === undefined) {
    return null;
  }
  const { errorType, errorCategory } = classifyErrorDetails(error);
  return { error, errorType, errorCategory };
}

function estimateResultTokenCount(result: unknown): number | undefined {
  if (typeof result === "object" && result !== null) {
    try {
      return estimateObjectTokens(result) + 12;
    } catch {
      return undefined;
    }
  }
  if (typeof result === "string") {
    const isSql =
      /^\s*(?:SELECT|INSERT|UPDATE|DELETE|WITH|CREATE|ALTER|DROP|PRAGMA)\b/i.test(
        result,
      );
    return estimateTokens(result, isSql ? "sql" : "text");
  }
  return undefined;
}

async function tryPreMutationSnapshot(
  backupManager: BackupManager | undefined,
  queryAdapter: SnapshotQueryAdapter | undefined,
  toolName: string,
  args: unknown,
  requestId: string,
  logAs?: string,
): Promise<string | undefined> {
  if (!backupManager || !queryAdapter || !backupManager.shouldSnapshot(toolName)) {
    return undefined;
  }
  try {
    return await backupManager.createSnapshot(
      toolName,
      isRecord(args) ? args : {},
      requestId,
      queryAdapter,
      logAs,
    );
  } catch {
    return undefined;
  }
}

function emitAuditEntry(
  auditLogger: AuditLogger,
  loggedTool: string,
  scope: string,
  requestId: string,
  durationMs: number,
  success: boolean,
  error: string | undefined,
  promptTokenEstimate: number,
  completionTokens: number | undefined,
  args: unknown,
  backupRef: string | undefined,
): void {
  if (scope === "read") {
    auditLogger.log({
      timestamp: new Date().toISOString(),
      requestId,
      tool: loggedTool,
      category: "read",
      scope,
      durationMs,
      success,
      status: success ? "info" : "error",
      error,
      tokenEstimate: promptTokenEstimate,
      completionTokens,
    });
    return;
  }

  const authCtx = getAuthContext();
  auditLogger.log({
    timestamp: new Date().toISOString(),
    requestId,
    tool: loggedTool,
    category: scopeToCategory(scope),
    scope,
    user: authCtx?.claims?.sub ?? null,
    durationMs,
    success,
    status: success ? "info" : "error",
    error,
    args: auditLogger.config.redact
      ? undefined
      : isRecord(args)
        ? args
        : undefined,
    scopes: authCtx?.scopes ?? [],
    backup: backupRef,
    tokenEstimate: promptTokenEstimate,
    completionTokens,
  });
}

function classifyThrownAuditError(err: unknown): {
  error: string;
  errorType: string;
  errorCategory: string;
  tokenEstimate: number;
} {
  const error = err instanceof Error ? err.message : String(err);
  const { errorType, errorCategory } =
    err instanceof Error && err.name === "ZodError"
      ? { errorType: "VALIDATION_ERROR", errorCategory: "validation" }
      : classifyErrorDetails(error);
  const tokenEstimate =
    estimateObjectTokens({
      success: false,
      error,
      code: "INTERNAL_ERROR",
      category: "internal",
      recoverable: false,
    }) + 12;
  return { error, errorType, errorCategory, tokenEstimate };
}

/**
 * Create an audit interceptor bound to the given logger.
 */
export function createAuditInterceptor(
  auditLogger: AuditLogger,
  backupManager?: BackupManager,
  queryAdapter?: SnapshotQueryAdapter,
): AuditInterceptor {
  const auditReads = auditLogger.config.auditReads;

  return {
    async around<T>(
      toolName: string,
      args: unknown,
      requestId: string,
      fn: () => Promise<T>,
      options?: { logAs?: string },
    ): Promise<T> {
      const scope = getRequiredScope(toolName);
      const shouldAudit = ALWAYS_AUDITED_SCOPES.has(scope) || auditReads;
      const start = performance.now();

      let success = true;
      let error: string | undefined;
      let errorType: string | undefined;
      let errorCategory: string | undefined;
      let tokenEstimate: number | undefined;
      let promptTokenEstimate = 0;

      try {
        promptTokenEstimate = estimateObjectTokens(args ?? {}) + 12;
      } catch {
        // ignore
      }

      const backupRef = await tryPreMutationSnapshot(
        backupManager, queryAdapter, toolName, args, requestId, options?.logAs,
      );

      try {
        const result = await fn();
        const failure = extractResultFailure(result);
        if (failure !== null) {
          success = false;
          ({ error, errorType, errorCategory } = failure);
        }
        tokenEstimate = estimateResultTokenCount(result);
        return result;
      } catch (err) {
        success = false;
        ({ error, errorType, errorCategory, tokenEstimate } = classifyThrownAuditError(err));
        throw err;
      } finally {
        const durationMs = Math.round(performance.now() - start);
        const loggedTool = options?.logAs ?? toolName;

        metrics.recordToolCall(
          loggedTool, durationMs, success, promptTokenEstimate, tokenEstimate ?? 0, errorType, errorCategory,
        );

        if (shouldAudit) {
          emitAuditEntry(
            auditLogger, loggedTool, scope, requestId, durationMs, success,
            error, promptTokenEstimate, tokenEstimate, args, backupRef,
          );
        }
      }
    },
  };
}
