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

const WKT_PAIR_GLOBAL_RE =
  /(?<![\w.])[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?\s+[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?(?![\w.])/g;

function checkWktCoordValidity(content: string, validateWgs84: boolean): {
  pairCount: number;
  allWgs84Valid: boolean;
} {
  WKT_PAIR_GLOBAL_RE.lastIndex = 0;
  let pairCount = 0;
  let allWgs84Valid = true;
  let match = WKT_PAIR_GLOBAL_RE.exec(content);
  while (match !== null) {
    pairCount++;
    if (validateWgs84) {
      const [lonStr, latStr] = match[0].split(/\s+/);
      const lon = Number(lonStr);
      const lat = Number(latStr);
      if (
        !Number.isFinite(lon) ||
        lon < -180 ||
        lon > 180 ||
        !Number.isFinite(lat) ||
        lat < -90 ||
        lat > 90
      ) {
        allWgs84Valid = false;
      }
    }
    match = WKT_PAIR_GLOBAL_RE.exec(content);
  }
  return { pairCount, allWgs84Valid };
}

const MAX_WKT_VALIDATION_CACHE = 32;
const MAX_CACHED_WKT_LEN = 4096;
const wktValidationCache = new Map<
  string,
  { valid: boolean; validWgs84: boolean }
>();

function cacheWktValidation(
  key: string,
  result: { valid: boolean; validWgs84: boolean },
): { valid: boolean; validWgs84: boolean } {
  if (wktValidationCache.size >= MAX_WKT_VALIDATION_CACHE) {
    const oldest = wktValidationCache.keys().next().value;
    if (oldest !== undefined) wktValidationCache.delete(oldest);
  }
  wktValidationCache.set(key, result);
  return result;
}

function validateWktPolygonRings(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) {
    return false;
  }
  const rings = content.split(/\)\s*,\s*\(/);
  for (let ring of rings) {
    ring = ring.replace(/[()]/g, "").trim();
    const points = ring.split(",").map((p) => p.trim());
    if (points.length < 4 || points[0] !== points[points.length - 1]) {
      return false;
    }
  }
  return true;
}

export function validateWKT(wkt: string, validateWgs84 = false): {
  valid: boolean;
  validWgs84: boolean;
} {
  if (!wkt || typeof wkt !== "string") return { valid: false, validWgs84: false };
  const canCache = wkt.length <= MAX_CACHED_WKT_LEN;
  const cacheKey = canCache ? `${validateWgs84 ? "1" : "0"}:${wkt}` : "";
  if (canCache) {
    const cached = wktValidationCache.get(cacheKey);
    if (cached !== undefined) {
      wktValidationCache.delete(cacheKey);
      wktValidationCache.set(cacheKey, cached);
      return cached;
    }
  }
  const t = wkt.trim().toUpperCase();
  if (t.includes("EMPTY")) {
    const res = { valid: false, validWgs84: false };
    return canCache ? cacheWktValidation(cacheKey, res) : res;
  }

  const match = /^([A-Z]+)\s*\((.*)\)$/.exec(t);
  if (!match?.[1] || match[2] === undefined) {
    const res = { valid: false, validWgs84: false };
    return canCache ? cacheWktValidation(cacheKey, res) : res;
  }

  const type = match[1];
  const content = match[2];
  if (!VALID_GEOMETRY_TYPES.has(type) || !/^[-\d.,\s()A-Za-z]*$/.test(content)) {
    const res = { valid: false, validWgs84: false };
    return canCache ? cacheWktValidation(cacheKey, res) : res;
  }

  if (type === "POINT") {
    const trimmedContent = content.trim();
    const ok = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?\s+[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(
      trimmedContent,
    );
    if (!ok) {
      const res = { valid: false, validWgs84: false };
      return canCache ? cacheWktValidation(cacheKey, res) : res;
    }
    if (!validateWgs84) {
      const res = { valid: true, validWgs84: true };
      return canCache ? cacheWktValidation(cacheKey, res) : res;
    }
    const { allWgs84Valid } = checkWktCoordValidity(trimmedContent, true);
    const res = { valid: true, validWgs84: allWgs84Valid };
    return canCache ? cacheWktValidation(cacheKey, res) : res;
  }

  const { pairCount, allWgs84Valid } = checkWktCoordValidity(content, validateWgs84);
  if (pairCount === 0 || (type === "LINESTRING" && pairCount < 2)) {
    const res = { valid: false, validWgs84: false };
    return canCache ? cacheWktValidation(cacheKey, res) : res;
  }
  if ((type === "POLYGON" || type === "MULTIPOLYGON") && (pairCount < 4 || !validateWktPolygonRings(content))) {
    const res = { valid: false, validWgs84: false };
    return canCache ? cacheWktValidation(cacheKey, res) : res;
  }
  const res = { valid: true, validWgs84: allWgs84Valid };
  return canCache ? cacheWktValidation(cacheKey, res) : res;
}

export function looksLikeWkt(val: string): boolean {
  const trimmed = val.trimStart();
  const parenIdx = trimmed.indexOf("(");
  if (parenIdx <= 0) return false;
  return VALID_GEOMETRY_TYPES.has(trimmed.slice(0, parenIdx).trimEnd().toUpperCase());
}

export function isValidWKT(wkt: string): boolean {
  return validateWKT(wkt, false).valid;
}

export function hasValidWgs84WktCoords(wkt: string): boolean {
  return checkWktCoordValidity(wkt, true).allWgs84Valid;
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
