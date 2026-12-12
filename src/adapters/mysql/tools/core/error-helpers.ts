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
import { estimateObjectBytes } from "../../../../utils/tokens.js";

/**
 * Extract human-readable messages from a ZodError instead of raw JSON array.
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
      .replace(
        /^(?:(?:Raw query failed|Query fallback failed|Query failed|Execute failed):\s*)*/i,
        "",
      )
      .replace(/^ER_[A-Z_]+:\s*/i, "")
      .replace(/^\d+\s*\([A-Z0-9]+\):\s*/, "")
      .replace(/doesn't exist/g, "does not exist")
      .replace(/Unknown column ('.*?') in 'field list'/i, "Column $1 not found")
      .replace(/You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near ('.*?').*/i, "SQL syntax error: near $1")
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

import { findSuggestion } from "../../../../utils/error-suggestions.js";
import {
  escapeSinglePercent,
  markPayloadSanitized,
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

/**
 * Format any caught error into an enriched ErrorResponse.
 *
 * Returns the full harmonized error response with code, category,
 * suggestion, and recoverable fields. Handles MySQLMcpError instances,
 * ZodErrors, raw MySQL errors, and unknown errors.
 */
export function formatHandlerErrorResponse(
  err: unknown,
  context?: { module: string; tool: string }
): ErrorResponse {
  let response: ErrorResponse;

  if (isMySQLMcpError(err)) {
    response = err.toResponse();
    response.error = formatMysqlError(response.error);
  } else if (isZodError(err)) {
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
    } else if (typeof sanitizedDetails === "string") {
      response.details = { value: sanitizedDetails };
    } else {
      delete response.details;
    }
  }

  // [BOUNDARY]: Escape % to prevent Go client fmt.Sprintf bugs (like %!'(MISSING)')
  response.error = escapeSinglePercent(response.error);

  const tokenEstimate = Math.ceil(estimateObjectBytes(response) / 4);
  response.metrics = { tokenEstimate };
  markPayloadSanitized(response);

  return response;
}

/**
 * Add `tokenEstimate` metrics to a tool response and sanitize error/control fields.
 */
export function withTokenEstimate<T extends Record<string, unknown>>(
  response: T,
): T & { metrics: { tokenEstimate: number } } {
  let normalized: Record<string, unknown> = response;
  if (response["success"] === false) {
    const clean: Record<string, unknown> = { ...response };
    if (typeof clean["error"] === "string") {
      clean["error"] = escapeSinglePercent(sanitizeLogText(clean["error"]));
    }
    if (typeof clean["suggestion"] === "string") clean["suggestion"] = sanitizeLogText(clean["suggestion"]);
    if (clean["details"] !== undefined) {
      clean["details"] = sanitizeLogValue(clean["details"]);
    }
    normalized = clean;
  } else {
    const stripped = stripControlCharsDeep(response);
    if (isRecord(stripped)) {
      normalized = stripped;
    }
  }
  const tokenEstimate = Math.ceil(estimateObjectBytes(normalized) / 4);
  const out: T & { metrics: { tokenEstimate: number } } = {
    ...response,
    metrics: { tokenEstimate },
  };
  if (normalized !== response) {
    Object.assign(out, normalized);
  }
  markPayloadSanitized(out);
  return out;
}
