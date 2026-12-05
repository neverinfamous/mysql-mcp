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
    const [tableCheck, colCheck] = await Promise.all([
      adapter.executeReadQuery(
        "SELECT TABLE_NAME FROM information_schema.tables WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ? LIMIT 1",
        [schemaParam, tableName],
      ),
      adapter.executeReadQuery(
        "SELECT DATA_TYPE, SRS_ID FROM information_schema.columns WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1",
        [schemaParam, tableName, spatialColumn],
      ),
    ]);
    if (!tableCheck.rows || tableCheck.rows.length === 0) {
      return {
        success: false,
        error: `Table '${table}' does not exist`,
        code: "TABLE_NOT_FOUND",
      };
    }

    if (!colCheck.rows || colCheck.rows.length === 0) {
      return {
        success: false,
        error: `Column '${spatialColumn}' not found in table '${table}'`,
        code: "COLUMN_NOT_FOUND",
      };
    }

    const dataType = String(colCheck.rows[0]?.["DATA_TYPE"]).toLowerCase();
    if (!VALID_SPATIAL_TYPES.has(dataType)) {
      return {
        success: false,
        error: `Column '${spatialColumn}' is not a spatial data type (found ${dataType})`,
        code: "VALIDATION_ERROR",
      };
    }
    const srsId = colCheck.rows[0]?.["SRS_ID"];
    return {
      success: true,
      srid: toFiniteNumber(srsId) ?? undefined,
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
): Promise<{ errorResult?: ReturnType<typeof withTokenEstimate> }> {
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
  return {};
}

/**
 * Remove raw binary spatial column from returned query rows.
 */
export function stripSpatialColumn(
  rows: Record<string, unknown>[] | undefined,
  spatialColumn: string,
): Record<string, unknown>[] {
  const targetLower = spatialColumn.toLowerCase();
  return (rows ?? []).map((row) =>
    Object.fromEntries(
      Object.entries(row).filter(([key]) => key.toLowerCase() !== targetLower),
    ),
  );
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
