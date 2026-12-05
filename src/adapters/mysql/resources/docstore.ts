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

async function fetchDocstoreOverview(
  adapter: MySQLAdapter,
): Promise<Record<string, unknown>> {
  const [pluginResult, tablesResult, columnsResult] = await Promise.all([
    adapter.executeReadQuery(
      "SELECT PLUGIN_STATUS FROM information_schema.PLUGINS WHERE PLUGIN_NAME = 'mysqlx'",
    ),
    adapter.executeReadQuery("SHOW TABLE STATUS"),
    adapter.executeReadQuery(
      "SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME IN ('doc', '_id')",
    ),
  ]);

  const tableCols = new Map<string, Set<string>>();
  for (const col of columnsResult.rows ?? []) {
    const tName = col["TABLE_NAME"];
    const cName = col["COLUMN_NAME"];
    const dType =
      typeof col["DATA_TYPE"] === "string"
        ? col["DATA_TYPE"].toLowerCase()
        : "";
    if (typeof tName !== "string" || typeof cName !== "string") continue;
    let cols = tableCols.get(tName);
    if (!cols) {
      cols = new Set<string>();
      tableCols.set(tName, cols);
    }
    if (cName === "doc" && dType.includes("json")) {
      cols.add("doc");
    } else if (cName === "_id") {
      cols.add("_id");
    }
  }

  const collectionsResultRows: Record<string, unknown>[] = [];
  for (const row of tablesResult.rows ?? []) {
    const tableName = row["Name"];
    if (typeof tableName !== "string") continue;
    const cols = tableCols.get(tableName);
    if (cols?.has("doc") && cols.has("_id")) {
      collectionsResultRows.push({
        collection_name: tableName,
        row_count: toFiniteNumber(row["Rows"]) ?? 0,
        size_bytes:
          (toFiniteNumber(row["Data_length"]) ?? 0) +
          (toFiniteNumber(row["Index_length"]) ?? 0),
      });
    }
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
