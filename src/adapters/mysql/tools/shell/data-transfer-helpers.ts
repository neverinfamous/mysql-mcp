/**
 * MySQL Shell - Shared Data Transfer Helpers
 */

import * as path from "node:path";
import * as fsPromises from "node:fs/promises";
import { ZodError } from "zod";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  ValidationError,
  MySQLMcpError,
  ErrorCategory,
} from "../../../../types/index.js";
import { assertSafeIoPathAsync } from "../../../../utils/security-utils.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import { cleanShellStderr, escapeForJS, mapHostPathToContainer } from "./common.js";

/** Resolve input file for import_table / import_json, verify existence, and map for Docker. */
export async function resolveTransferInputFile(
  adapter: MySQLAdapter,
  inputPath: string | undefined,
  inputUrl: string | undefined,
  validateExtension: boolean,
  extraDetails?: Record<string, unknown>,
): Promise<{ finalInputPath: string; escapedPath: string }> {
  const finalInputPath = inputPath ?? inputUrl;
  if (!finalInputPath) {
    throw new ValidationError("inputPath or inputUrl is required");
  }
  await assertSafeIoPathAsync(finalInputPath, adapter.getAllowedIoRoots(), validateExtension);

  const hostResolvedPath = path.resolve(finalInputPath);
  try {
    await fsPromises.access(hostResolvedPath);
  } catch {
    throw new MySQLMcpError("Input file does not exist.", "VALIDATION_ERROR", ErrorCategory.VALIDATION, {
      suggestion: "Ensure the input file exists and the path is correct.",
      details: { ...extraDetails, inputPath: finalInputPath },
    });
  }

  const resolvedPath = mapHostPathToContainer(finalInputPath).replace(/\\/g, "/");
  return { finalInputPath, escapedPath: escapeForJS(resolvedPath) };
}

function mapMySqlObjectNotFound(msg: string): MySQLMcpError | null {
  if (msg.includes("1146") || msg.includes("doesn't exist") || msg.includes("was not found in the database")) {
    const match1 = /Table '([^']+)' doesn't exist/i.exec(msg);
    const match2 = /table `([^`]+)`\.`([^`]+)` was not found/i.exec(msg);
    const out = match1
      ? `Table '${match1[1]}' does not exist`
      : match2
        ? `Table '${match2[1]}.${match2[2]}' does not exist`
        : "Table does not exist";
    return new MySQLMcpError(out, "QUERY_ERROR", ErrorCategory.QUERY, {
      suggestion: "Verify the table name and schema.",
    });
  }
  if (msg.includes("1049") || msg.includes("Unknown database")) {
    const match = /Unknown database '([^']+)'/i.exec(msg);
    return new MySQLMcpError(
      match ? `Database '${match[1]}' does not exist` : "Database does not exist",
      "QUERY_ERROR",
      ErrorCategory.QUERY,
      { suggestion: "Verify the schema (database) name." },
    );
  }
  return null;
}

/** Map MySQL Shell data transfer errors cleanly. */
export function formatDataTransferError(
  error: unknown,
  mode: "export" | "import_table" | "import_json",
): ReturnType<typeof formatHandlerErrorResponse> {
  if (error instanceof ZodError) {
    return formatHandlerErrorResponse(error);
  }
  const msg = error instanceof Error ? error.message : String(error);

  if (mode === "export" && (msg.includes("privilege") || msg.includes("Access denied"))) {
    return formatHandlerErrorResponse(
      new MySQLMcpError(`Export failed due to insufficient privileges: ${msg}.`, "AUTHORIZATION_ERROR", ErrorCategory.AUTHORIZATION, {
        suggestion: "Ensure the user has SELECT privilege on the target table.",
      }),
    );
  }

  if (mode !== "export" && (msg.includes("--super-read-only") || msg.includes("--read-only"))) {
    return formatHandlerErrorResponse(
      new MySQLMcpError(
        "The MySQL server is running in read-only mode (likely a replica). Switch to a primary node for write operations.",
        "AUTHORIZATION_ERROR",
        ErrorCategory.AUTHORIZATION,
        { suggestion: "Execute writes against the primary node, or use the router's R/W port instead of the R/O port." },
      ),
    );
  }

  if (mode === "import_table" && (msg.includes("Loading local data is disabled") || msg.includes("Unsupported 'LOAD DATA LOCAL INFILE'") || msg.includes("local_infile"))) {
    return formatHandlerErrorResponse(
      new MySQLMcpError(
        "Import failed: local_infile is disabled on the server or client, or you are connected via ProxySQL.",
        "CONFIGURATION_ERROR",
        ErrorCategory.CONFIGURATION,
        { suggestion: "Set updateServerSettings: true (requires SUPER), manually run: SET GLOBAL local_infile = ON, or ensure you are connecting directly to MySQL (ProxySQL does not support LOAD DATA LOCAL INFILE)." },
      ),
    );
  }

  if (mode === "import_json" && (msg.includes("contains invalid bytes") || msg.includes("Document is missing a required field") || msg.includes("Premature end of input stream"))) {
    return formatHandlerErrorResponse(
      new MySQLMcpError(
        "JSON import failed: The input file is not valid NDJSON (e.g., it is a JSON array, plain text, or malformed JSON). util.importJson() requires NDJSON (one valid JSON object per line).",
        "VALIDATION_ERROR",
        ErrorCategory.VALIDATION,
        { suggestion: "Convert the file to NDJSON (JSON Lines) format where each valid JSON object is on a new line, and ensure there are no arrays or unclosed objects." },
      ),
    );
  }

  const notFoundErr = mapMySqlObjectNotFound(msg);
  if (notFoundErr) return formatHandlerErrorResponse(notFoundErr);

  if (mode !== "import_json") {
    if (msg.includes("1054") || msg.includes("Unknown column")) {
      const match = /Unknown column '([^']+)'/i.exec(msg);
      return formatHandlerErrorResponse(
        new MySQLMcpError(match ? `Column '${match[1]}' not found` : "Column not found", "QUERY_ERROR", ErrorCategory.QUERY, {
          suggestion: "Verify the column name in your query.",
        }),
      );
    }
    if (msg.includes("1064") || msg.includes("syntax error")) {
      const match = /MySQL Error \d+ \(\d+\): (.*)/i.exec(msg) ?? /syntax error[^:]*:?(.*)/i.exec(msg);
      const syntaxMsg = match?.[1] ? match[1].trim() : cleanShellStderr(msg).substring(0, 200);
      return formatHandlerErrorResponse(
        new MySQLMcpError(`SQL syntax error: ${syntaxMsg}`, "QUERY_ERROR", ErrorCategory.QUERY, {
          suggestion: "Check your SQL syntax.",
        }),
      );
    }
  }

  return formatHandlerErrorResponse(error);
}
