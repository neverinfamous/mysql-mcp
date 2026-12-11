import {
  ValidationError,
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

const MAX_WINDOW_CLAUSE_COLUMNS = 16;

function splitClauseColumns(raw: string, clauseName: string): string[] {
  const segments = raw.split(",").map((s) => s.trim());
  if (segments.length === 0 || segments.some((s) => s.length === 0)) {
    throw new ValidationError(
      `Invalid ${clauseName} clause: empty column segment`,
      clauseName,
    );
  }
  if (segments.length > MAX_WINDOW_CLAUSE_COLUMNS) {
    throw new ValidationError(
      `Invalid ${clauseName} clause: exceeds maximum of ${String(MAX_WINDOW_CLAUSE_COLUMNS)} columns`,
      clauseName,
    );
  }
  return segments;
}

export function validatePartitionByClause(partitionBy: string | undefined): void {
  if (partitionBy === undefined || partitionBy.trim() === "") return;
  for (const seg of splitClauseColumns(partitionBy, "partitionBy")) {
    validateQualifiedIdentifier(seg, "column");
  }
}

export function validateOrderByClause(orderBy: string): void {
  for (const seg of splitClauseColumns(orderBy, "orderBy")) {
    const tokens = seg.split(/\s+/);
    const col = tokens[0];
    const dir = tokens[1];
    if (!col || tokens.length > 2) {
      throw new ValidationError(
        "Invalid orderBy clause: expected column [ASC|DESC]",
        "orderBy",
      );
    }
    validateQualifiedIdentifier(col, "column");
    if (dir !== undefined) {
      const upper = dir.toUpperCase();
      if (upper !== "ASC" && upper !== "DESC") {
        throw new ValidationError(
          "Invalid orderBy direction: expected ASC or DESC",
          "orderBy",
        );
      }
    }
  }
}

// [INVARIANT]: Never reuse validateWhereClause() on ORDER BY/PARTITION BY; enforce strict identifier + ASC/DESC parsing.
export function validateWindowClauses(
  where: string | undefined,
  orderBy: string,
  partitionBy: string | undefined,
): void {
  validateWhereClause(where);
  validateOrderByClause(orderBy);
  validatePartitionByClause(partitionBy);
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
  const trimmed = partitionBy?.trim();
  if (!trimmed) return "";
  return `PARTITION BY ${trimmed}`;
}

export function whereClause(where?: string): string {
  const trimmed = where?.trim();
  if (!trimmed) return "";
  return `WHERE (${trimmed})`;
}
