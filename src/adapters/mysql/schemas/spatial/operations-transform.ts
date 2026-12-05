import { z } from "zod";
import {
  isValidSrid,
  parseSpatialNumber,
  preprocessSpatialFor,
  validateWKT,
} from "./setup.js";
import { isRecord, toRecord } from "../../../../utils/type-guards.js";

const MAX_GEOJSON_COORD_DEPTH = 32;

function hasOnlyFiniteGeoJsonValues(node: unknown, depth = 0): boolean {
  if (depth > MAX_GEOJSON_COORD_DEPTH) return false;
  if (typeof node === "number") return Number.isFinite(node);
  if (Array.isArray(node)) {
    return node.every((item) => hasOnlyFiniteGeoJsonValues(item, depth + 1));
  }
  if (isRecord(node)) {
    return Object.values(node).every((v) => hasOnlyFiniteGeoJsonValues(v, depth + 1));
  }
  return true;
}

function hasValidWgs84GeoJsonCoords(node: unknown, depth = 0): boolean {
  if (depth > MAX_GEOJSON_COORD_DEPTH) return false;
  if (Array.isArray(node)) {
    if (node.length === 0) return true;
    const isCoordTuple = node.some((item) => !Array.isArray(item) && !isRecord(item));
    if (isCoordTuple) {
      if (node.length < 2) return false;
      const lon: unknown = node[0];
      const lat: unknown = node[1];
      return (
        typeof lon === "number" &&
        typeof lat === "number" &&
        Number.isFinite(lon) &&
        Number.isFinite(lat) &&
        lon >= -180 &&
        lon <= 180 &&
        lat >= -90 &&
        lat <= 90
      );
    }
    return node.every((item) => hasValidWgs84GeoJsonCoords(item, depth + 1));
  }
  if (isRecord(node)) {
    for (const key of ["coordinates", "geometry", "geometries", "features"] as const) {
      if (node[key] !== undefined && !hasValidWgs84GeoJsonCoords(node[key], depth + 1)) {
        return false;
      }
    }
  }
  return true;
}

export const BufferSchemaBase = z.object({
  geometry: z
    .unknown()
    .optional()
    .describe("WKT geometry. Note: Pass geometry or wkt, not coords or point."),
  wkt: z.unknown().optional(),
  distance: z.unknown().optional().describe("Buffer distance in meters"),
  dist: z.unknown().optional(),
  srid: z.unknown().optional().describe("SRID (default: 4326)"),
  segments: z
    .unknown()
    .optional()
    .describe(
      "Number of points per circle for buffer polygon approximation (default: 8, MySQL default: 32). Must be >= 1 and <= 128. Lower values produce simpler polygons with smaller payloads. Only effective with Cartesian geometries (SRID 0); geographic SRIDs use MySQL's internal algorithm.",
    ),
});

export const BufferSchema = z
  .preprocess(
    preprocessSpatialFor(["geometry", "distance", "dist", "srid", "segments"]),
    z
      .object({
        geometry: z.string().max(100_000).optional(),
        distance: z.unknown().optional(),
        dist: z.unknown().optional(),
        srid: z.unknown().optional(),
        segments: z.unknown().optional(),
      })
      .strict()
      .transform((data) => ({
        geometry: data.geometry ?? "",
        distance: parseSpatialNumber(data.distance ?? data.dist),
        srid: data.srid !== undefined ? parseSpatialNumber(data.srid) : 4326,
        segments:
          data.segments !== undefined ? parseSpatialNumber(data.segments) : 8,
      })),
  )
  .superRefine((data, ctx) => {
    const checkWgs84 = data.srid === 4326;
    const wktCheck = data.geometry.toUpperCase().includes("EMPTY")
      ? null
      : validateWKT(data.geometry, checkWgs84);
    if (!wktCheck?.valid) {
      ctx.addIssue({
        code: "custom",
        message:
          "geometry must be a valid WKT string (e.g. POINT(1 1)). EMPTY geometries are not supported.",
      });
      return;
    }
    if (checkWgs84) {
      const g = data.geometry.trim().toUpperCase();
      if (!g.startsWith("POINT") && !g.startsWith("MULTIPOINT")) {
        ctx.addIssue({
          code: "custom",
          message:
            "MySQL only supports ST_Buffer for POINT and MULTIPOINT geometries when using geographic SRS (SRID 4326). Use SRID 0 (Cartesian) for other geometries.",
        });
        return;
      }
      if (!wktCheck.validWgs84) {
        ctx.addIssue({
          code: "custom",
          message:
            "longitude must be between -180 and 180, and latitude between -90 and 90 for SRID 4326",
        });
      }
    }
  })
  .refine((data) => Number.isFinite(data.distance), {
    message: "distance must be a valid number",
  })
  .refine(
    (data) => {
      if (data.distance < 0) {
        const g = data.geometry.trim().toUpperCase();
        return g.startsWith("POLYGON") || g.startsWith("MULTIPOLYGON");
      }
      return true;
    },
    {
      message:
        "negative distance is only valid for POLYGON and MULTIPOLYGON geometries",
    },
  )
  .refine((data) => isValidSrid(data.srid), {
    message: "srid must be a valid positive integer (0 to 4294967295)",
  })
  .refine(
    (data) =>
      Number.isFinite(data.segments) &&
      Number.isInteger(data.segments) &&
      data.segments >= 1 &&
      data.segments <= 128,
    { message: "segments must be a valid integer between 1 and 128" },
  );

export const TransformSchemaBase = z.object({
  geometry: z
    .unknown()
    .optional()
    .describe("WKT geometry. Note: Pass geometry or wkt, not coords or point."),
  wkt: z.unknown().optional(),
  fromSrid: z.unknown().optional().describe("Source SRID (default: 4326)"),
  toSrid: z.unknown().optional().describe("Target SRID"),
});

export const TransformSchema = z
  .preprocess(
    preprocessSpatialFor(["geometry", "fromSrid", "toSrid"]),
    z
      .object({
        geometry: z.string().max(100_000).optional(),
        fromSrid: z.unknown().optional(),
        toSrid: z.unknown().optional(),
      })
      .strict()
      .transform((data) => ({
        geometry: data.geometry ?? "",
        fromSrid:
          data.fromSrid !== undefined ? parseSpatialNumber(data.fromSrid) : 4326,
        toSrid: parseSpatialNumber(data.toSrid),
      })),
  )
  .refine((data) => isValidSrid(data.fromSrid), {
    message: "fromSrid must be a valid positive integer (0 to 4294967295)",
  })
  .refine((data) => isValidSrid(data.toSrid), {
    message: "toSrid must be a valid positive integer (0 to 4294967295)",
  })
  .refine((data) => data.fromSrid !== 0 && data.toSrid !== 0, {
    message:
      "ST_Transform requires both fromSrid and toSrid to be non-zero (geographic or projected coordinate systems). Cartesian (0) is not supported.",
  })
  .superRefine((data, ctx) => {
    const checkWgs84 = data.fromSrid === 4326;
    const wktCheck = validateWKT(data.geometry, checkWgs84);
    if (!wktCheck.valid) {
      ctx.addIssue({
        code: "custom",
        message: "geometry must be a valid WKT string (e.g. POINT(1 1))",
      });
      return;
    }
    if (checkWgs84 && data.geometry && !wktCheck.validWgs84) {
      ctx.addIssue({
        code: "custom",
        message:
          "longitude must be between -180 and 180, and latitude between -90 and 90 for SRID 4326",
      });
    }
  });

export const GeoJSONSchemaBase = z.object({
  geometry: z
    .unknown()
    .optional()
    .describe("WKT geometry to convert to GeoJSON. Note: Pass geometry or geoJson."),
  wkt: z.unknown().optional(),
  geoJson: z.unknown().optional().describe("GeoJSON to convert to WKT"),
  srid: z.unknown().optional().describe("SRID for conversion (default: 4326)"),
});

export const GeoJSONSchemaStrict = z
  .preprocess(
    preprocessSpatialFor(["geometry", "geoJson", "srid"]),
    z
      .object({
        geometry: z.string().max(100_000).optional(),
        geoJson: z
          .union([
            z.string().max(100_000),
            z
              .record(z.string(), z.unknown())
              .refine((obj) => hasOnlyFiniteGeoJsonValues(obj), {
                message: "GeoJSON object must not contain non-finite numbers",
              }),
          ])
          .optional(),
        srid: z.unknown().optional(),
      })
      .strict()
      .transform((data) => {
        let geoJsonStr: string | undefined;
        if (typeof data.geoJson === "object" && data.geoJson !== null) {
          geoJsonStr = JSON.stringify(data.geoJson);
          lastParsedGeoJson = {
            raw: geoJsonStr,
            parsed: toRecord(data.geoJson),
          };
        } else {
          geoJsonStr = data.geoJson;
        }
        return {
          geometry: data.geometry,
          geoJson: geoJsonStr,
          srid: data.srid !== undefined ? parseSpatialNumber(data.srid) : 4326,
        };
      }),
  )
  .refine((data) => isValidSrid(data.srid), {
    message: "srid must be a valid positive integer (0 to 4294967295)",
  });

const VALID_GEOJSON_TYPES = new Set([
  "Point",
  "LineString",
  "Polygon",
  "MultiPoint",
  "MultiLineString",
  "MultiPolygon",
  "GeometryCollection",
  "Feature",
  "FeatureCollection",
]);

let lastParsedGeoJson: { raw: string; parsed: Record<string, unknown> } | null = null;

/**
 * Parse a GeoJSON string into a record, reusing the most recently validated parse result.
 */
export function parseGeoJsonCached(rawJson: string): Record<string, unknown> | null {
  if (rawJson.trim() === "") return null;
  if (lastParsedGeoJson !== null && lastParsedGeoJson.raw === rawJson) {
    return lastParsedGeoJson.parsed;
  }
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const rec = toRecord(parsed);
    lastParsedGeoJson = { raw: rawJson, parsed: rec };
    return rec;
  } catch {
    return null;
  }
}

function validateGeoJsonParsed(
  rawJson: string,
): Record<string, unknown> | null {
  const parsed = parseGeoJsonCached(rawJson);
  if (parsed === null || !("type" in parsed)) {
    return null;
  }
  const type = parsed["type"];
  if (typeof type !== "string" || !VALID_GEOJSON_TYPES.has(type)) {
    return null;
  }
  if (
    [
      "Point",
      "LineString",
      "Polygon",
      "MultiPoint",
      "MultiLineString",
      "MultiPolygon",
    ].includes(type)
  ) {
    if (!("coordinates" in parsed) || !Array.isArray(parsed["coordinates"])) {
      return null;
    }
    if (type === "Point" && parsed["coordinates"].length < 2) return null;
  } else if (type === "GeometryCollection") {
    if (!("geometries" in parsed) || !Array.isArray(parsed["geometries"])) {
      return null;
    }
  }
  return parsed;
}

export const GeoJSONSchema = GeoJSONSchemaStrict.refine(
  (data) => (data.geometry !== undefined) !== (data.geoJson !== undefined),
  "Either geometry or geoJson must be provided, but not both",
).superRefine((data, ctx) => {
  if (data.geometry !== undefined) {
    const wktCheck = validateWKT(data.geometry, data.srid === 4326);
    if (!wktCheck.valid) {
      ctx.addIssue({
        code: "custom",
        message:
          "Provided geometry must be a valid WKT string, or geoJson must be a valid GeoJSON object",
      });
      return;
    }
    if (data.srid === 4326 && !wktCheck.validWgs84) {
      ctx.addIssue({
        code: "custom",
        message:
          "longitude must be between -180 and 180, and latitude between -90 and 90 for SRID 4326",
      });
    }
  }
  if (data.geoJson !== undefined) {
    const parsedGeoJson = validateGeoJsonParsed(data.geoJson);
    if (parsedGeoJson === null) {
      ctx.addIssue({
        code: "custom",
        message:
          "Provided geometry must be a valid WKT string, or geoJson must be a valid GeoJSON object",
      });
      return;
    }
    if (data.srid === 4326 && !hasValidWgs84GeoJsonCoords(parsedGeoJson)) {
      ctx.addIssue({
        code: "custom",
        message:
          "GeoJSON coordinates must be valid for WGS84: longitude between -180 and 180, and latitude between -90 and 90 for SRID 4326",
      });
    }
  }
});
