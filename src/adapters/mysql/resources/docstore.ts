/**
 * MySQL Resource - Document Store
 */
import type { MySQLAdapter } from "../mysql-adapter/index.js";
import { logger } from "../../../utils/logger.js";
import { toFiniteNumber } from "../../../utils/type-guards.js";
import type {
  ResourceDefinition,
  RequestContext,
} from "../../../types/index.js";

const DOCSTORE_COLLECTIONS_SQL = `
  SELECT
    t.TABLE_NAME AS collection_name,
    t.TABLE_ROWS AS row_count,
    COALESCE(t.DATA_LENGTH, 0) + COALESCE(t.INDEX_LENGTH, 0) AS size_bytes
  FROM information_schema.TABLES t
  INNER JOIN (
    SELECT TABLE_NAME
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND (
        (COLUMN_NAME = 'doc' AND LOWER(DATA_TYPE) LIKE '%json%')
        OR COLUMN_NAME = '_id'
      )
    GROUP BY TABLE_NAME
    HAVING COUNT(DISTINCT COLUMN_NAME) = 2
  ) c ON c.TABLE_NAME = t.TABLE_NAME
  WHERE t.TABLE_SCHEMA = DATABASE()
`;

async function fetchDocstoreOverview(
  adapter: MySQLAdapter,
): Promise<Record<string, unknown>> {
  const [pluginResult, collectionsResult] = await Promise.all([
    adapter.executeReadQuery(
      "SELECT PLUGIN_STATUS FROM information_schema.PLUGINS WHERE PLUGIN_NAME = 'mysqlx'",
    ),
    adapter.executeReadQuery(DOCSTORE_COLLECTIONS_SQL),
  ]);

  const collectionsResultRows: Record<string, unknown>[] = [];
  for (const row of collectionsResult.rows ?? []) {
    const tableName = row["collection_name"];
    if (typeof tableName !== "string") continue;
    collectionsResultRows.push({
      collection_name: tableName,
      row_count: toFiniteNumber(row["row_count"]) ?? 0,
      size_bytes: toFiniteNumber(row["size_bytes"]) ?? 0,
    });
  }

  const pluginRow = pluginResult.rows?.[0];
  const xPluginEnabled = pluginRow?.["PLUGIN_STATUS"] === "ACTIVE";

  return {
    xPluginEnabled,
    collectionCount: collectionsResultRows.length,
    collections: collectionsResultRows,
    note: xPluginEnabled
      ? "X Plugin is active - X Protocol available on port 33060"
      : "X Plugin not active - document store limited to SQL access",
  };
}

export function createDocstoreResource(
  adapter: MySQLAdapter,
): ResourceDefinition {
  return {
    uri: "mysql://docstore",
    name: "Document Store Collections",
    title: "MySQL Document Store",
    description: "X DevAPI document collections in the current database",
    mimeType: "application/json",
    annotations: {
      audience: ["user", "assistant"],
      priority: 0.5,
    },
    handler: async (_uri: string, _context: RequestContext) => {
      try {
        return await fetchDocstoreOverview(adapter);
      } catch (err) {
        logger.warn("Docstore resource query failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        return {
          xPluginEnabled: false,
          collectionCount: 0,
          collections: [],
          error: "Unable to retrieve document store information",
        };
      }
    },
  };
}
