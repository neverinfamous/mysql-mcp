import { z } from "zod";
import {
  isValidSrid,
  parseSpatialNumber,
  preprocessSpatialFor,
  validateWKT,
} from "./setup.js";
import { toRecord } from "../../../../utils/type-guards.js";
import { safePreprocessJsonParse } from "../preprocess/core.js";

type RingValidationError = "invalid_ring" | "invalid_wgs84" | null;

function validatePolygonRings(
  coords: number[][][],
  checkWgs84: boolean,
): RingValidationError {
  if (coords.length === 0) return "invalid_ring";
  let hasWgs84Violation = false;
  for (const ring of coords) {
    if (ring.length < 4) return "invalid_ring";
    const first = ring[0];
    const last = ring[ring.length - 1];
    if (!first || !last || first[0] !== last[0] || first[1] !== last[1]) {
      return "invalid_ring";
    }
    if (checkWgs84 && !hasWgs84Violation) {
      for (const point of ring) {
        const lon = point[0];
        const lat = point[1];
        if (
          (lon !== undefined && (lon < -180 || lon > 180)) ||
          (lat !== undefined && (lat < -90 || lat > 90))
        ) {
          hasWgs84Violation = true;
          break;
        }
      }
    }
  }
  return hasWgs84Violation ? "invalid_wgs84" : null;
}

function validatePolygonWktString(
  wktRaw: string,
  checkWgs84: boolean,
): RingValidationError {
  const wkt = wktRaw.trim().toUpperCase();
  if (!wkt.startsWith("POLYGON")) return "invalid_ring";
  const checked = validateWKT(wktRaw, checkWgs84);
  if (!checked.valid) return "invalid_ring";
  return checkWgs84 && !checked.validWgs84 ? "invalid_wgs84" : null;
}

function coercePolygonCoordStrings(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  let modified = false;
  const outRings = new Array<unknown>(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const ring: unknown = raw[i];
    if (!Array.isArray(ring)) {
      outRings[i] = ring;
      continue;
    }
    let ringModified = false;
    const outPts = new Array<unknown>(ring.length);
    for (let j = 0; j < ring.length; j++) {
      const pt: unknown = ring[j];
      if (!Array.isArray(pt)) {
        outPts[j] = pt;
        continue;
      }
      let ptModified = false;
      const outNums = new Array<unknown>(pt.length);
      for (let k = 0; k < pt.length; k++) {
        const val: unknown = pt[k];
        if (typeof val === "string") {
          outNums[k] = parseSpatialNumber(val);
          ptModified = true;
        } else {
          outNums[k] = val;
        }
      }
      outPts[j] = ptModified ? outNums : pt;
      if (ptModified) ringModified = true;
    }
    outRings[i] = ringModified ? outPts : ring;
    if (ringModified) modified = true;
  }
  return modified ? outRings : raw;
}

export const PointSchemaBase = z.object({
  longitude: z.unknown().optional().describe("Longitude coordinate"),
  lon: z.unknown().optional(),
  lng: z.unknown().optional(),
  latitude: z.unknown().optional().describe("Latitude coordinate"),
  lat: z.unknown().optional(),
  point: z
    .unknown()
    .optional()
    .describe("WKT POINT string or coordinate array"),
  wkt: z.unknown().optional(),
  coordinates: z.unknown().optional(),
  srid: z.unknown().optional().describe("SRID (default: 4326)"),
});

export const PointSchema = z
  .preprocess(
    (val: unknown) => {
      if (typeof val !== "object" || val === null) return val ?? {};
      const data = { ...toRecord(val) };

      let lon = data["longitude"];
      let lat = data["latitude"];
      if (lon === undefined || lon === null || lon === "") {
        lon =
          data["lon"] !== undefined && data["lon"] !== null && data["lon"] !== ""
            ? data["lon"]
            : data["lng"];
      }
      if (lat === undefined || lat === null || lat === "") {
        lat = data["lat"];
      }

      const pt = data["point"] ?? data["wkt"];
      if ((lon === undefined || lat === undefined) && typeof pt === "string") {
        const match = /POINT\s*\(\s*([-\d.]+)\s+([-\d.]+)\s*\)/i.exec(pt);
        if (match) {
          lon = Number(match[1]);
          lat = Number(match[2]);
        }
      }
      const coords = data["coordinates"] ?? data["point"];
      if (
        (lon === undefined || lat === undefined) &&
        Array.isArray(coords) &&
        coords.length >= 2
      ) {
        lon = parseSpatialNumber(coords[0]);
        lat = parseSpatialNumber(coords[1]);
      }
      for (const alias of ["lon", "lng", "lat", "point", "wkt", "coordinates"]) {
        Reflect.deleteProperty(data, alias);
      }
      if (lon !== undefined) data["longitude"] = lon;
      if (lat !== undefined) data["latitude"] = lat;
      return data;
    },
    z.object({
      longitude: z.unknown().optional(),
      latitude: z.unknown().optional(),
      srid: z.unknown().optional(),
    }).strict(),
  )
  .transform((data) => ({
    longitude: parseSpatialNumber(data.longitude),
    latitude: parseSpatialNumber(data.latitude),
    srid: data.srid !== undefined ? parseSpatialNumber(data.srid) : 4326,
  }))
  .refine(
    (data) => Number.isFinite(data.longitude) && Number.isFinite(data.latitude),
    { error: "longitude and latitude must be valid numbers" },
  )
  .refine(
    (data) =>
      data.srid !== 4326 || (data.latitude >= -90 && data.latitude <= 90),
    { error: "latitude must be between -90 and 90 degrees for SRID 4326" },
  )
  .refine(
    (data) =>
      data.srid !== 4326 || (data.longitude >= -180 && data.longitude <= 180),
    { error: "longitude must be between -180 and 180 degrees for SRID 4326" },
  )
  .refine((data) => isValidSrid(data.srid), {
    error: "srid must be a valid positive integer (0 to 4294967295)",
  });

export const PolygonSchemaBase = z.object({
  coordinates: z
    .unknown()
    .optional()
    .describe(
      "Polygon coordinates as array of rings, each ring is array of [lon, lat] pairs. Note: Pass coordinates, not points or coords.",
    ),
  points: z.unknown().optional(),
  coords: z.unknown().optional(),
  polygon: z.unknown().optional().describe("Polygon WKT"),
  geometry: z.unknown().optional(),
  wkt: z.unknown().optional(),
  srid: z.unknown().optional().describe("SRID (default: 4326)"),
});

export const PolygonSchema = z
  .preprocess(
    (val: unknown) => {
      if (typeof val !== "object" || val === null) return val;
      const data = toRecord(val);
      const poly = data["polygon"] ?? data["wkt"] ?? data["geometry"];
      let coords = data["coordinates"] ?? data["coords"] ?? data["points"];

      if (
        typeof data["table"] === "string" &&
        data["table"].trim().toUpperCase().startsWith("POLYGON") &&
        validateWKT(data["table"], false).valid
      ) {
        coords = data["table"];
      } else if (Array.isArray(data["table"])) {
        coords = data["table"];
      }

      if (typeof coords === "string") {
        const trimmed = coords.trim();
        if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
          try {
            const parsed: unknown = safePreprocessJsonParse(trimmed);
            if (Array.isArray(parsed)) coords = parsed;
          } catch {
            // Keep raw string for WKT / Zod string validation
          }
        }
      }

      if (
        Array.isArray(coords) &&
        coords.length > 0 &&
        Array.isArray(coords[0])
      ) {
        const firstElement: unknown = coords[0];
        if (Array.isArray(firstElement) && firstElement.length > 0) {
          const firstPoint: unknown = firstElement[0];
          if (
            typeof firstPoint === "number" ||
            typeof firstPoint === "string" ||
            Number.isFinite(parseSpatialNumber(firstPoint))
          ) {
            coords = [coords];
          }
        }
        coords = coercePolygonCoordStrings(coords);
      }
      const out = { ...data };
      for (const alias of ["wkt", "geometry", "coords", "points", "table"]) {
        Reflect.deleteProperty(out, alias);
      }
      if (coords !== undefined) out["coordinates"] = coords;
      if (poly !== undefined) out["polygon"] = poly;
      return out;
    },
    z.object({
      coordinates: z
        .union([
          z.array(z.array(z.array(z.number()).min(2).max(2)).max(10_000)).max(100),
          z.string().max(100_000),
        ])
        .optional(),
      polygon: z.string().max(100_000).optional(),
      srid: z
        .unknown()
        .optional()
        .transform((v) => (v !== undefined ? parseSpatialNumber(v) : 4326)),
    }).strict(),
  )
  .transform((data) => {
    let polygonWkt = data.polygon;
    let coords = data.coordinates;
    if (!polygonWkt && typeof coords === "string") {
      polygonWkt = coords;
      coords = undefined;
    }
    return {
      ...(Array.isArray(coords) ? { coordinates: coords } : {}),
      ...(polygonWkt !== undefined ? { polygon: polygonWkt } : {}),
      srid: data.srid,
    };
  })
  .refine((data) => data.coordinates ?? data.polygon, {
    error: "Either coordinates or polygon WKT must be provided",
  })
  .superRefine((data, ctx) => {
    const checkWgs84 = data.srid === 4326;
    let err: RingValidationError = null;
    if (Array.isArray(data.coordinates)) {
      err = validatePolygonRings(data.coordinates, checkWgs84);
    } else if (data.polygon) {
      err = validatePolygonWktString(data.polygon, checkWgs84);
    }
    if (err === "invalid_ring") {
      ctx.addIssue({
        code: "custom",
        message:
          "polygon WKT or coordinates must contain closed rings with at least 4 points each",
      });
    } else if (err === "invalid_wgs84") {
      ctx.addIssue({
        code: "custom",
        message:
          "longitude must be between -180 and 180, and latitude between -90 and 90 for SRID 4326",
      });
    }
  })
  .refine((data) => isValidSrid(data.srid), {
    error: "srid must be a valid positive integer (0 to 4294967295)",
  });

export const IntersectionSchemaBase = z.object({
  geometry1: z.unknown().optional().describe("First WKT geometry"),
  geometry2: z.unknown().optional().describe("Second WKT geometry"),
  geomColumn1: z.unknown().optional(),
  geomColumn2: z.unknown().optional(),
  "0": z.unknown().optional(),
  "1": z.unknown().optional(),
  srid: z.unknown().optional().describe("SRID (default: 0)"),
});

export const IntersectionSchema = z
  .preprocess(
    preprocessSpatialFor(["geometry1", "geometry2", "srid"]),
    z
      .object({
        geometry1: z.string().max(100_000),
        geometry2: z.string().max(100_000),
        srid: z.unknown().optional(),
      })
      .strict()
      .transform((data) => ({
        geometry1: data.geometry1,
        geometry2: data.geometry2,
        srid: data.srid !== undefined ? parseSpatialNumber(data.srid) : 0,
      })),
  )
  .refine((data) => isValidSrid(data.srid), {
    error: "srid must be a valid positive integer (0 to 4294967295)",
  })
  .superRefine((data, ctx) => {
    const hasEmpty =
      data.geometry1.toUpperCase().includes("EMPTY") ||
      data.geometry2.toUpperCase().includes("EMPTY");
    const checkWgs84 = data.srid === 4326;
    const c1 = hasEmpty ? null : validateWKT(data.geometry1, checkWgs84);
    const c2 = hasEmpty ? null : validateWKT(data.geometry2, checkWgs84);
    if (c1 === null || c2 === null || !c1.valid || !c2.valid) {
      ctx.addIssue({
        code: "custom",
        message:
          "both geometries must be valid WKT strings (e.g. POINT(1 1)). EMPTY geometries are not supported.",
      });
      return;
    }
    if (checkWgs84 && (!c1.validWgs84 || !c2.validWgs84)) {
      ctx.addIssue({
        code: "custom",
        message:
          "longitude must be between -180 and 180, and latitude between -90 and 90 for SRID 4326",
      });
    }
  });
