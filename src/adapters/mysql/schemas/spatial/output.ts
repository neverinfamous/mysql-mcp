import { z } from "zod";
import { BaseOutputSchema } from "../output-schemas.js";

export const SpatialPointOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      wkt: z.string().optional(),
      geoJson: z.record(z.string(), z.unknown()).nullable().optional(),
      srid: z.number().optional(),
      longitude: z.number(),
      latitude: z.number(),
    })
    .loose()
    .optional(),
});

export const SpatialPolygonOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      wkt: z.string().optional(),
      geoJson: z.record(z.string(), z.unknown()).nullable().optional(),
      area: z.number().optional(),
      srid: z.number().optional(),
    })
    .loose()
    .optional(),
});

export const SpatialCreateColumnOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      table: z.string().optional(),
      tableName: z.string().optional(),
      name: z.string().optional(),
      column: z.string(),
      type: z.string(),
      srid: z.number().nullable(),
      nullable: z.boolean(),
    })
    .loose()
    .optional(),
});

export const SpatialCreateIndexOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      table: z.string().optional(),
      tableName: z.string().optional(),
      name: z.string().optional(),
      column: z.string(),
      indexName: z.string(),
    })
    .loose()
    .optional(),
});

export const SpatialIntersectionOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      intersects: z.boolean(),
      intersectionWkt: z.string().optional(),
      intersectionGeoJson: z.record(z.string(), z.unknown()).nullable().optional(),
    })
    .loose()
    .optional(),
});

export const SpatialBufferOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      bufferWkt: z.string().optional(),
      bufferDistance: z.number().optional(),
      segments: z.number().optional(),
      segmentsApplied: z.boolean().optional(),
      srid: z.number().optional(),
    })
    .loose()
    .optional(),
});

export const SpatialTransformOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      originalWkt: z.string().nullable().optional(),
      transformedWkt: z.string().nullable().optional(),
      transformedGeoJson: z.record(z.string(), z.unknown()).nullable().optional(),
      fromSrid: z.number().optional(),
      toSrid: z.number().optional(),
    })
    .loose()
    .optional(),
});

export const SpatialGeoJSONOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      wkt: z.string().nullable().optional(),
      geoJson: z.record(z.string(), z.unknown()).nullable().optional(),
      conversion: z.string().optional(),
    })
    .loose()
    .optional(),
});

export const SpatialQueryResultOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      results: z.array(z.record(z.string(), z.unknown())).optional(),
      count: z.number().optional(),
      referencePoint: z
        .object({
          longitude: z.number().optional(),
          latitude: z.number().optional(),
        })
        .loose()
        .optional(),
      unit: z.string().optional(),
      distance: z.number().optional(),
    })
    .loose()
    .optional(),
});
