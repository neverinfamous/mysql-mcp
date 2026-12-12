/** Target key specification for pre-mutation audit snapshots. */
export interface SnapshotTargetSpec {
  targetKey: string;
  targetKeys?: string[];
  schemaKey?: string;
  schemaKeys?: string[];
}

const TABLE_TARGET_KEYS = ["table", "tableName", "name", "tbl", "table_name"];
const SCHEMA_TARGET_KEYS = [
  "database",
  "schema",
  "databaseName",
  "schemaName",
  "dbName",
  "schema_name",
  "database_name",
];

/**
 * Tools that should receive pre-mutation snapshots, mapped to the
 * argument key that identifies the target object.
 *
 * Tools not in this map are audited but don't trigger snapshots.
 */
export const SNAPSHOT_TOOL_ARGS: Record<string, SnapshotTargetSpec> = {
  // Core group — destructive
  mysql_drop_table: {
    targetKey: "table",
    targetKeys: TABLE_TARGET_KEYS,
    schemaKey: "database",
    schemaKeys: SCHEMA_TARGET_KEYS,
  },

  // Admin group
  mysql_optimize_table: {
    targetKey: "table",
    targetKeys: [...TABLE_TARGET_KEYS, "tables"],
    schemaKey: "database",
    schemaKeys: SCHEMA_TARGET_KEYS,
  },
  mysql_repair_table: {
    targetKey: "table",
    targetKeys: [...TABLE_TARGET_KEYS, "tables"],
    schemaKey: "database",
    schemaKeys: SCHEMA_TARGET_KEYS,
  },

  // Backup group — import overwrites
  mysql_import_data: {
    targetKey: "table",
    targetKeys: TABLE_TARGET_KEYS,
    schemaKey: "database",
    schemaKeys: SCHEMA_TARGET_KEYS,
  },

  // Schema group — destructive
  mysql_drop_schema: {
    targetKey: "schema",
    targetKeys: ["schema", "database", "schemaName", "databaseName", "dbName", "schema_name", "database_name", "name"],
  },
  mysql_drop_view: {
    targetKey: "view",
    targetKeys: ["view", "viewName", "name", "table", "tableName"],
    schemaKey: "schema",
    schemaKeys: SCHEMA_TARGET_KEYS,
  },

  // Partitioning group
  mysql_drop_partition: {
    targetKey: "table",
    targetKeys: TABLE_TARGET_KEYS,
    schemaKey: "database",
    schemaKeys: SCHEMA_TARGET_KEYS,
  },

  // Docstore group
  mysql_doc_drop_collection: {
    targetKey: "collection",
    targetKeys: ["collection", "collectionName", "name", ...TABLE_TARGET_KEYS],
    schemaKey: "database",
    schemaKeys: SCHEMA_TARGET_KEYS,
  },
};

/** File extension for compressed snapshot files */
export const SNAPSHOT_EXT = ".snapshot.json.gz";

/** Legacy uncompressed extension for backward compatibility */
export const SNAPSHOT_EXT_LEGACY = ".snapshot.json";

/** How many data rows to include in snapshot samples */
export const MAX_SAMPLE_ROWS = 100;

/** Default max data size for snapshot data capture (50 MB) */
export const DEFAULT_MAX_DATA_SIZE_BYTES = 50 * 1024 * 1024;
