/**
 * MySQL Optimistic Concurrency Control (Versioning) Helpers
 */

import { createHash } from "node:crypto";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import { MySQLMcpError } from "../../../../types/modules/errors.js";
import { ErrorCategory } from "../../../../types/modules/error-types.js";
import {
  escapeIdentifier,
  escapeQualifiedTable,
  parseQualifiedTable,
  validateIdentifier,
  validateQualifiedIdentifier,
} from "../../../../utils/validators.js";

function appendVersioningCondition(
  cond: { column: string; operator?: string | undefined; value: unknown },
  clauses: string[],
  params: unknown[],
): void {
  validateIdentifier(cond.column, "column");
  const col = `\`${escapeIdentifier(cond.column)}\``;
  const op = cond.operator ?? "=";
  const upperOp = op.toUpperCase();

  if (upperOp === "IS NULL" || upperOp === "IS NOT NULL") {
    clauses.push(`${col} ${upperOp}`);
    return;
  }
  if (upperOp === "IN" || upperOp === "NOT IN") {
    const vals = Array.isArray(cond.value) ? Array.from<unknown>(cond.value) : [cond.value];
    if (vals.length === 0) {
      clauses.push("1=0");
      return;
    }
    const placeholders = vals.map(() => "?").join(", ");
    clauses.push(`${col} ${upperOp} (${placeholders})`);
    params.push(...vals);
    return;
  }
  if (upperOp === "BETWEEN") {
    clauses.push(`${col} BETWEEN ? AND ?`);
    if (Array.isArray(cond.value) && cond.value.length === 2) {
      params.push(cond.value[0], cond.value[1]);
    } else {
      params.push(cond.value, cond.value);
    }
    return;
  }
  clauses.push(`${col} ${op} ?`);
  params.push(cond.value);
}

/** Build a parameterized WHERE clause from structured condition objects. */
export function buildVersioningWhereClause(
  conditions: { column: string; operator?: string | undefined; value: unknown }[],
): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  const clauses: string[] = [];
  for (const cond of conditions) {
    appendVersioningCondition(cond, clauses, params);
  }
  return { sql: clauses.join(" AND "), params };
}

/** Validate and escape table/schema identifiers safely. */
export function escapeVersioningId(id: string): string {
  validateQualifiedIdentifier(id, "table");
  return escapeQualifiedTable(id);
}

export interface VersioningTargets {
  safeTable: string;
  schemaName: string | null;
  safeOldTrigger: string;
  safeTrigger: string;
}

const SYSTEM_SCHEMAS = new Set([
  "mysql",
  "information_schema",
  "performance_schema",
  "sys",
]);

/** Resolve trigger and table identifiers while rejecting system schemas. */
export function resolveVersioningTargets(
  table: string,
  action: "enable" | "disable",
): VersioningTargets {
  validateQualifiedIdentifier(table, "table");
  const safeTable = escapeQualifiedTable(table);
  const { schema: parsedSchema, table: baseName } = parseQualifiedTable(table);
  const schemaName = parsedSchema !== undefined && parsedSchema !== "" ? parsedSchema : null;

  if (schemaName && SYSTEM_SCHEMAS.has(schemaName.toLowerCase())) {
    throw new MySQLMcpError(
      `Cannot ${action} versioning on system schema '${schemaName}'`,
      "INVALID_STATE",
      ErrorCategory.VALIDATION,
    );
  }

  const hash = createHash("md5").update(table).digest("hex").substring(0, 8);
  const safeBaseOld = baseName.replace(/[^a-zA-Z0-9_]/g, "").substring(0, 51);
  const safeBaseNew = baseName.replace(/[^a-zA-Z0-9_]/g, "").substring(0, 46);
  const oldTriggerName = `_mcp_version_${safeBaseOld}`;
  const triggerName = `_mcp_ver_${safeBaseNew}_${hash}`;

  const schemaPrefix = schemaName !== null ? `\`${escapeIdentifier(schemaName)}\`.` : "";
  return {
    safeTable,
    schemaName,
    safeOldTrigger: `${schemaPrefix}\`${oldTriggerName}\``,
    safeTrigger: `${schemaPrefix}\`${triggerName}\``,
  };
}

/** Validate that a target exists and is a base table (not a view). */
export async function validateVersionableTable(
  adapter: MySQLAdapter,
  table: string,
  actionDescription: string,
): Promise<{ hasVersionColumn: boolean }> {
  const describeInfo = await adapter.describeTable(table);
  if (describeInfo.type === "view") {
    throw new MySQLMcpError(
      `Cannot ${actionDescription} on view '${table}'`,
      "INVALID_STATE",
      ErrorCategory.VALIDATION,
    );
  }
  if (!describeInfo.columns || describeInfo.columns.length === 0) {
    throw new MySQLMcpError(
      `Table '${table}' does not exist`,
      "TABLE_NOT_FOUND",
      ErrorCategory.RESOURCE,
    );
  }
  return {
    hasVersionColumn: describeInfo.columns.some((c) => c.name === "_version"),
  };
}
