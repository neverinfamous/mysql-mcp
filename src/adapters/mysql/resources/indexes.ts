/**
 * MySQL Resource - Indexes
 *
 * Index usage statistics and recommendations.
 */
import { getString } from "../../../utils/type-guards.js";
import { logger } from "../../../utils/logger.js";
import type { MySQLAdapter } from "../mysql-adapter/index.js";
import type {
  ResourceDefinition,
  RequestContext,
} from "../../../types/index.js";

const INDEX_STATS_SQL = `
  SELECT
    TABLE_NAME as table_name,
    INDEX_NAME as index_name,
    NON_UNIQUE as non_unique,
    SEQ_IN_INDEX as seq_in_index,
    COLUMN_NAME as column_name,
    CARDINALITY as cardinality,
    INDEX_TYPE as index_type
  FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = ?
  ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX
`;

const UNUSED_INDEXES_SQL = `
  SELECT
    object_schema as schema_name,
    object_name as table_name,
    index_name
  FROM performance_schema.table_io_waits_summary_by_index_usage
  WHERE object_schema = ?
    AND index_name IS NOT NULL
    AND index_name != 'PRIMARY'
    AND count_star = 0
`;

const DUPLICATE_INDEXES_SQL = `
  SELECT
    a.TABLE_NAME as table_name,
    a.INDEX_NAME as redundant_index,
    a.COLUMN_NAME as column_name,
    b.INDEX_NAME as dominant_index
  FROM information_schema.STATISTICS a
  JOIN information_schema.STATISTICS b
    ON a.TABLE_SCHEMA = b.TABLE_SCHEMA
    AND a.TABLE_NAME = b.TABLE_NAME
    AND a.COLUMN_NAME = b.COLUMN_NAME
    AND a.SEQ_IN_INDEX = b.SEQ_IN_INDEX
    AND a.INDEX_NAME != b.INDEX_NAME
  WHERE a.TABLE_SCHEMA = ?
    AND a.SEQ_IN_INDEX = 1
    AND (a.INDEX_NAME != 'PRIMARY' AND b.INDEX_NAME != 'PRIMARY')
  GROUP BY a.TABLE_NAME, a.INDEX_NAME, a.COLUMN_NAME, b.INDEX_NAME
`;

async function handleIndexesResource(
  adapter: MySQLAdapter,
): Promise<Record<string, unknown>> {
  const dbResult = await adapter.executeReadQuery("SELECT DATABASE() as db");
  const dbRow = dbResult.rows?.[0];
  const database = dbRow ? getString(dbRow, "db") : "";

  if (!database) {
    return { error: "No database selected" };
  }

  const indexResult = await adapter.executeReadQuery(INDEX_STATS_SQL, [database]);

  let unusedIndexes: unknown[];
  try {
    const unusedResult = await adapter.executeReadQuery(UNUSED_INDEXES_SQL, [database]);
    unusedIndexes = unusedResult.rows ?? [];
  } catch (err) {
    logger.debug("Performance schema unused indexes query failed", { error: String(err) });
    unusedIndexes = [];
  }

  let duplicateIndexes: unknown[];
  try {
    const dupResult = await adapter.executeReadQuery(DUPLICATE_INDEXES_SQL, [database]);
    duplicateIndexes = dupResult.rows ?? [];
  } catch (err) {
    logger.debug("Best-effort duplicate index check failed", { error: String(err) });
    duplicateIndexes = [];
  }

  return {
    database,
    total_indexes: (indexResult.rows ?? []).length,
    indexes: indexResult.rows ?? [],
    unused_indexes: unusedIndexes,
    potential_duplicates: duplicateIndexes,
  };
}

export function createIndexesResource(
  adapter: MySQLAdapter,
): ResourceDefinition {
  return {
    uri: "mysql://indexes",
    name: "Index Statistics",
    title: "MySQL Index Statistics",
    description:
      "Index usage statistics, unused indexes, and duplicate detection",
    mimeType: "application/json",
    annotations: {
      audience: ["user", "assistant"],
      priority: 0.7,
    },
    handler: (_uri: string, _context: RequestContext) =>
      handleIndexesResource(adapter),
  };
}
