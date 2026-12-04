import {
  escapeIdentifier,
  escapeQualifiedTable,
  parseQualifiedTable,
  validateIdentifier,
  validateQualifiedIdentifier,
  validateWhereClause,
} from "../../../../../utils/validators.js";
import { withTokenEstimate } from "../../core/error-helpers.js";

type TableResolutionResult =
  | { ok: true; fullTableName: string }
  | { ok: false; errorResponse: unknown };

export function resolveWindowTable(
  table: string,
  database?: string,
): TableResolutionResult {
  const cleanTable = parseQualifiedTable(table);
  if (
    database !== undefined &&
    database !== "" &&
    cleanTable.schema !== undefined &&
    cleanTable.schema !== database
  ) {
    return {
      ok: false,
      errorResponse: withTokenEstimate({
        success: false,
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: false,
        error: `Schema mismatch: database '${database}' does not match table schema '${cleanTable.schema}'`,
      }),
    };
  }
  const tableNameToValidate = cleanTable.schema
    ? `${cleanTable.schema}.${cleanTable.table}`
    : cleanTable.table;
  try {
    validateQualifiedIdentifier(tableNameToValidate);
    if (database !== undefined && database !== "") {
      validateIdentifier(database, "database");
    }
  } catch (e: unknown) {
    return {
      ok: false,
      errorResponse: withTokenEstimate({
        success: false,
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: false,
        error: e instanceof Error ? e.message : "Invalid identifier",
      }),
    };
  }

  const fullTableName =
    database !== undefined && database !== ""
      ? `\`${escapeIdentifier(database)}\`.${escapeQualifiedTable(cleanTable.table)}`
      : escapeQualifiedTable(table);

  return { ok: true, fullTableName };
}

export function validateWindowColumn(
  column: string,
): ReturnType<typeof withTokenEstimate> | null {
  const cleanColumn = parseQualifiedTable(column);
  const columnToValidate = cleanColumn.schema
    ? `${cleanColumn.schema}.${cleanColumn.table}`
    : cleanColumn.table;
  try {
    validateQualifiedIdentifier(columnToValidate, "column");
    return null;
  } catch (e: unknown) {
    return withTokenEstimate({
      success: false,
      code: "VALIDATION_ERROR",
      category: "validation",
      recoverable: false,
      error: e instanceof Error ? e.message : "Invalid column name",
    });
  }
}

export function validateWindowClauses(
  where: string | undefined,
  orderBy: string,
  partitionBy: string | undefined,
): void {
  validateWhereClause(where);
  validateWhereClause(orderBy);
  validateWhereClause(partitionBy);
}

export function selectList(
  selectColumns: string[] | undefined,
  windowExpr: string,
  windowAlias: string,
): string {
  const cols =
    selectColumns && selectColumns.length > 0
      ? selectColumns
          .map((c) => {
            if (c === "*") return "*";
            validateIdentifier(c, "column");
            return `\`${escapeIdentifier(c)}\``;
          })
          .join(", ")
      : "*";
  validateIdentifier(windowAlias, "column");
  return `${cols}, ${windowExpr} AS \`${escapeIdentifier(windowAlias)}\``;
}

export function partitionClause(partitionBy?: string): string {
  if (!partitionBy) return "";
  return `PARTITION BY ${partitionBy}`;
}

export function whereClause(where?: string): string {
  if (!where) return "";
  return `WHERE ${where}`;
}
