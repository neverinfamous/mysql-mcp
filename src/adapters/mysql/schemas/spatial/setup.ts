import { z } from "zod";
import { preprocessSpatialParams } from "../preprocess-utils.js";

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
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const lower = val.trim().toLowerCase();
    if (lower === "true" || lower === "1") return true;
    if (lower === "false" || lower === "0") return false;
  }
  return null;
}

export function parseSpatialNumber(val: unknown): number {
  if (typeof val === "boolean") return NaN;
  if (typeof val === "string" && val.trim() === "") return NaN;
  return Number(val);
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
    return /^[-+]?\d*\.?\d+\s+[-+]?\d*\.?\d+$/.test(content.trim());
  }

  const pairs = content.match(/[-+]?\d*\.?\d+\s+[-+]?\d*\.?\d+/g);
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
  const matches = wkt.match(/[-+]?\d*\.?\d+\s+[-+]?\d*\.?\d+/g);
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
    preprocessSpatialParams,
    z
      .object({
        table: z.string().optional(),
        tableName: z.string().optional(),
        name: z.string().optional(),
        spatialColumn: z.string().optional(),
        geometryColumn: z.string().optional(),
        column: z.string().optional(),
        columnName: z.string().optional(),
        col: z.string().optional(),
        type: z.unknown().optional(),
        srid: z.unknown().optional(),
        nullable: z.unknown().optional(),
      })
      .transform((data) => ({
        table: data.table ?? data.tableName ?? data.name ?? "",
        column:
          data.spatialColumn ??
          data.geometryColumn ??
          data.column ??
          data.columnName ??
          data.col ??
          "",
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
    preprocessSpatialParams,
    z
      .object({
        table: z.string().optional(),
        tableName: z.string().optional(),
        name: z.string().optional(),
        spatialColumn: z.string().optional(),
        geometryColumn: z.string().optional(),
        column: z.string().optional(),
        columnName: z.string().optional(),
        col: z.string().optional(),
        columns: z.string().optional(),
        indexName: z.unknown().optional(),
        index_name: z.unknown().optional(),
      })
      .transform((data) => ({
        table: data.table ?? data.tableName ?? data.name ?? "",
        column:
          data.spatialColumn ??
          data.geometryColumn ??
          data.column ??
          data.columnName ??
          data.col ??
          data.columns ??
          "",
        indexName:
          typeof data.indexName === "string"
            ? data.indexName
            : typeof data.index_name === "string"
              ? data.index_name
              : undefined,
      })),
  )
  .refine((data) => data.table !== "", { message: "table is required" })
  .refine((data) => data.column !== "", { message: "column is required" });
