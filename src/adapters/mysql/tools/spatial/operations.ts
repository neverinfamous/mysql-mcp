/**
 * MySQL Spatial/GIS Tools - Spatial Operations
 *
 * Tools for spatial transformations and operations.
 * 4 tools: intersection, buffer, transform, geojson.
 */


import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import { isRecord } from "../../../../utils/type-guards.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import {
  type ToolDefinition,
  type RequestContext,
  ValidationError,
} from "../../../../types/index.js";
import {
  IntersectionSchemaBase,
  IntersectionSchema,
  BufferSchemaBase,
  BufferSchema,
  TransformSchemaBase,
  TransformSchema,
  GeoJSONSchemaBase,
  GeoJSONSchema,
  SpatialIntersectionOutputSchema,
  SpatialBufferOutputSchema,
  SpatialTransformOutputSchema,
  SpatialGeoJSONOutputSchema,
} from "../../schemas/spatial.js";
import { READ_ONLY } from "../../../../utils/annotations.js";
import { validateSrid, parseGeoJsonResult } from "./helpers.js";

// =============================================================================
// Helpers
// =============================================================================

async function assertValidSrid(
  adapter: MySQLAdapter,
  srid: number,
  label = "srid",
): Promise<void> {
  const res = await validateSrid(adapter, srid);
  if (!res.success) {
    throw new ValidationError(
      `Validation error: Invalid ${label}: ${String(srid)} is not a known spatial reference system in the database.`,
    );
  }
}

/**
 * Truncate coordinate precision in WKT strings to save tokens
 */
function truncateWktPrecision(wkt: unknown, decimals = 5): unknown {
  if (typeof wkt !== "string") return wkt;
  return wkt.replace(/-?\d+(?:\.\d+)?(?:e[-+]\d+)?/gi, (match) => {
    const parts = match.split('.');
    if (match.toLowerCase().includes('e') || (parts.length > 1 && parts[1] && parts[1].length > decimals)) {
      return parseFloat(parseFloat(match).toFixed(decimals)).toString();
    }
    return match;
  });
}

// =============================================================================

async function handleSpatialIntersection(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { geometry1, geometry2, srid } = IntersectionSchema.parse(params);
    if (srid !== 0) {
      throw new ValidationError(
        `Validation error: ST_Intersection is only implemented for Cartesian geometry (SRID 0). Geographic spatial reference systems (e.g. 4326) are not supported by MySQL for this operation.`,
      );
    }
    await assertValidSrid(adapter, srid);

    // Use IF(ST_Intersects...) to avoid crashing MySQL on disjoint geometries; materialize ST_GeomFromText/ST_Intersection once
    const result = await adapter.executeReadQuery(
      `WITH geoms AS (
         SELECT ST_GeomFromText(?, 0) AS g1, ST_GeomFromText(?, 0) AS g2
       ),
       calc AS (
         SELECT ST_Intersects(g1, g2) AS intersects,
                IF(ST_Intersects(g1, g2), ST_Intersection(g1, g2), NULL) AS inter
         FROM geoms
       )
       SELECT intersects,
              IF(intersects, ST_AsText(inter), 'GEOMETRYCOLLECTION EMPTY') as intersection_wkt,
              IF(intersects, ST_AsGeoJSON(inter, 5), '{"type":"GeometryCollection","geometries":[]}') as intersection_geojson
       FROM calc`,
      [geometry1, geometry2],
    );

    const row = result.rows?.[0];
    return withTokenEstimate({
      success: true,
      data: {
        intersects: Boolean(row?.["intersects"]),
        intersectionWkt: truncateWktPrecision(row?.["intersection_wkt"]),
        intersectionGeoJson: parseGeoJsonResult(
          row?.["intersection_geojson"],
        ),
      },
    });
  } catch (error) {
    return formatHandlerErrorResponse(error);
  }
}

/**
 * Calculate intersection of two geometries
 */
export function createSpatialIntersectionTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_spatial_intersection",
    title: "MySQL Spatial Intersection",
    description: "Calculate the intersection of two geometries.",
    group: "spatial",
    inputSchema: IntersectionSchemaBase,
    outputSchema: SpatialIntersectionOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: (params: unknown, _context: RequestContext) =>
      handleSpatialIntersection(adapter, params),
  };
}

async function handleSpatialBuffer(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { geometry, distance, srid, segments } = BufferSchema.parse(params);
    await assertValidSrid(adapter, srid);

    const isGeographic = srid !== 0;
    let bufferQuery: string;
    let queryParams: unknown[];
    let segmentsApplied = false;

    const isPointOrMultiPoint =
      typeof geometry === "string" &&
      (geometry.trim().toUpperCase().startsWith("POINT") ||
        geometry.trim().toUpperCase().startsWith("MULTIPOINT"));

    if (srid === 0 && segments !== undefined && isPointOrMultiPoint) {
      bufferQuery = `WITH cte AS (SELECT ST_AsText(ST_Buffer(ST_GeomFromText(?, ?), ?, ST_Buffer_Strategy('point_circle', ?))) as buffer_wkt) SELECT * FROM cte`;
      queryParams = [geometry, srid, distance, segments];
      segmentsApplied = true;
    } else {
      const axisClauseGeom = isGeographic ? ", 'axis-order=long-lat'" : "";
      const axisClauseAsText = isGeographic ? ", 'axis-order=long-lat'" : "";
      bufferQuery = `WITH cte AS (SELECT ST_AsText(ST_Buffer(ST_GeomFromText(?, ${String(srid)}${axisClauseGeom}), ?)${axisClauseAsText}) as buffer_wkt) SELECT * FROM cte`;
      queryParams = [geometry, distance];
    }

    const result = await adapter.executeReadQuery(bufferQuery, queryParams);
    const row = result.rows?.[0];
    return withTokenEstimate({
      success: true,
      data: {
        bufferWkt: truncateWktPrecision(row?.["buffer_wkt"]),
        bufferDistance: distance,
        segments,
        segmentsApplied,
        srid,
      },
    });
  } catch (error) {
    return formatHandlerErrorResponse(error);
  }
}

/**
 * Create a buffer around a geometry
 */
export function createSpatialBufferTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_spatial_buffer",
    title: "MySQL Spatial Buffer",
    description: "Create a buffer (expanded area) around a geometry.",
    group: "spatial",
    inputSchema: BufferSchemaBase,
    outputSchema: SpatialBufferOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: (params: unknown, _context: RequestContext) =>
      handleSpatialBuffer(adapter, params),
  };
}

async function handleSpatialTransform(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { geometry, fromSrid, toSrid } = TransformSchema.parse(params);
    // Pre-validate SRIDs to prevent MySQL connection drop (ER_SPATIAL_UNKNOWN_DICT_SRID)
    await Promise.all([
      assertValidSrid(adapter, fromSrid, "fromSrid"),
      assertValidSrid(adapter, toSrid, "toSrid"),
    ]);

    const result = await adapter.executeReadQuery(
      `WITH transformed AS (
         SELECT ST_Transform(ST_GeomFromText(?, ${String(fromSrid)}, 'axis-order=long-lat'), ${String(toSrid)}) AS g
       )
       SELECT ST_AsText(g, 'axis-order=long-lat') as transformed_wkt,
              ST_AsGeoJSON(g, 5) as transformed_geojson
       FROM transformed`,
      [geometry],
    );

    const row = result.rows?.[0];
    const transformedWkt = truncateWktPrecision(row?.["transformed_wkt"]) ?? null;
    return withTokenEstimate({
      success: true,
      data: {
        originalWkt: truncateWktPrecision(geometry),
        transformedWkt,
        transformedGeoJson:
          transformedWkt === null
            ? null
            : parseGeoJsonResult(row?.["transformed_geojson"]),
        fromSrid,
        toSrid,
      },
    });
  } catch (error) {
    return formatHandlerErrorResponse(error);
  }
}

/**
 * Transform geometry between SRIDs
 */
export function createSpatialTransformTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_spatial_transform",
    title: "MySQL Spatial Transform",
    description:
      "Transform a geometry from one spatial reference system to another.",
    group: "spatial",
    inputSchema: TransformSchemaBase,
    outputSchema: SpatialTransformOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: (params: unknown, _context: RequestContext) =>
      handleSpatialTransform(adapter, params),
  };
}

function parseGeoJsonWithSrid(geoJson: string): {
  embeddedSrid: number | undefined;
  parsedGeoJson: unknown;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(geoJson);
  } catch {
    return { embeddedSrid: undefined, parsedGeoJson: undefined };
  }
  const crs =
    typeof parsed === "object" && parsed !== null && "crs" in parsed
      ? parsed.crs
      : undefined;
  const properties =
    typeof crs === "object" && crs !== null && "properties" in crs
      ? crs.properties
      : undefined;
  const crsName =
    typeof properties === "object" && properties !== null && "name" in properties
      ? properties.name
      : undefined;
  const match = typeof crsName === "string" ? /EPSG:{1,2}(\d+)/i.exec(crsName) : null;
  const embeddedSrid = match?.[1] ? parseInt(match[1], 10) : undefined;
  return { embeddedSrid, parsedGeoJson: parsed };
}

async function convertWktToGeoJson(
  adapter: MySQLAdapter,
  geometry: string,
  srid: number,
): Promise<unknown> {
  await assertValidSrid(adapter, srid);
  const axisClause = srid !== 0 ? ", 'axis-order=long-lat'" : "";
  const result = await adapter.executeReadQuery(
    `WITH cte AS (SELECT ST_AsGeoJSON(ST_GeomFromText(?, ${String(srid)}${axisClause}), 5) as geoJson) SELECT * FROM cte`,
    [geometry],
  );
  const row = result.rows?.[0];
  return withTokenEstimate({
    success: true,
    data: {
      wkt: truncateWktPrecision(geometry),
      geoJson: parseGeoJsonResult(row?.["geoJson"]),
      conversion: "WKT to GeoJSON",
    },
  });
}

async function convertGeoJsonToWkt(
  adapter: MySQLAdapter,
  geoJson: string,
  srid: number,
): Promise<unknown> {
  const { embeddedSrid, parsedGeoJson } = parseGeoJsonWithSrid(geoJson);
  const targetSrid = embeddedSrid ?? srid;
  await assertValidSrid(
    adapter,
    targetSrid,
    embeddedSrid !== undefined ? "embedded CRS SRID" : "srid",
  );
  const axisClause = targetSrid !== 0 ? ", 'axis-order=long-lat'" : "";
  const result = await adapter.executeReadQuery(
    `WITH cte AS (SELECT ST_AsText(ST_GeomFromGeoJSON(?, 2, ${String(targetSrid)})${axisClause}) as wkt) SELECT * FROM cte`,
    [geoJson],
  );
  const row = result.rows?.[0];
  return withTokenEstimate({
    success: true,
    data: {
      wkt: truncateWktPrecision(row?.["wkt"]),
      geoJson: isRecord(parsedGeoJson) ? parsedGeoJson : {},
      conversion: "GeoJSON to WKT",
    },
  });
}

async function handleSpatialGeoJSON(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { geometry, geoJson, srid } = GeoJSONSchema.parse(params);
    if (geometry) {
      return await convertWktToGeoJson(adapter, geometry, srid);
    }
    if (geoJson) {
      return await convertGeoJsonToWkt(adapter, geoJson, srid);
    }
    throw new Error("Unreachable");
  } catch (error) {
    return formatHandlerErrorResponse(error);
  }
}

/**
 * Convert between WKT and GeoJSON
 */
export function createSpatialGeoJSONTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_spatial_geojson",
    title: "MySQL GeoJSON Conversion",
    description: "Convert geometry between WKT and GeoJSON formats.",
    group: "spatial",
    inputSchema: GeoJSONSchemaBase,
    outputSchema: SpatialGeoJSONOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: (params: unknown, _context: RequestContext) =>
      handleSpatialGeoJSON(adapter, params),
  };
}
