import { z } from "zod";
import { coerceStrictBoolean, coerceStrictNumber } from "../../../../utils/validators.js";
import { isRecord } from "../../../../utils/type-guards.js";
import { preprocessSpatialParams } from "../preprocess-utils.js";

const SPATIAL_KNOWN_SHARED_KEYS = [
  "table",
  "tableName",
  "name",
  "tbl",
  "table_name",
  "spatialColumn",
  "geometryColumn",
  "column",
  "columnName",
  "geomColumn",
  "col",
  "columns",
  "type",
  "geometryType",
  "geomType",
  "polygon",
  "wkt",
  "geometry",
  "value",
  "point",
  "geometry1",
  "geometry2",
  "geomColumn1",
  "geomColumn2",
  "0",
  "1",
  "2",
] as const;

export function preprocessSpatialFor(allowedKeys: readonly string[]): (input: unknown) => unknown {
  const allowed = new Set(allowedKeys);
  return (input: unknown) => {
    const processed = preprocessSpatialParams(input);
    if (!isRecord(processed)) return processed;
    const obj = { ...processed };
    for (const key of SPATIAL_KNOWN_SHARED_KEYS) {
      if (!allowed.has(key)) {
        Reflect.deleteProperty(obj, key);
      }
    }
    return obj;
  };
}

export const VALID_GEOMETRY_TYPES = new Set([
  "POINT",
  "LINESTRING",
  "POLYGON",
  "GEOMETRY",
  "MULTIPOINT",
  "MULTILINESTRING",
  "MULTIPOLYGON",
  "GEOMETRYCOLLECTION",
]);

function parseStrictBoolean(val: unknown): boolean | null {
  const coerced = coerceStrictBoolean(val, true);
  return typeof coerced === "boolean" ? coerced : null;
}

export function parseSpatialNumber(val: unknown): number {
  const coerced = coerceStrictNumber(val);
  return typeof coerced === "number" ? coerced : NaN;
}

export function isValidSrid(srid: number): boolean {
  return (
    Number.isFinite(srid) &&
    Number.isInteger(srid) &&
    srid >= 0 &&
    srid <= 4294967295
  );
}

export function isValidWKT(wkt: string): boolean {
  if (!wkt || typeof wkt !== "string") return false;
  const t = wkt.trim().toUpperCase();
  if (t.includes("EMPTY")) return false;

  const match = /^([A-Z]+)\s*\((.*)\)$/.exec(t);
  if (!match?.[1] || match[2] === undefined) return false;

  const type = match[1];
  const content = match[2];
  if (!VALID_GEOMETRY_TYPES.has(type)) return false;
  if (!/^[-\d.,\s()A-Za-z]*$/.test(content)) return false;

  if (type === "POINT") {
    return /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?\s+[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(
      content.trim(),
    );
  }

  const pairs = content.match(
    /(?<![\w.])[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?\s+[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?(?![\w.])/g,
  );
  if (!pairs || pairs.length === 0) return false;
  if (type === "LINESTRING" && pairs.length < 2) return false;

  if (type === "POLYGON" || type === "MULTIPOLYGON") {
    if (pairs.length < 4) return false;
    if (!content.trim().startsWith("(") || !content.trim().endsWith(")")) {
      return false;
    }
    const rings = content.split(/\)\s*,\s*\(/);
    for (let ring of rings) {
      ring = ring.replace(/[()]/g, "").trim();
      const points = ring.split(",").map((p) => p.trim());
      if (points.length < 4) return false;
      if (points[0] !== points[points.length - 1]) return false;
    }
  }
  return true;
}

export function hasValidWgs84WktCoords(wkt: string): boolean {
  const matches = wkt.match(
    /(?<![\w.])[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?\s+[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?(?![\w.])/g,
  );
  if (!matches) return true;
  for (const match of matches) {
    const [lonStr, latStr] = match.split(/\s+/);
    const lon = Number(lonStr);
    const lat = Number(latStr);
    if (!Number.isFinite(lon) || lon < -180 || lon > 180) return false;
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) return false;
  }
  return true;
}

export const SpatialColumnSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional(),
  name: z.string().optional(),
  spatialColumn: z.string().optional().describe("Spatial column name"),
  geometryColumn: z.string().optional(),
  column: z.string().optional().describe("Column name"),
  columnName: z.string().optional(),
  col: z.string().optional(),
  type: z.string().optional().describe("Geometry type (default: GEOMETRY)"),
  srid: z
    .number()
    .optional()
    .describe("Spatial Reference System ID (4326 = WGS84)"),
  nullable: z
    .boolean()
    .optional()
    .describe("Allow NULL values (default: false for spatial compatibility)"),
});

export const SpatialColumnSchema = z
  .preprocess(
    preprocessSpatialFor(["table", "spatialColumn", "type", "srid", "nullable"]),
    z
      .object({
        table: z.string().max(130).optional(),
        spatialColumn: z.string().max(64).optional(),
        type: z.unknown().optional(),
        srid: z.unknown().optional(),
        nullable: z.unknown().optional(),
      })
      .strict()
      .transform((data) => ({
        table: data.table ?? "",
        column: data.spatialColumn ?? "",
        type: typeof data.type === "string" ? data.type : "GEOMETRY",
        srid: data.srid !== undefined ? parseSpatialNumber(data.srid) : 4326,
        nullable:
          data.nullable !== undefined
            ? parseStrictBoolean(data.nullable)
            : false,
      })),
  )
  .refine((data) => data.table !== "", { message: "table is required" })
  .refine((data) => data.column !== "", { message: "column is required" })
  .refine((data) => isValidSrid(data.srid), {
    message: "srid must be a valid positive integer (0 to 4294967295)",
  })
  .refine((data) => data.nullable !== null, {
    message: "nullable must be a boolean ('true' or 'false')",
  })
  .transform((data) => ({
    ...data,
    nullable: data.nullable ?? false,
  }));

export const SpatialIndexSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional(),
  name: z.string().optional(),
  spatialColumn: z.string().optional().describe("Spatial column name"),
  geometryColumn: z.string().optional(),
  column: z.string().optional().describe("Spatial column name"),
  columnName: z.string().optional(),
  col: z.string().optional(),
  columns: z.string().optional(),
  indexName: z
    .string()
    .optional()
    .describe("Index name (auto-generated if not provided)"),
  index_name: z.string().optional(),
});

export const SpatialIndexSchema = z
  .preprocess(
    preprocessSpatialFor(["table", "spatialColumn", "indexName", "index_name"]),
    z
      .object({
        table: z.string().max(130).optional(),
        spatialColumn: z.string().max(64).optional(),
        indexName: z.string().max(64).optional(),
        index_name: z.string().max(64).optional(),
      })
      .strict()
      .transform((data) => ({
        table: data.table ?? "",
        column: data.spatialColumn ?? "",
        indexName: data.indexName ?? data.index_name,
      })),
  )
  .refine((data) => data.table !== "", { message: "table is required" })
  .refine((data) => data.column !== "", { message: "column is required" });
