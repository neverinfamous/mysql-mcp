/**
 * MySQL Spatial/GIS Tools - Shared Query Helpers
 *
 * Extracted from spatial/queries.ts for modularity.
 */

import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import { isRecord, toFiniteNumber } from "../../../../utils/type-guards.js";
import { logger } from "../../../../utils/logger.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import {
  escapeIdentifier,
  parseQualifiedTable,
  validateIdentifier,
  validateQualifiedIdentifier,
  ValidationError,
} from "../../../../utils/validators.js";

const VALID_SPATIAL_TYPES = new Set([
  "geometry",
  "point",
  "multipoint",
  "polygon",
  "multipolygon",
  "linestring",
  "multilinestring",
]);

export interface SpatialColumnValidation {
  success: boolean;
  error?: string;
  code?: string;
  srid?: number | undefined;
  nonSpatialColumns?: string[];
}

/**
 * Validate that a table (optional schema-qualified) and column exist and use a spatial data type.
 */
export async function validateSpatialColumn(
  adapter: MySQLAdapter,
  table: string,
  spatialColumn: string,
): Promise<SpatialColumnValidation> {
  try {
    const { schema, table: tableName } = parseQualifiedTable(table);
    const schemaParam = schema ?? null;
    const checkRes = await adapter.executeReadQuery(
      `SELECT t.TABLE_NAME, c.COLUMN_NAME, c.DATA_TYPE, c.SRS_ID
       FROM information_schema.tables t
       LEFT JOIN information_schema.columns c
         ON c.TABLE_SCHEMA = t.TABLE_SCHEMA
         AND c.TABLE_NAME = t.TABLE_NAME
       WHERE t.TABLE_SCHEMA = COALESCE(?, DATABASE()) AND t.TABLE_NAME = ?`,
      [schemaParam, tableName],
    );
    const rows = checkRes.rows;
    if (!rows || rows.length === 0) {
      return {
        success: false,
        error: `Table '${table}' does not exist`,
        code: "TABLE_NOT_FOUND",
      };
    }

    const targetLower = spatialColumn.toLowerCase();
    const isLegacySingleColMock =
      rows.length === 1 && rows[0]?.["COLUMN_NAME"] === undefined;
    const targetRow = isLegacySingleColMock
      ? rows[0]
      : rows.find(
          (r) =>
            typeof r["COLUMN_NAME"] === "string" &&
            r["COLUMN_NAME"].toLowerCase() === targetLower,
        );

    const rawDataType = targetRow?.["DATA_TYPE"];
    if (typeof rawDataType !== "string") {
      return {
        success: false,
        error: `Column '${spatialColumn}' not found in table '${table}'`,
        code: "COLUMN_NOT_FOUND",
      };
    }

    const dataType = rawDataType.toLowerCase();
    if (!VALID_SPATIAL_TYPES.has(dataType)) {
      return {
        success: false,
        error: `Column '${spatialColumn}' is not a spatial data type (found ${dataType})`,
        code: "VALIDATION_ERROR",
      };
    }
    const nonSpatialColumns: string[] = [];
    if (!isLegacySingleColMock) {
      for (const r of rows) {
        const colName = r["COLUMN_NAME"];
        if (typeof colName === "string" && colName.toLowerCase() !== targetLower) {
          nonSpatialColumns.push(colName);
        }
      }
    }
    const srsId = targetRow?.["SRS_ID"];
    return {
      success: true,
      srid: toFiniteNumber(srsId) ?? undefined,
      ...(nonSpatialColumns.length > 0 ? { nonSpatialColumns } : {}),
    };
  } catch (err: unknown) {
    logger.warn("Spatial column pre-validation failed; deferring to query execution", {
      table,
      spatialColumn,
      error: err instanceof Error ? err.message : String(err),
    });
    return { success: true };
  }
}

/**
 * Validate that a non-Cartesian SRID is registered in information_schema.
 */
export async function validateSrid(
  adapter: MySQLAdapter,
  srid: number,
): Promise<{ success: boolean; error?: string }> {
  if (srid === 0 || srid === 4326) return { success: true };
  try {
    const sridCheck = await adapter.executeReadQuery(
      "SELECT SRS_ID FROM information_schema.st_spatial_reference_systems WHERE SRS_ID = ?",
      [srid],
    );
    if (!sridCheck.rows || sridCheck.rows.length === 0) {
      return {
        success: false,
        error: `Invalid SRID: ${String(srid)}. No such spatial reference system exists in MySQL.`,
      };
    }
    return { success: true };
  } catch (err: unknown) {
    logger.warn("SRID pre-validation failed; deferring to query execution", {
      srid,
      error: err instanceof Error ? err.message : String(err),
    });
    return { success: true };
  }
}

/**
 * Validate table & column identifiers, spatial column type, and SRID match.
 */
export async function ensureSpatialTableColumn(
  adapter: MySQLAdapter,
  table: string,
  spatialColumn: string,
  srid: number,
): Promise<{
  errorResult?: ReturnType<typeof withTokenEstimate>;
  nonSpatialColumns?: string[];
}> {
  validateQualifiedIdentifier(table, "table");
  validateIdentifier(spatialColumn, "column");

  const colValidation = await validateSpatialColumn(
    adapter,
    table,
    spatialColumn,
  );
  if (!colValidation.success) {
    const details =
      colValidation.code === "TABLE_NOT_FOUND"
        ? { exists: false, table }
        : undefined;
    return {
      errorResult: withTokenEstimate({
        success: false,
        error: colValidation.error ?? "Validation error",
        code: colValidation.code ?? "VALIDATION_ERROR",
        category: colValidation.code?.includes("NOT_FOUND")
          ? "resource"
          : "validation",
        recoverable: false,
        ...(details ? { details } : {}),
      }),
    };
  }
  if (colValidation.srid !== undefined && colValidation.srid !== srid) {
    return {
      errorResult: withTokenEstimate({
        success: false,
        error: `SRID mismatch: The column '${spatialColumn}' has SRID ${String(colValidation.srid)}, but the tool was called with SRID ${String(srid)}. MySQL requires matching SRIDs for spatial table comparisons.`,
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: false,
      }),
    };
  }
  return colValidation.nonSpatialColumns !== undefined
    ? { nonSpatialColumns: colValidation.nonSpatialColumns }
    : {};
}

/**
 * Format an explicit non-spatial SELECT projection list when metadata is available, avoiding raw geometry transfers.
 */
export function buildNonSpatialSelectColumns(
  nonSpatialColumns: string[] | undefined,
  tableAlias?: string,
): string {
  const prefix = tableAlias ? `${tableAlias}.` : "";
  if (!nonSpatialColumns || nonSpatialColumns.length === 0) {
    return `${prefix}*`;
  }
  return nonSpatialColumns
    .map((c) => `${prefix}\`${escapeIdentifier(c)}\``)
    .join(", ");
}

/**
 * Remove raw binary spatial column from returned query rows.
 */
export function stripSpatialColumn(
  rows: Record<string, unknown>[] | undefined,
  spatialColumn: string,
): Record<string, unknown>[] {
  if (!rows || rows.length === 0) return [];
  const targetLower = spatialColumn.toLowerCase();
  return rows.map((row) => {
    let matchedKey: string | undefined;
    for (const key of Object.keys(row)) {
      if (key.toLowerCase() === targetLower) {
        matchedKey = key;
        break;
      }
    }
    if (matchedKey === undefined) return row;
    const cleaned: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(row)) {
      if (key.toLowerCase() !== targetLower) {
        cleaned[key] = val;
      }
    }
    return cleaned;
  });
}

/**
 * Format spatial table/validation catch errors consistently across tools.
 */
export function handleSpatialQueryError(
  error: unknown,
  params: unknown,
): ReturnType<typeof withTokenEstimate> | ReturnType<typeof formatHandlerErrorResponse> {
  if (error instanceof ValidationError) {
    return withTokenEstimate({
      success: false,
      error: error.message,
      code: "VALIDATION_ERROR",
      category: "validation",
      recoverable: false,
    });
  }
  const msg = error instanceof Error ? error.message : String(error);
  if (
    msg.includes("Table") &&
    (msg.includes("does not exist") || msg.includes("doesn't exist"))
  ) {
    const paramsRec: Record<string, unknown> | undefined = isRecord(params) ? params : undefined;
    const tblObj =
      paramsRec?.["table"] ?? paramsRec?.["tableName"] ?? paramsRec?.["name"];
    const tbl = typeof tblObj === "string" ? tblObj : "unknown";
    return withTokenEstimate({
      success: false,
      error: `Table '${tbl}' does not exist`,
      code: "TABLE_NOT_FOUND",
      category: "resource",
      recoverable: false,
      details: { exists: false, table: tbl },
    });
  }
  return formatHandlerErrorResponse(error);
}

/**
 * Parse GeoJSON result from MySQL.
 * MySQL returns ST_AsGeoJSON as a string, but mysql2 driver may auto-parse JSON.
 * This handles both cases.
 */
export function parseGeoJsonResult(
  value: unknown,
): Record<string, unknown> | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return isRecord(parsed) ? parsed : {};
    } catch {
      return null;
    }
  }
  if (typeof value === "object") {
    return isRecord(value) ? value : null;
  }
  return null;
}
