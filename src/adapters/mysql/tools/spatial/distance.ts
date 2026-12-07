/**
 * MySQL Spatial/GIS Tools - Distance Queries
 *
 * Extracted from spatial/queries.ts for modularity.
 */

import { withTokenEstimate } from "../core/error-helpers.js";
import { toFiniteNumber } from "../../../../utils/type-guards.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import {
  escapeIdentifier,
  escapeQualifiedTable,
} from "../../../../utils/validators.js";
import {
  DistanceSchemaBase,
  DistanceSchema,
  SpatialQueryResultOutputSchema,
} from "../../schemas/spatial.js";
import { READ_ONLY } from "../../../../utils/annotations.js";
import {
  buildNonSpatialSelectColumns,
  ensureSpatialTableColumn,
  handleSpatialQueryError,
  stripSpatialColumn,
  validateSrid,
} from "./helpers.js";

function isPointGeometry(geom: unknown): boolean {
  if (typeof geom !== "string" || !geom) return true;
  const upper = geom.toUpperCase();
  return upper.includes("POINT") || upper.includes("MULTIPOINT");
}

function validateWktLonLat(geom: unknown): string | null {
  if (typeof geom !== "string") return null;
  const matches = geom.match(
    /(?<![\w.])[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?\s+[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?(?![\w.])/g,
  );
  if (!matches) return null;
  for (const match of matches) {
    const [lonStr, latStr] = match.split(/\s+/);
    const lon = Number(lonStr);
    const lat = Number(latStr);
    if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
      return "longitude must be between -180 and 180";
    }
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
      return "latitude must be between -90 and 90";
    }
  }
  return null;
}

function validateSphereInputs(
  table: string,
  point: { longitude: number; latitude: number },
  geometry1: unknown,
  geometry2: unknown,
  srid: number,
): string | null {
  if (!isPointGeometry(geometry1) || !isPointGeometry(geometry2)) {
    return "ST_Distance_Sphere only supports POINT and MULTIPOINT geometries";
  }
  if (table) {
    if (point.longitude < -180 || point.longitude > 180) {
      return "longitude must be between -180 and 180";
    }
    if (point.latitude < -90 || point.latitude > 90) {
      return "latitude must be between -90 and 90";
    }
  } else if (srid !== 4326) {
    const err1 = validateWktLonLat(geometry1);
    if (err1) return err1;
    const err2 = validateWktLonLat(geometry2);
    if (err2) return err2;
  }
  if (srid !== 0 && srid !== 4326) {
    return "ST_Distance_Sphere only supports SRID 0 (Cartesian) and SRID 4326 (WGS 84 geographic). Other SRIDs may cause server errors.";
  }
  return null;
}

function buildDistanceTableQuery(opts: {
  table: string;
  spatialColumn: string;
  srid: number;
  limit: number;
  spherical: boolean;
  hasMaxDistance: boolean;
  nonSpatialColumns?: string[] | undefined;
}): string {
  const { table, spatialColumn, srid, limit, spherical, hasMaxDistance, nonSpatialColumns } = opts;
  const axisOrder = srid !== 0 ? ", 'axis-order=long-lat'" : "";
  const escapedTable = escapeQualifiedTable(table);
  const colId = escapeIdentifier(spatialColumn);
  const colRef = `tbl.\`${colId}\``;
  const fnName = spherical ? "ST_Distance_Sphere" : "ST_Distance";
  const alias = spherical ? "distance_meters" : "distance";
  const sphericalWhere = spherical
    ? `\n          WHERE ST_GeometryType(${colRef}) IN ('POINT', 'MULTIPOINT')`
    : "";
  const tblCols = buildNonSpatialSelectColumns(nonSpatialColumns, "tbl");
  const subCols = buildNonSpatialSelectColumns(nonSpatialColumns, "sub");
  const hasExplicitCols = Boolean(nonSpatialColumns && nonSpatialColumns.length > 0);
  const innerRef = `FROM ${escapedTable} AS tbl\n            CROSS JOIN (SELECT ST_GeomFromText(?, ${String(srid)}${axisOrder}) AS ref_pt) AS ref${sphericalWhere}`;

  if (hasMaxDistance) {
    return hasExplicitCols
      ? `SELECT ${subCols}, ${colId}_wkt, ROUND(raw_dist, 5) as ${alias}\n          FROM (\n            SELECT ${tblCols}, ST_AsText(${colRef}${axisOrder}) as ${colId}_wkt, ${fnName}(${colRef}, ref.ref_pt) as raw_dist\n            ${innerRef}\n          ) AS sub\n          WHERE raw_dist <= ?\n          ORDER BY raw_dist\n          LIMIT ${String(limit)}`
      : `SELECT ${subCols}, ST_AsText(sub.\`${colId}\`${axisOrder}) as ${colId}_wkt, ROUND(raw_dist, 5) as ${alias}\n          FROM (\n            SELECT ${tblCols}, ${fnName}(${colRef}, ref.ref_pt) as raw_dist\n            ${innerRef}\n          ) AS sub\n          WHERE raw_dist <= ?\n          ORDER BY raw_dist\n          LIMIT ${String(limit)}`;
  }
  return hasExplicitCols
    ? `SELECT ${tblCols}, ST_AsText(${colRef}${axisOrder}) as ${colId}_wkt, ROUND(${fnName}(${colRef}, ref.ref_pt), 5) as ${alias}\n          ${innerRef}\n          ORDER BY ${alias}\n          LIMIT ${String(limit)}`
    : `SELECT ${subCols}, ST_AsText(sub.\`${colId}\`${axisOrder}) as ${colId}_wkt\n          FROM (\n            SELECT ${tblCols}, ROUND(${fnName}(${colRef}, ref.ref_pt), 5) as ${alias}\n            ${innerRef}\n            ORDER BY ${alias}\n            LIMIT ${String(limit)}\n          ) AS sub`;
}

async function executeTableDistanceQuery(
  adapter: MySQLAdapter,
  options: {
    table: string;
    spatialColumn: string;
    point: { longitude: number; latitude: number };
    maxDistance: number | undefined;
    limit: number;
    srid: number;
    spherical: boolean;
  },
  skipColumnGuard = false,
  preloadedNonSpatialColumns?: string[],
): Promise<ReturnType<typeof withTokenEstimate>> {
  const { table, spatialColumn, point, maxDistance, limit, srid, spherical } = options;
  let nonSpatialColumns = preloadedNonSpatialColumns;
  if (!skipColumnGuard) {
    const guard = await ensureSpatialTableColumn(adapter, table, spatialColumn, srid);
    if (guard.errorResult) return guard.errorResult;
    nonSpatialColumns = guard.nonSpatialColumns;
  }

  const queryParams: unknown[] = [
    `POINT(${String(point.longitude)} ${String(point.latitude)})`,
  ];
  if (maxDistance !== undefined) queryParams.push(maxDistance);

  const query = buildDistanceTableQuery({
    table,
    spatialColumn,
    srid,
    limit,
    spherical,
    hasMaxDistance: maxDistance !== undefined,
    nonSpatialColumns,
  });

  const result = await adapter.executeReadQuery(query, queryParams);
  const rows = stripSpatialColumn(result.rows, spatialColumn);
  return withTokenEstimate({
    success: true,
    data: {
      results: rows,
      count: rows.length,
      referencePoint: point,
      ...(spherical ? { unit: "meters" } : {}),
    },
  });
}

/**
 * Calculate Cartesian distance between geometries or nearby table rows.
 */
export function createSpatialDistanceTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_spatial_distance",
    title: "MySQL Spatial Distance",
    description: "Find rows within a certain distance from a point (Cartesian distance).",
    group: "spatial",
    inputSchema: DistanceSchemaBase,
    outputSchema: SpatialQueryResultOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { table, spatialColumn, point, geometry1, geometry2, maxDistance, limit, srid } =
          DistanceSchema.parse(params);

        if (!table) {
          const sridValidation = await validateSrid(adapter, srid);
          if (!sridValidation.success) {
            return withTokenEstimate({
              success: false,
              error: sridValidation.error ?? "Validation error",
              code: "VALIDATION_ERROR",
              category: "validation",
              recoverable: false,
            });
          }
          const axisOrder = srid !== 0 ? ", 'axis-order=long-lat'" : "";
          const query = `(SELECT ROUND(ST_Distance(ST_GeomFromText(?, ${String(srid)}${axisOrder}), ST_GeomFromText(?, ${String(srid)}${axisOrder})), 5) as distance)`;
          const result = await adapter.executeReadQuery(query, [geometry1, geometry2]);
          const dist = toFiniteNumber(result.rows?.[0]?.["distance"]);
          return withTokenEstimate({
            success: true,
            data: { ...(dist !== null ? { distance: dist } : {}) },
          });
        }

        const [sridValidation, guard] = await Promise.all([
          validateSrid(adapter, srid),
          ensureSpatialTableColumn(adapter, table, spatialColumn, srid),
        ]);
        if (!sridValidation.success) {
          return withTokenEstimate({
            success: false,
            error: sridValidation.error ?? "Validation error",
            code: "VALIDATION_ERROR",
            category: "validation",
            recoverable: false,
          });
        }
        if (guard.errorResult) return guard.errorResult;

        return await executeTableDistanceQuery(
          adapter,
          { table, spatialColumn, point, maxDistance, limit, srid, spherical: false },
          true,
          guard.nonSpatialColumns,
        );
      } catch (error) {
        return handleSpatialQueryError(error, params);
      }
    },
  };
}

/**
 * Calculate spherical distance on a sphere (meters) between points or rows.
 */
export function createSpatialDistanceSphereTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_spatial_distance_sphere",
    title: "MySQL Spherical Distance",
    description:
      "Calculate distance on a sphere (for geographic coordinates). Returns distance in meters.",
    group: "spatial",
    inputSchema: DistanceSchemaBase,
    outputSchema: SpatialQueryResultOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { table, spatialColumn, point, geometry1, geometry2, maxDistance, limit, srid } =
          DistanceSchema.parse(params);

        const sphereError = validateSphereInputs(table, point, geometry1, geometry2, srid);
        if (sphereError) {
          return withTokenEstimate({
            success: false,
            error: `Validation error: ${sphereError}`,
            code: "VALIDATION_ERROR",
            category: "validation",
            recoverable: false,
          });
        }

        if (!table) {
          const axisOrder = srid !== 0 ? ", 'axis-order=long-lat'" : "";
          const query = `(SELECT ROUND(ST_Distance_Sphere(ST_GeomFromText(?, ${String(srid)}${axisOrder}), ST_GeomFromText(?, ${String(srid)}${axisOrder})), 5) as distance_meters)`;
          const result = await adapter.executeReadQuery(query, [geometry1, geometry2]);
          const dist = toFiniteNumber(result.rows?.[0]?.["distance_meters"]);
          return withTokenEstimate({
            success: true,
            data: {
              ...(dist !== null ? { distance: dist } : {}),
              unit: "meters",
            },
          });
        }

        return await executeTableDistanceQuery(adapter, {
          table, spatialColumn, point, maxDistance, limit, srid, spherical: true,
        });
      } catch (error) {
        return handleSpatialQueryError(error, params);
      }
    },
  };
}
