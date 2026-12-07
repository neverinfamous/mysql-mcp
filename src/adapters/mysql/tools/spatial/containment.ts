/**
 * MySQL Spatial/GIS Tools - Containment & Within Queries
 *
 * Extracted from spatial/queries.ts for modularity.
 */

import { withTokenEstimate } from "../core/error-helpers.js";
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
  ContainsSchemaBase,
  ContainsSchema,
  WithinSchemaBase,
  WithinSchema,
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

/**
 * Find rows whose geometry is contained within a specified polygon.
 */
export function createSpatialContainsTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_spatial_contains",
    title: "MySQL Spatial Contains",
    description:
      "Find rows where the geometry is contained within a specified polygon.",
    group: "spatial",
    inputSchema: ContainsSchemaBase,
    outputSchema: SpatialQueryResultOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { table, spatialColumn, polygon, limit, srid } =
          ContainsSchema.parse(params);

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

        const axisOrder = srid !== 0 ? ", 'axis-order=long-lat'" : "";
        const escapedTable = escapeQualifiedTable(table);
        const colId = escapeIdentifier(spatialColumn);
        const selectCols = buildNonSpatialSelectColumns(guard.nonSpatialColumns);
        const query = `(SELECT ${selectCols}, ST_AsText(\`${colId}\`${axisOrder}) as ${colId}_wkt
                FROM ${escapedTable}
                WHERE ST_Contains(ST_GeomFromText(?, ${String(srid)}${axisOrder}), \`${colId}\`)
                LIMIT ${String(limit)})`;

        const result = await adapter.executeReadQuery(query, [polygon]);
        const rows = stripSpatialColumn(result.rows, spatialColumn);
        return withTokenEstimate({
          success: true,
          data: { results: rows, count: rows.length },
        });
      } catch (error) {
        return handleSpatialQueryError(error, params);
      }
    },
  };
}

/**
 * Find rows whose geometry is within a specified reference geometry.
 */
export function createSpatialWithinTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_spatial_within",
    title: "MySQL Spatial Within",
    description:
      "Find rows where the geometry is within a specified geometry.",
    group: "spatial",
    inputSchema: WithinSchemaBase,
    outputSchema: SpatialQueryResultOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { table, spatialColumn, geometry, limit, srid } =
          WithinSchema.parse(params);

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

        const axisOrder = srid !== 0 ? ", 'axis-order=long-lat'" : "";
        const escapedTable = escapeQualifiedTable(table);
        const colId = escapeIdentifier(spatialColumn);
        const selectCols = buildNonSpatialSelectColumns(guard.nonSpatialColumns);
        const query = `(SELECT ${selectCols}, ST_AsText(\`${colId}\`${axisOrder}) as ${colId}_wkt
                FROM ${escapedTable}
                WHERE ST_Within(\`${colId}\`, ST_GeomFromText(?, ${String(srid)}${axisOrder}))
                LIMIT ${String(limit)})`;

        const result = await adapter.executeReadQuery(query, [geometry]);
        const rows = stripSpatialColumn(result.rows, spatialColumn);
        return withTokenEstimate({
          success: true,
          data: { results: rows, count: rows.length },
        });
      } catch (error) {
        return handleSpatialQueryError(error, params);
      }
    },
  };
}
