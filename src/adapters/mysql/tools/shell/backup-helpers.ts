/**
 * MySQL Shell - Shared Backup Dump Helpers
 */

import { ZodError } from "zod";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  ValidationError,
  MySQLMcpError,
  ErrorCategory,
} from "../../../../types/index.js";
import { assertSafeIoPathAsync } from "../../../../utils/security-utils.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import { escapeForJS, mapHostPathToContainer } from "./common.js";

/** Validate output directory path against ALLOWED_IO_ROOTS and map to container path. */
export async function resolveDumpOutputPath(
  adapter: MySQLAdapter,
  outputDir: string | undefined,
  outputUrl: string | undefined,
): Promise<{ finalOutputDir: string; escapedPath: string }> {
  const finalOutputDir = outputDir ?? outputUrl;
  if (!finalOutputDir) {
    throw new ValidationError("outputDir or outputUrl is required");
  }
  await assertSafeIoPathAsync(finalOutputDir, adapter.getAllowedIoRoots(), false);
  const resolvedPath = mapHostPathToContainer(finalOutputDir).replace(/\\/g, "/");
  return { finalOutputDir, escapedPath: escapeForJS(resolvedPath) };
}

/** Shared dump directory filesystem/proxy error mapper. */
function mapCommonDumpError(
  errorMessage: string,
  utilFnName: string,
): MySQLMcpError | null {
  if (errorMessage.includes("already exists")) {
    return new MySQLMcpError(errorMessage, "VALIDATION_ERROR", ErrorCategory.VALIDATION, {
      suggestion: "The specified output directory already exists and is not empty. Please provide a new directory or remove the existing one.",
    });
  }
  if (errorMessage.includes("Could not create directory") && errorMessage.includes("File exists")) {
    return new MySQLMcpError(errorMessage, "VALIDATION_ERROR", ErrorCategory.VALIDATION, {
      suggestion: "The specified output path is an existing file, but a directory is required.",
    });
  }
  if (errorMessage.includes("No such file or directory") || errorMessage.includes("Could not create directory")) {
    return new MySQLMcpError(errorMessage, "VALIDATION_ERROR", ErrorCategory.VALIDATION, {
      suggestion: "The parent directory for the output path does not exist. Ensure the directory path is correct and exists.",
    });
  }
  if (errorMessage.includes("unexpected input near ;") || errorMessage.includes("ProxySQL")) {
    return new MySQLMcpError("Dump failed: Administrative command rejected.", "PROXY_COMPATIBILITY_ERROR", ErrorCategory.QUERY, {
      suggestion: `This error often occurs when connecting through ProxySQL, which does not support the administrative commands required by ${utilFnName}. Connect directly to the MySQL cluster node instead.`,
    });
  }
  return null;
}

/** Map MySQL Shell dump errors across dumpInstance, dumpSchemas, and dumpTables. */
export function formatShellDumpError(
  error: unknown,
  variant: "instance" | "schemas" | "tables",
): ReturnType<typeof formatHandlerErrorResponse> {
  if (error instanceof ZodError) {
    return formatHandlerErrorResponse(error);
  }
  const msg = error instanceof Error ? error.message : String(error);

  if (variant === "instance" && (msg.includes("privilege") || msg.includes("Access denied"))) {
    return formatHandlerErrorResponse(
      new MySQLMcpError(`Dump failed due to missing privileges: ${msg}.`, "AUTHORIZATION_ERROR", ErrorCategory.AUTHORIZATION, {
        suggestion: "Instance dumps require broad privileges (SELECT, RELOAD, REPLICATION CLIENT, etc.). Use mysqlsh_dump_schemas or mysqlsh_dump_tables for more targeted dumps with fewer privilege requirements.",
      }),
    );
  }
  if (variant === "schemas" && (msg.includes("EVENT") || msg.includes("TRIGGER") || msg.includes("privilege"))) {
    return formatHandlerErrorResponse(
      new MySQLMcpError(`Dump failed due to missing privileges: ${msg}.`, "AUTHORIZATION_ERROR", ErrorCategory.AUTHORIZATION, {
        suggestion: "Set ddlOnly: true to skip events, triggers, and routines.",
      }),
    );
  }
  if (variant === "tables" && (msg.includes("privilege") || msg.includes("Access denied"))) {
    const privilegeMatch = /(?:missing|requires?|need)[^.]*?(EVENT|TRIGGER|ROUTINE|SELECT|INSERT|UPDATE|DELETE)/i.exec(msg);
    const priv = privilegeMatch?.[1];
    const suggestion =
      priv === "EVENT" || priv === "TRIGGER"
        ? `Set all: false to skip ${priv.toLowerCase()}s.`
        : "Set all: false to skip metadata that requires extra privileges.";
    return formatHandlerErrorResponse(
      new MySQLMcpError(`Dump failed due to missing privileges: ${msg}.`, "AUTHORIZATION_ERROR", ErrorCategory.AUTHORIZATION, { suggestion }),
    );
  }

  const utilFn = variant === "instance" ? "util.dumpInstance()" : variant === "schemas" ? "util.dumpSchemas()" : "util.dumpTables()";
  const common = mapCommonDumpError(msg, utilFn);
  if (common) return formatHandlerErrorResponse(common);

  if (msg.includes("Following schemas were not found")) {
    return formatHandlerErrorResponse(new MySQLMcpError(msg, "SCHEMA_NOT_FOUND", ErrorCategory.RESOURCE));
  }
  if (variant === "schemas" && (msg.includes("must be in the following form: schema.table") || msg.includes("table name cannot be empty"))) {
    return formatHandlerErrorResponse(
      new MySQLMcpError(msg, "VALIDATION_ERROR", ErrorCategory.VALIDATION, {
        suggestion: "Tables in includeTables and excludeTables must be specified in 'schema.table' format, and cannot be empty.",
      }),
    );
  }
  if (variant === "tables" && msg.includes("Following tables were not found")) {
    return formatHandlerErrorResponse(new MySQLMcpError(msg, "TABLE_NOT_FOUND", ErrorCategory.RESOURCE));
  }
  if (variant === "tables" && msg.includes("The requested schema") && msg.includes("was not found")) {
    return formatHandlerErrorResponse(new MySQLMcpError(msg, "SCHEMA_NOT_FOUND", ErrorCategory.RESOURCE));
  }
  if (msg.includes("Fatal error during dump")) {
    const detailed =
      variant === "tables" && msg.includes("Writing schema metadata")
        ? `Dump failed while writing schema metadata: ${msg}.`
        : `Dump failed: ${msg}.`;
    return formatHandlerErrorResponse(
      new MySQLMcpError(detailed, "QUERY_ERROR", ErrorCategory.QUERY, variant === "instance"
        ? { suggestion: "This may be caused by missing privileges. Use mysqlsh_dump_schemas with ddlOnly: true or mysqlsh_dump_tables with all: false for fewer privilege requirements." }
        : {}),
    );
  }
  return formatHandlerErrorResponse(error);
}
