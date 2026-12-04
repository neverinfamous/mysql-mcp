import { z } from "zod";
import { preprocessSpatialParams } from "../preprocess-utils.js";
import {
  hasValidWgs84WktCoords,
  isValidSrid,
  isValidWKT,
  parseSpatialNumber,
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
    table: z.unknown().optional(),
    tableName: z.string().optional(),
    name: z.string().optional(),
    spatialColumn: z.string().optional(),
    geometryColumn: z.string().optional(),
    column: z.string().optional(),
    col: z.string().optional(),
    point: z.unknown().optional(),
    point1: z.unknown().optional(),
    point2: z.unknown().optional(),
    geometry1: z.unknown().optional(),
    geometry2: z.unknown().optional(),
    longitude: z.unknown().optional(),
    latitude: z.unknown().optional(),
    maxDistance: z.unknown().optional(),
    limit: z.unknown().optional(),
    srid: z.unknown().optional(),
  })
  .transform((data) => {
    let table =
      typeof data.table === "string"
        ? data.table
        : (data.tableName ?? data.name ?? "");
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
    if (isValidWKT(table)) {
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
  .refine(
    (data) => {
      if (data.table) return true;
      if (!data.geometry1 || !data.geometry2) return false;
      const g1 = typeof data.geometry1 === "string" ? data.geometry1 : "";
      const g2 = typeof data.geometry2 === "string" ? data.geometry2 : "";
      if (
        g1.toUpperCase().includes("EMPTY") ||
        g2.toUpperCase().includes("EMPTY")
      ) {
        return false;
      }
      return isValidWKT(g1) && isValidWKT(g2);
    },
    {
      message:
        "geometry1 and geometry2 must be valid WKT strings (e.g. POINT(1 1)). EMPTY geometries are not supported.",
    },
  )
  .refine(
    (data) => {
      if (data.table || data.srid !== 4326) return true;
      return (
        hasValidWgs84WktCoords(data.geometry1) &&
        hasValidWgs84WktCoords(data.geometry2)
      );
    },
    {
      message:
        "longitude must be between -180 and 180, and latitude between -90 and 90 for SRID 4326",
    },
  );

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
    preprocessSpatialParams,
    z
      .object({
        table: z.string().optional(),
        tableName: z.string().optional(),
        name: z.string().optional(),
        spatialColumn: z.string().optional(),
        geometryColumn: z.string().optional(),
        column: z.string().optional(),
        col: z.string().optional(),
        polygon: z.string().optional(),
        wkt: z.string().optional(),
        geometry: z.string().optional(),
        value: z.string().optional(),
        limit: z.unknown().optional(),
        srid: z.unknown().optional(),
      })
      .transform((data) => {
        let table =
          typeof data.table === "string"
            ? data.table
            : (data.tableName ?? data.name ?? "");
        let spatialColumn =
          data.spatialColumn ??
          data.geometryColumn ??
          data.column ??
          data.col ??
          "";
        let polygon =
          data.polygon ?? data.wkt ?? data.geometry ?? data.value ?? "";
        const upperTable = table.trim().toUpperCase();
        if (
          isValidWKT(table) &&
          (upperTable.startsWith("POLYGON") ||
            upperTable.startsWith("MULTIPOLYGON"))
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
    (data) => {
      if (!isValidWKT(data.polygon)) return false;
      const type = data.polygon.trim().toUpperCase();
      return type.startsWith("POLYGON") || type.startsWith("MULTIPOLYGON");
    },
    {
      message:
        "polygon must be a valid POLYGON or MULTIPOLYGON WKT string (e.g. POLYGON((...)))",
    },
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
  .refine(
    (data) =>
      data.srid !== 4326 ||
      !data.polygon ||
      hasValidWgs84WktCoords(data.polygon),
    {
      message:
        "longitude must be between -180 and 180, and latitude between -90 and 90 for SRID 4326",
    },
  );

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
    preprocessSpatialParams,
    z
      .object({
        table: z.string().optional(),
        tableName: z.string().optional(),
        name: z.string().optional(),
        spatialColumn: z.string().optional(),
        geometryColumn: z.string().optional(),
        column: z.string().optional(),
        col: z.string().optional(),
        geometry: z.string().optional(),
        polygon: z.string().optional(),
        wkt: z.string().optional(),
        value: z.string().optional(),
        limit: z.unknown().optional(),
        srid: z.unknown().optional(),
      })
      .transform((data) => {
        let table =
          typeof data.table === "string"
            ? data.table
            : (data.tableName ?? data.name ?? "");
        let spatialColumn =
          data.spatialColumn ??
          data.geometryColumn ??
          data.column ??
          data.col ??
          "";
        let geometry =
          data.geometry ?? data.polygon ?? data.wkt ?? data.value ?? "";
        if (isValidWKT(table)) {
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
  .refine((data) => isValidWKT(data.geometry), {
    message: "geometry must be a valid WKT string (e.g. POINT(1 1))",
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
  .refine(
    (data) =>
      data.srid !== 4326 ||
      !data.geometry ||
      hasValidWgs84WktCoords(data.geometry),
    {
      message:
        "longitude must be between -180 and 180, and latitude between -90 and 90 for SRID 4326",
    },
  );
