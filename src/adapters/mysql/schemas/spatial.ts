/**
 * Spatial Schema Barrel
 *
 * Re-exports split spatial schema modules for setup, queries, geometry
 * operations, and output contracts.
 */

export {
  VALID_GEOMETRY_TYPES,
  isValidWKT,
  SpatialColumnSchemaBase,
  SpatialColumnSchema,
  SpatialIndexSchemaBase,
  SpatialIndexSchema,
} from "./spatial/setup.js";

export {
  DistanceSchemaBase,
  DistanceSchema,
  ContainsSchemaBase,
  ContainsSchema,
  WithinSchemaBase,
  WithinSchema,
} from "./spatial/queries.js";

export {
  PointSchemaBase,
  PointSchema,
  PolygonSchemaBase,
  PolygonSchema,
  IntersectionSchemaBase,
  IntersectionSchema,
  BufferSchemaBase,
  BufferSchema,
  TransformSchemaBase,
  TransformSchema,
  GeoJSONSchemaBase,
  GeoJSONSchemaStrict,
  GeoJSONSchema,
} from "./spatial/operations.js";

export {
  SpatialPointOutputSchema,
  SpatialPolygonOutputSchema,
  SpatialCreateColumnOutputSchema,
  SpatialCreateIndexOutputSchema,
  SpatialIntersectionOutputSchema,
  SpatialBufferOutputSchema,
  SpatialTransformOutputSchema,
  SpatialGeoJSONOutputSchema,
  SpatialQueryResultOutputSchema,
} from "./spatial/output.js";
