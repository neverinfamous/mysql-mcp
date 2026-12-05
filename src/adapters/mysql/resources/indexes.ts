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

const INDEX_NAME_COLLATOR = new Intl.Collator("en");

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
  WHERE TABLE_SCHEMA = DATABASE()
  ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX
`;

const UNUSED_INDEXES_SQL = `
  SELECT
    object_schema as schema_name,
    object_name as table_name,
    index_name
  FROM performance_schema.table_io_waits_summary_by_index_usage
  WHERE object_schema = DATABASE()
    AND index_name IS NOT NULL
    AND index_name != 'PRIMARY'
    AND count_star = 0
`;

function detectPotentialDuplicates(
  indexRows: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
  const indexColCounts = new Map<string, number>();
  const leadingGroups = new Map<string, { indexName: string; tableName: string; columnName: string }[]>();

  for (const row of indexRows) {
    const tableName = getString(row, "table_name");
    const indexName = getString(row, "index_name");
    const columnName = getString(row, "column_name");
    if (!tableName || !indexName || indexName === "PRIMARY") continue;

    const fullKey = `${tableName}\0${indexName}`;
    indexColCounts.set(fullKey, (indexColCounts.get(fullKey) ?? 0) + 1);

    if (Number(row["seq_in_index"]) === 1 && columnName) {
      const leadKey = `${tableName}\0${columnName}`;
      let list = leadingGroups.get(leadKey);
      if (!list) {
        list = [];
        leadingGroups.set(leadKey, list);
      }
      if (!list.some((item) => item.indexName === indexName)) {
        list.push({ indexName, tableName, columnName });
      }
    }
  }

  const duplicates: Record<string, unknown>[] = [];
  for (const group of leadingGroups.values()) {
    if (group.length < 2) continue;
    group.sort(
      (a, b) =>
        (indexColCounts.get(`${b.tableName}\0${b.indexName}`) ?? 0) -
          (indexColCounts.get(`${a.tableName}\0${a.indexName}`) ?? 0) ||
        INDEX_NAME_COLLATOR.compare(a.indexName, b.indexName),
    );
    const dominant = group[0];
    if (!dominant) continue;
    for (let i = 1; i < group.length; i++) {
      const redundant = group[i];
      if (!redundant) continue;
      duplicates.push({
        table_name: redundant.tableName,
        redundant_index: redundant.indexName,
        column_name: redundant.columnName,
        dominant_index: dominant.indexName,
      });
    }
  }
  return duplicates;
}

async function handleIndexesResource(
  adapter: MySQLAdapter,
): Promise<Record<string, unknown>> {
  const [dbResult, indexResult, unusedIndexes] = await Promise.all([
    adapter.executeReadQuery("SELECT DATABASE() as db"),
    adapter.executeReadQuery(INDEX_STATS_SQL),
    adapter.executeReadQuery(UNUSED_INDEXES_SQL).then(
      (res) => res.rows ?? [],
      (err: unknown) => {
        logger.debug("Performance schema unused indexes query failed", {
          error: String(err),
        });
        return [] as Record<string, unknown>[];
      },
    ),
  ]);

  const dbRow = dbResult.rows?.[0];
  const database = dbRow ? getString(dbRow, "db") : "";

  if (!database) {
    return { error: "No database selected" };
  }

  const indexRows = indexResult.rows ?? [];
  const duplicateIndexes = detectPotentialDuplicates(indexRows);

  return {
    database,
    total_indexes: indexRows.length,
    indexes: indexRows,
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
