import { z } from "zod";
import {
  isValidSrid,
  isValidWKT,
  looksLikeWkt,
  parseSpatialNumber,
  preprocessSpatialFor,
  validateWKT,
} from "./setup.js";
import { toRecord } from "../../../../utils/type-guards.js";

function objectToPointWkt(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (typeof raw !== "object" || raw === null) return "";
  const p = toRecord(raw);
  const lon = parseSpatialNumber(p["longitude"] ?? p["lon"] ?? p["lng"]);
  const lat = parseSpatialNumber(p["latitude"] ?? p["lat"]);
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return "";
  return `POINT(${lon} ${lat})`;
}

export const DistanceSchemaBase = z.object({
  table: z.unknown().optional().describe("Table name"),
  tableName: z.unknown().optional(),
  name: z.unknown().optional(),
  spatialColumn: z.unknown().optional().describe("Spatial column name"),
  geometryColumn: z.unknown().optional(),
  column: z.unknown().optional(),
  col: z.unknown().optional(),
  point1: z.unknown().optional(),
  point2: z.unknown().optional(),
  geometry1: z.unknown().optional(),
  geometry2: z.unknown().optional(),
  longitude: z.unknown().optional(),
  latitude: z.unknown().optional(),
  point: z
    .unknown()
    .optional()
    .describe(
      "Reference point. Can be an object {longitude, latitude} or a WKT string like POINT(lon lat).",
    ),
  maxDistance: z.unknown().optional().describe("Maximum distance in meters"),
  limit: z.unknown().optional().describe("Maximum results (default: 20)"),
  srid: z.unknown().optional().describe("SRID (default: 4326)"),
});

export const DistanceSchema = z
  .object({
    table: z.string().max(1000).optional(),
    tableName: z.string().max(130).optional(),
    name: z.string().max(130).optional(),
    spatialColumn: z.string().max(64).optional(),
    geometryColumn: z.string().max(64).optional(),
    column: z.string().max(64).optional(),
    col: z.string().max(64).optional(),
    point: z.union([z.string().max(100_000), z.record(z.string(), z.unknown())]).optional(),
    point1: z.union([z.string().max(100_000), z.record(z.string(), z.unknown())]).optional(),
    point2: z.union([z.string().max(100_000), z.record(z.string(), z.unknown())]).optional(),
    geometry1: z.string().max(100_000).optional(),
    geometry2: z.string().max(100_000).optional(),
    longitude: z.unknown().optional(),
    latitude: z.unknown().optional(),
    maxDistance: z.unknown().optional(),
    limit: z.unknown().optional(),
    srid: z.unknown().optional(),
  })
  .strict()
  .transform((data) => {
    let table =
      data.table ?? (data.tableName ?? data.name ?? "");
    const spatialColumn =
      data.spatialColumn ??
      data.geometryColumn ??
      data.column ??
      data.col ??
      "";

    let pt1 =
      typeof data.point1 === "string"
        ? data.point1
        : typeof data.geometry1 === "string"
          ? data.geometry1
          : objectToPointWkt(data.point1);
    let pt2 =
      typeof data.point2 === "string"
        ? data.point2
        : typeof data.geometry2 === "string"
          ? data.geometry2
          : objectToPointWkt(data.point2);

    const pointStr = typeof data.point === "string" ? data.point : null;

    // Heal positional args when geometry strings appear in table/spatialColumn slots
    if (looksLikeWkt(table) && isValidWKT(table)) {
      pt1 = table;
      pt2 = pointStr ?? spatialColumn;
      table = "";
    }

    let longitude = parseSpatialNumber(
      toRecord(data.point)["longitude"] ??
        data.longitude,
    );
    let latitude = parseSpatialNumber(
      toRecord(data.point)["latitude"] ??
        data.latitude,
    );

    if (pointStr && !Number.isFinite(longitude)) {
      const match = /POINT\s*\(\s*([-\d.]+)\s+([-\d.]+)\s*\)/i.exec(pointStr);
      if (match) {
        longitude = Number(match[1]);
        latitude = Number(match[2]);
      }
    }

    return {
      table,
      spatialColumn,
      point: { longitude, latitude },
      geometry1: pt1,
      geometry2: pt2,
      maxDistance:
        data.maxDistance !== undefined
          ? parseSpatialNumber(data.maxDistance)
          : undefined,
      limit: data.limit !== undefined ? parseSpatialNumber(data.limit) : 20,
      srid: data.srid !== undefined ? parseSpatialNumber(data.srid) : 4326,
    };
  })
  .refine(
    (data) => {
      if (data.table) {
        return (
          Number.isFinite(data.point.longitude) &&
          Number.isFinite(data.point.latitude)
        );
      }
      return data.geometry1 !== "" && data.geometry2 !== "";
    },
    {
      message:
        "If table is provided, point.longitude and point.latitude must be valid numbers. Otherwise, point1 and point2 (or geometry1 and geometry2) must be provided.",
    },
  )
  .refine(
    (data) =>
      data.maxDistance === undefined ||
      (Number.isFinite(data.maxDistance) && data.maxDistance >= 0),
    { message: "maxDistance must be a valid non-negative number" },
  )
  .refine(
    (data) =>
      !data.table ||
      data.srid !== 4326 ||
      (data.point.latitude >= -90 && data.point.latitude <= 90),
    { message: "latitude must be between -90 and 90 degrees for SRID 4326" },
  )
  .refine(
    (data) =>
      !data.table ||
      data.srid !== 4326 ||
      (data.point.longitude >= -180 && data.point.longitude <= 180),
    { message: "longitude must be between -180 and 180 degrees for SRID 4326" },
  )
  .refine(
    (data) =>
      Number.isFinite(data.limit) &&
      Number.isInteger(data.limit) &&
      data.limit > 0 &&
      data.limit <= 1000,
    { message: "limit must be a positive integer (max 1000)" },
  )
  .refine((data) => isValidSrid(data.srid), {
    message: "srid must be a valid positive integer (0 to 4294967295)",
  })
  .superRefine((data, ctx) => {
    if (data.table) return;
    const g1 = typeof data.geometry1 === "string" ? data.geometry1 : "";
    const g2 = typeof data.geometry2 === "string" ? data.geometry2 : "";
    const checkWgs84 = data.srid === 4326;
    const r1 =
      g1 && !g1.toUpperCase().includes("EMPTY")
        ? validateWKT(g1, checkWgs84)
        : null;
    const r2 =
      g2 && !g2.toUpperCase().includes("EMPTY")
        ? validateWKT(g2, checkWgs84)
        : null;
    if (!r1?.valid || !r2?.valid) {
      ctx.addIssue({
        code: "custom",
        message:
          "geometry1 and geometry2 must be valid WKT strings (e.g. POINT(1 1)). EMPTY geometries are not supported.",
      });
      return;
    }
    if (checkWgs84 && (!r1.validWgs84 || !r2.validWgs84)) {
      ctx.addIssue({
        code: "custom",
        message:
          "longitude must be between -180 and 180, and latitude between -90 and 90 for SRID 4326",
      });
    }
  });

export const ContainsSchemaBase = z.object({
  table: z.unknown().optional().describe("Table name"),
  tableName: z.unknown().optional(),
  name: z.unknown().optional(),
  spatialColumn: z.unknown().optional().describe("Spatial column name"),
  geometryColumn: z.unknown().optional(),
  column: z.unknown().optional(),
  col: z.unknown().optional(),
  polygon: z.unknown().optional().describe("WKT polygon to test containment"),
  wkt: z.unknown().optional(),
  geometry: z.unknown().optional(),
  value: z.unknown().optional(),
  limit: z.unknown().optional().describe("Maximum results (default: 100)"),
  srid: z
    .unknown()
    .optional()
    .describe("SRID of the input geometry (default: 4326 for GPS coordinates)"),
});

export const ContainsSchema = z
  .preprocess(
    preprocessSpatialFor(["table", "spatialColumn", "polygon", "limit", "srid"]),
    z
      .object({
        table: z.string().max(1000).optional(),
        spatialColumn: z.string().max(64).optional(),
        polygon: z.string().max(100_000).optional(),
        limit: z.unknown().optional(),
        srid: z.unknown().optional(),
      })
      .strict()
      .transform((data) => {
        let table = data.table ?? "";
        let spatialColumn = data.spatialColumn ?? "";
        let polygon = data.polygon ?? "";
        const upperTable = table.trim().toUpperCase();
        if (
          (upperTable.startsWith("POLYGON") ||
            upperTable.startsWith("MULTIPOLYGON")) &&
          looksLikeWkt(table)
        ) {
          const actualPolygon = table;
          table = spatialColumn;
          spatialColumn = polygon;
          polygon = actualPolygon;
        }
        return {
          table,
          spatialColumn,
          polygon,
          limit:
            data.limit !== undefined ? parseSpatialNumber(data.limit) : 100,
          srid: data.srid !== undefined ? parseSpatialNumber(data.srid) : 4326,
        };
      }),
  )
  .refine((data) => data.table !== "", { message: "table is required" })
  .refine((data) => data.spatialColumn !== "", {
    message: "column is required",
  })
  .refine((data) => data.polygon.trim() !== "", {
    message: "polygon (WKT) must be a non-empty string",
  })
  .refine(
    (data) =>
      Number.isFinite(data.limit) &&
      Number.isInteger(data.limit) &&
      data.limit > 0 &&
      data.limit <= 1000,
    { message: "limit must be a positive integer (max 1000)" },
  )
  .refine((data) => isValidSrid(data.srid), {
    message: "srid must be a valid positive integer (0 to 4294967295)",
  })
  .superRefine((data, ctx) => {
    const checkWgs84 = data.srid === 4326;
    const wktCheck = validateWKT(data.polygon, checkWgs84);
    const upper = data.polygon.trim().toUpperCase();
    if (!wktCheck.valid || (!upper.startsWith("POLYGON") && !upper.startsWith("MULTIPOLYGON"))) {
      ctx.addIssue({
        code: "custom",
        message:
          "polygon must be a valid POLYGON or MULTIPOLYGON WKT string (e.g. POLYGON((...)))",
      });
      return;
    }
    if (checkWgs84 && data.polygon && !wktCheck.validWgs84) {
      ctx.addIssue({
        code: "custom",
        message:
          "longitude must be between -180 and 180, and latitude between -90 and 90 for SRID 4326",
      });
    }
  });

export const WithinSchemaBase = z.object({
  table: z.unknown().optional().describe("Table name"),
  tableName: z.unknown().optional(),
  name: z.unknown().optional(),
  spatialColumn: z.unknown().optional().describe("Spatial column name"),
  geometryColumn: z.unknown().optional(),
  column: z.unknown().optional(),
  col: z.unknown().optional(),
  geometry: z.unknown().optional().describe("WKT geometry to test within"),
  polygon: z.unknown().optional(),
  wkt: z.unknown().optional(),
  value: z.unknown().optional(),
  limit: z.unknown().optional().describe("Maximum results (default: 100)"),
  srid: z
    .unknown()
    .optional()
    .describe("SRID of the input geometry (default: 4326 for GPS coordinates)"),
});

export const WithinSchema = z
  .preprocess(
    preprocessSpatialFor(["table", "spatialColumn", "geometry", "limit", "srid"]),
    z
      .object({
        table: z.string().max(1000).optional(),
        spatialColumn: z.string().max(64).optional(),
        geometry: z.string().max(100_000).optional(),
        limit: z.unknown().optional(),
        srid: z.unknown().optional(),
      })
      .strict()
      .transform((data) => {
        let table = data.table ?? "";
        let spatialColumn = data.spatialColumn ?? "";
        let geometry = data.geometry ?? "";
        if (looksLikeWkt(table)) {
          const actualGeometry = table;
          table = spatialColumn;
          spatialColumn = geometry;
          geometry = actualGeometry;
        }
        return {
          table,
          spatialColumn,
          geometry,
          limit:
            data.limit !== undefined ? parseSpatialNumber(data.limit) : 100,
          srid: data.srid !== undefined ? parseSpatialNumber(data.srid) : 4326,
        };
      }),
  )
  .refine((data) => data.table !== "", { message: "table is required" })
  .refine((data) => data.spatialColumn !== "", {
    message: "column is required",
  })
  .refine((data) => data.geometry.trim() !== "", {
    message: "geometry (WKT) must be a non-empty string",
  })
  .refine(
    (data) =>
      Number.isFinite(data.limit) &&
      Number.isInteger(data.limit) &&
      data.limit > 0 &&
      data.limit <= 1000,
    { message: "limit must be a positive integer (max 1000)" },
  )
  .refine((data) => isValidSrid(data.srid), {
    message: "srid must be a valid positive integer (0 to 4294967295)",
  })
  .superRefine((data, ctx) => {
    const checkWgs84 = data.srid === 4326;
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
