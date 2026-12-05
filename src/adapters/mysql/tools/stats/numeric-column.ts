import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import { ValidationError } from "../../../../types/index.js";
import {
  escapeQualifiedTable,
  parseQualifiedTable,
} from "../../../../utils/validators.js";
import { withTokenEstimate } from "../core/error-helpers.js";
import { NUMERIC_TYPES } from "./advanced-schemas.js";

export { NUMERIC_TYPES };

export const EXTENDED_NUMERIC_TYPES = new Set([
  ...NUMERIC_TYPES,
  "integer",
  "real",
  "bit",
  "year",
]);

/**
 * Verify that a single column exists on `table` and has a numeric MySQL type.
 */
export async function assertNumericColumn(
  adapter: MySQLAdapter,
  table: string,
  column: string,
): Promise<void> {
  const { schema, table: parsedTableName } = parseQualifiedTable(table);
  const colCheck = await adapter.executeReadQuery(
    `SELECT DATA_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ${schema ? "?" : "DATABASE()"} AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    schema ? [schema, parsedTableName, column] : [parsedTableName, column],
  );
  const dataTypeVal = colCheck.rows?.[0]?.["DATA_TYPE"];
  const dataType =
    typeof dataTypeVal === "string" ? dataTypeVal.toLowerCase() : "";
  if (!colCheck.rows || colCheck.rows.length === 0) {
    throw new ValidationError(
      `Column '${column}' not found on table ${escapeQualifiedTable(table)}`,
    );
  }
  if (!NUMERIC_TYPES.has(dataType)) {
    throw new ValidationError(
      `Column type mismatch: '${column}' is not a numeric column (type: ${dataType})`,
    );
  }
}

/**
 * Verify that multiple columns exist on `table` and have numeric MySQL types.
 */
export async function assertNumericColumns(
  adapter: MySQLAdapter,
  table: string,
  columns: readonly string[],
  errorMode: "correlation" | "regression",
): Promise<void> {
  const { schema, table: parsedTableName } = parseQualifiedTable(table);
  const placeholders = columns.map(() => "?").join(", ");
  const colCheck = await adapter.executeReadQuery(
    `SELECT COLUMN_NAME, DATA_TYPE FROM information_schema.COLUMNS 
     WHERE TABLE_SCHEMA = ${schema ? "?" : "DATABASE()"} AND TABLE_NAME = ? 
     AND COLUMN_NAME IN (${placeholders})`,
    schema
      ? [schema, parsedTableName, ...columns]
      : [parsedTableName, ...columns],
  );

  const validCols = new Set<string>();
  const foundTypes = new Map<string, string>();
  for (const row of colCheck.rows ?? []) {
    const type =
      typeof row["DATA_TYPE"] === "string" ? row["DATA_TYPE"] : undefined;
    const colName =
      typeof row["COLUMN_NAME"] === "string"
        ? row["COLUMN_NAME"].toLowerCase()
        : undefined;
    if (colName !== undefined && type !== undefined) {
      foundTypes.set(colName, type);
      if (NUMERIC_TYPES.has(type.toLowerCase())) {
        validCols.add(colName);
      }
    }
  }

  const missingCols = columns.filter((c) => !validCols.has(c.toLowerCase()));
  if (missingCols.length === 0) return;

  const notFound = missingCols.filter((c) => !foundTypes.has(c.toLowerCase()));
  if (notFound.length > 0) {
    if (errorMode === "correlation") {
      throw new ValidationError(`Column(s) not found: ${notFound.join(", ")}`);
    }
    throw new ValidationError(
      `Column '${notFound[0]}' not found on table ${escapeQualifiedTable(table)}`,
    );
  }
  if (errorMode === "correlation") {
    throw new ValidationError(
      `Both columns must be numeric types. Non-numeric: ${missingCols.join(", ")}`,
    );
  }
  const firstNonNumeric = missingCols[0] ?? "";
  const actualType = foundTypes.get(firstNonNumeric.toLowerCase()) ?? "";
  throw new ValidationError(
    `Column type mismatch: '${firstNonNumeric}' is not numeric (type: ${actualType})`,
  );
}

/**
 * Check table/column existence and numeric type, returning a structured tool error response on failure.
 */
export async function verifyNumericColumnOrResponse(
  adapter: MySQLAdapter,
  tblPart: string,
  dbPart: string | null,
  column: string,
): Promise<ReturnType<typeof withTokenEstimate> | null> {
  const tableCheckSql = `
    SELECT 1 FROM information_schema.TABLES
    WHERE TABLE_NAME = ? ${dbPart ? "AND TABLE_SCHEMA = ?" : "AND TABLE_SCHEMA = DATABASE()"}
  `;
  const typeCheckSql = `
    SELECT DATA_TYPE FROM information_schema.COLUMNS
    WHERE TABLE_NAME = ? AND COLUMN_NAME = ? ${dbPart ? "AND TABLE_SCHEMA = ?" : "AND TABLE_SCHEMA = DATABASE()"}
  `;
  const [tableRes, typeRes] = await Promise.all([
    adapter.executeReadQuery(
      tableCheckSql,
      dbPart ? [tblPart, dbPart] : [tblPart],
    ),
    adapter.executeReadQuery(
      typeCheckSql,
      dbPart ? [tblPart, column, dbPart] : [tblPart, column],
    ),
  ]);
  if (!tableRes.rows || tableRes.rows.length === 0) {
    return withTokenEstimate({
      success: false,
      code: "TABLE_NOT_FOUND",
      category: "resource",
      recoverable: false,
      error: `Table '${tblPart}' not found`,
    });
  }

  const firstRow = typeRes.rows?.[0];
  if (!firstRow) {
    return withTokenEstimate({
      success: false,
      code: "COLUMN_NOT_FOUND",
      category: "resource",
      recoverable: false,
      error: `Column '${column}' not found in table '${tblPart}'`,
    });
  }

  const dataType = String(firstRow["DATA_TYPE"]).toLowerCase();
  if (!EXTENDED_NUMERIC_TYPES.has(dataType)) {
    return withTokenEstimate({
      success: false,
      code: "VALIDATION_ERROR",
      category: "validation",
      recoverable: false,
      error: `Column '${column}' is not numeric (type: ${dataType}). Statistical functions require numeric columns.`,
    });
  }
  return null;
}

export type ResolvedStatsTable =
  | { ok: true; dbPart: string | undefined; tblPart: string; fullTableName: string }
  | { ok: false; errorResponse: unknown };

/**
 * Validate `database`, `table`, and optional column names, check schema consistency,
 * and return escaped qualified table components or a structured error response.
 */
export function resolveStatsTableAndColumns(
  table: string,
  database: string | undefined,
  columns: readonly { value: string | undefined; label?: string }[] = [],
): ResolvedStatsTable {
  if (database !== undefined && database !== "" && !/^[a-zA-Z0-9_]{1,64}$/.test(database)) {
    return {
      ok: false,
      errorResponse: withTokenEstimate({
        success: false,
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: false,
        error: "Invalid database name",
      }),
    };
  }
  if (!/^[a-zA-Z0-9_]{1,64}(\.[a-zA-Z0-9_]{1,64})?$/.test(table)) {
    return {
      ok: false,
      errorResponse: withTokenEstimate({
        success: false,
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: false,
        error: "Invalid table name",
      }),
    };
  }
  for (const col of columns) {
    if (col.value !== undefined && !/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(col.value)) {
      return {
        ok: false,
        errorResponse: withTokenEstimate({
          success: false,
          code: "VALIDATION_ERROR",
          category: "validation",
          recoverable: false,
          error: `Invalid ${col.label ?? "column"} name`,
        }),
      };
    }
  }
  const parsedTable = parseQualifiedTable(table);
  if (
    database !== undefined &&
    database !== "" &&
    parsedTable.schema !== undefined &&
    parsedTable.schema !== database
  ) {
    return {
      ok: false,
      errorResponse: withTokenEstimate({
        success: false,
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: false,
        error: `Schema mismatch: database '${database}' does not match table schema '${parsedTable.schema}'`,
      }),
    };
  }
  const dbPart = database !== undefined && database !== "" ? database : parsedTable.schema;
  const tblPart = parsedTable.table;
  const fullTableName =
    dbPart !== undefined && dbPart !== "" ? `\`${dbPart}\`.\`${tblPart}\`` : `\`${tblPart}\``;
  return { ok: true, dbPart, tblPart, fullTableName };
}
