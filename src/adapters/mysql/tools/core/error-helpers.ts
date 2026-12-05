/**
 * Centralized Error Helpers for MySQL-MCP
 *
 * Provides consistent error formatting across all tool handlers.
 * Replaces ad-hoc error message cleaning scattered across individual files.
 */

import { ZodError } from "zod";
import { MySQLMcpError } from "../../../../types/index.js";
import {
  ErrorCategory,
  type ErrorResponse,
} from "../../../../types/index.js";
import { Buffer } from "node:buffer";

/**
 * Extract human-readable messages from a ZodError instead of raw JSON array.
 * Replaces ~30 local copies of this function across tool files.
 */
export function formatZodError(error: ZodError): string {
  return (
    "Validation error: " +
    error.issues
      .map((i) => {
        const path = i.path.join(".");
        return path ? `${path}: ${i.message}` : i.message;
      })
      .join("; ")
  );
}

/**
 * Format a MySQL error into a clean, human-readable message.
 *
 * Strips adapter/driver prefixes and MySQL error code prefixes,
 * returning just the meaningful error description.
 *
 * @example
 * formatMysqlError(new Error("Query failed: ER_NO_SUCH_TABLE: Table 'testdb.xyz' does not exist"))
 * // => "Table 'testdb.xyz' does not exist"
 *
 * formatMysqlError(new Error("Execute failed: ER_DUP_ENTRY: Duplicate entry '1' for key 'PRIMARY'"))
 * // => "Duplicate entry '1' for key 'PRIMARY'"
 */
export function formatMysqlError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);

  return (
    message
      // Strip adapter-layer prefixes (Raw query failed: / Query fallback failed: / Query failed: / Execute failed:)
      .replace(
        /^(?:(?:Raw query failed|Query fallback failed|Query failed|Execute failed):\s*)*/i,
        "",
      )
      // Strip MySQL error code prefixes (ER_NO_SUCH_TABLE: / ER_DUP_ENTRY: etc.)
      .replace(/^ER_[A-Z_]+:\s*/i, "")
      // Strip numeric error code patterns (e.g., "1146 (42S02): ...")
      .replace(/^\d+\s*\([A-Z0-9]+\):\s*/, "")
      // Normalize "doesn't exist" to "does not exist" for consistency
      .replace(/doesn't exist/g, "does not exist")
      // Map unknown column to "Column 'X' not found"
      .replace(/Unknown column ('.*?') in 'field list'/i, "Column $1 not found")
      // Map SQL syntax errors to "SQL syntax error: near '...'"
      .replace(/You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near ('.*?').*/i, "SQL syntax error: near $1")
      // Map vague prepared statement errors to helpful validation messages
      .replace(/^Error in prepared statement execution$/i, "Prepared statement failed. Check that the number of '?' placeholders matches the length of the 'params' array and that all values are of a supported type.")
      .trim()
  );
}

/**
 * Alias for formatMysqlError that accepts a pre-extracted message string.
 * Use this when you've already extracted the message from the Error object.
 */
export function stripErrorPrefix(msg: string): string {
  return formatMysqlError(msg);
}

/**
 * Format any caught error into an enriched ErrorResponse.
 *
 * Returns the full harmonized error response with code, category,
 * suggestion, and recoverable fields. Handles MySQLMcpError instances,
 * ZodErrors, raw MySQL errors, and unknown errors.
 *
 * Use as the single catch block for all tool handlers:
 *
 * ```typescript
 * handler: async (params) => {
 *   try {
 *     const parsed = Schema.parse(params);
 *     // ... domain logic ...
 *     return { success: true, ... };
 *   } catch (err) {
 *     return formatHandlerErrorResponse(err);
 *   }
 * }
 * ```
 */
import { findSuggestion } from "../../../../utils/error-suggestions.js";
import {
  escapeSinglePercent,
  sanitizeLogText,
  sanitizeLogValue,
  stripControlCharsDeep,
} from "../../../../utils/log-sanitizer.js";
import { isRecord } from "../../../../utils/type-guards.js";

const isZodError = (err: unknown): err is ZodError => {
  return err instanceof ZodError || (err !== null && typeof err === "object" && "name" in err && err.name === "ZodError");
};

const isMySQLMcpError = (err: unknown): err is MySQLMcpError => {
  return err instanceof MySQLMcpError || (err !== null && typeof err === "object" && "toResponse" in err && typeof err.toResponse === "function");
};

export function formatHandlerErrorResponse(
  err: unknown,
  context?: { module: string; tool: string }
): ErrorResponse {
  let response: ErrorResponse;

  // MySQLMcpError — already enriched
  if (isMySQLMcpError(err)) {
    response = err.toResponse();
    response.error = formatMysqlError(response.error);
  } else if (isZodError(err)) {
    // Zod validation error
    response = {
      success: false,
      error: formatZodError(err),
      code: "VALIDATION_ERROR",
      category: ErrorCategory.VALIDATION,
      suggestion: "Check parameter names, types, and required fields against the tool schema.",
      recoverable: false,
    };
  } else if (err instanceof Error && err.name === "ValidationError") {
    response = {
      success: false,
      error: formatMysqlError(err),
      code: "VALIDATION_ERROR",
      category: ErrorCategory.VALIDATION,
      suggestion: "Check parameter names, types, and required fields against the tool schema.",
      recoverable: false,
    };
  } else {
    // Raw MySQL / unknown error
    const formattedError = formatMysqlError(err);
    const match = findSuggestion(formattedError);
    
    response = {
      success: false,
      error: formattedError,
      code: match?.code ?? "UNKNOWN_ERROR",
      category: match?.category ?? ErrorCategory.INTERNAL,
      ...(match?.suggestion !== undefined ? { suggestion: match.suggestion } : {}),
      recoverable: false,
    };
  }

  if (context) {
    response.error = `[ERROR] [${context.module}] [${response.code}] ${response.error} (context: ${context.tool})`;
  }

  response.error = sanitizeLogText(response.error);
  if (response.suggestion !== undefined) {
    response.suggestion = sanitizeLogText(response.suggestion);
  }
  if (response.details !== undefined) {
    const sanitizedDetails = sanitizeLogValue(response.details);
    if (isRecord(sanitizedDetails)) {
      response.details = sanitizedDetails;
    }
  }

  // Escape % to prevent Go client fmt.Sprintf bugs (like %!'(MISSING)')
  response.error = escapeSinglePercent(response.error);

  // Calculate payload token cost (JSON byte length / 4)
  const tokenEstimate = Math.ceil(
    Buffer.byteLength(JSON.stringify(response), "utf8") / 4,
  );
  response.metrics = { tokenEstimate };

  return response;
}

/**
 * Helper to add tokenEstimate metrics to a successful tool response.
 */
export function withTokenEstimate(
  response: Record<string, unknown>,
): Record<string, unknown> {
  let normalized = response;
  if (response["success"] === false) {
    const clean: Record<string, unknown> = { ...response };
    if (typeof clean["error"] === "string") {
      clean["error"] = escapeSinglePercent(sanitizeLogText(clean["error"]));
    }
    if (typeof clean["suggestion"] === "string") clean["suggestion"] = sanitizeLogText(clean["suggestion"]);
    if (clean["details"] !== undefined) {
      const safeDetails = sanitizeLogValue(clean["details"]);
      if (isRecord(safeDetails)) clean["details"] = safeDetails;
    }
    normalized = clean;
  } else {
    const stripped = stripControlCharsDeep(response);
    if (isRecord(stripped)) {
      normalized = stripped;
    }
  }
  const tokenEstimate = Math.ceil(
    Buffer.byteLength(JSON.stringify(normalized), "utf8") / 4,
  );
  return {
    ...normalized,
    metrics: { tokenEstimate },
  };
}
