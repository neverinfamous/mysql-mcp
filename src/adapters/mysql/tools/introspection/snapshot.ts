/**
 * MySQL Introspection Tools - Schema Snapshot
 *
 * Complete schema snapshot in a single agent-optimized JSON structure.
 * 1 tool total.
 */

import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
  QueryResult,
} from "../../../../types/index.js";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import { checkSchemaExists } from "./helpers.js";
import { getAuthContext } from "../../../../auth/auth-context.js";
import { hasDatabaseScope, hasTableScope } from "../../../../auth/scopes.js";
import { hasResourceScopeRestrictions } from "../../../../auth/scope-enforcement.js";
import {
  SchemaSnapshotSchemaBase,
  SchemaSnapshotSchema,
  SchemaSnapshotOutputSchema,
} from "../../schemas/index.js";
import { READ_ONLY } from "../../../../utils/annotations.js";
import { sanitizeLogValue } from "../../../../utils/log-sanitizer.js";
import { isRecord } from "../../../../utils/type-guards.js";


function cleanValue(obj: unknown): unknown {
  if (Array.isArray(obj)) {
    const mapped = obj.map(cleanValue).filter((v) => v != null && v !== "");
    return mapped.length > 0 ? mapped : undefined;
  }
  if (obj !== null && typeof obj === "object") {
    const res: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v == null || v === "") continue;
      const cleaned = cleanValue(v);
      if (Array.isArray(cleaned) && cleaned.length === 0) continue;
      if (
        typeof cleaned === "object" &&
        cleaned !== null &&
        Object.keys(cleaned).length === 0
      ) {
        continue;
      }
      res[k] = cleaned;
    }
    return res;
  }
  return obj;
}

function filterSnapshotSectionRows(
  res: QueryResult | null,
  predicate: (row: Record<string, unknown>) => boolean,
): QueryResult | null {
  if (res === null) return null;
  return {
    ...res,
    rows: (res.rows ?? []).filter(predicate),
  };
}

function stripNulls(
  rows: Record<string, unknown>[],
): Record<string, unknown>[] {
  return rows.map((r) => {
    const cleaned = cleanValue(r);
    return isRecord(cleaned) ? cleaned : {};
  });
}

type SnapshotTuple = [
  QueryResult | null,
  QueryResult | null,
  QueryResult | null,
  QueryResult | null,
  QueryResult | null,
  QueryResult | null,
];

function querySnapshotSection(
  adapter: MySQLAdapter,
  enabled: boolean,
  sql: string,
  qp: unknown[] | undefined,
): Promise<QueryResult | null> {
  return enabled ? adapter.executeReadQuery(sql, qp) : Promise.resolve(null);
}

async function fetchSnapshotSections(
  adapter: MySQLAdapter,
  includeAll: boolean,
  sections: Set<string>,
  compact: boolean | undefined,
  schemaExclude: string,
  schemaWhere: string,
  limitClause: string,
  qp: unknown[] | undefined,
): Promise<SnapshotTuple> {
  const fetchTables = includeAll || sections.has("tables");
  const rExcl = schemaExclude.replace(/TABLE_SCHEMA/g, "ROUTINE_SCHEMA");
  const rWhere = schemaWhere.replace(/TABLE_SCHEMA/g, "ROUTINE_SCHEMA");
  const tExcl = schemaExclude.replace(/TABLE_SCHEMA/g, "TRIGGER_SCHEMA");
  const tWhere = schemaWhere.replace(/TABLE_SCHEMA/g, "TRIGGER_SCHEMA");
  return Promise.all([
    querySnapshotSection(adapter, fetchTables, `SELECT TABLE_SCHEMA AS schema_name, TABLE_NAME AS name, TABLE_TYPE AS type, TABLE_COMMENT AS comment, TABLE_ROWS AS row_count, (DATA_LENGTH + INDEX_LENGTH) AS size_bytes FROM information_schema.TABLES WHERE TABLE_TYPE = 'BASE TABLE' ${schemaExclude} ${schemaWhere} ORDER BY TABLE_SCHEMA, TABLE_NAME ${limitClause}`, qp),
    querySnapshotSection(adapter, includeAll || sections.has("views"), `SELECT TABLE_SCHEMA AS schema_name, TABLE_NAME AS name, 'view' AS type, ${compact ? "NULL" : "VIEW_DEFINITION"} AS definition FROM information_schema.VIEWS WHERE 1=1 ${schemaExclude} ${schemaWhere} ORDER BY TABLE_SCHEMA, TABLE_NAME ${limitClause}`, qp),
    querySnapshotSection(adapter, includeAll || sections.has("indexes"), `SELECT INDEX_NAME AS name, TABLE_NAME AS table_name, TABLE_SCHEMA AS schema_name, INDEX_TYPE AS type, IF(NON_UNIQUE=0, 1, 0) AS is_unique FROM information_schema.STATISTICS WHERE 1=1 ${schemaExclude} ${schemaWhere} GROUP BY TABLE_SCHEMA, TABLE_NAME, INDEX_NAME, INDEX_TYPE, NON_UNIQUE ORDER BY TABLE_SCHEMA, TABLE_NAME, INDEX_NAME ${limitClause}`, qp),
    querySnapshotSection(adapter, includeAll || sections.has("constraints"), `SELECT CONSTRAINT_NAME AS name, TABLE_NAME AS table_name, TABLE_SCHEMA AS schema_name, CONSTRAINT_TYPE AS type FROM information_schema.TABLE_CONSTRAINTS WHERE 1=1 ${schemaExclude} ${schemaWhere} ORDER BY TABLE_SCHEMA, TABLE_NAME, CONSTRAINT_NAME ${limitClause}`, qp),
    querySnapshotSection(adapter, includeAll || sections.has("functions"), `SELECT ROUTINE_SCHEMA AS schema_name, ROUTINE_NAME AS name, ROUTINE_TYPE AS type, DATA_TYPE AS return_type, SQL_DATA_ACCESS AS volatility, ${compact ? "NULL" : "ROUTINE_DEFINITION"} AS definition FROM information_schema.ROUTINES WHERE 1=1 ${rExcl} ${rWhere} ORDER BY ROUTINE_SCHEMA, ROUTINE_NAME ${limitClause}`, qp),
    querySnapshotSection(adapter, includeAll || sections.has("triggers"), `SELECT TRIGGER_NAME AS name, EVENT_OBJECT_TABLE AS table_name, TRIGGER_SCHEMA AS schema_name, ACTION_TIMING AS timing, EVENT_MANIPULATION AS events, ${compact ? "NULL" : "ACTION_STATEMENT"} AS definition FROM information_schema.TRIGGERS WHERE 1=1 ${tExcl} ${tWhere} ORDER BY TRIGGER_SCHEMA, EVENT_OBJECT_TABLE, TRIGGER_NAME ${limitClause}`, qp),
  ]);
}

const COLUMN_FETCH_BATCH_SIZE = 250;

async function fetchTableColumns(
  adapter: MySQLAdapter,
  tableRows: Record<string, unknown>[],
): Promise<QueryResult[]> {
  const pairs: [string, string][] = [];
  for (const row of tableRows) {
    const schemaName = row["schema_name"];
    const tableName = row["name"];
    if (typeof schemaName === "string" && typeof tableName === "string") {
      pairs.push([schemaName, tableName]);
    }
  }
  if (pairs.length === 0) return [];
  const batches: Promise<QueryResult>[] = [];
  for (let i = 0; i < pairs.length; i += COLUMN_FETCH_BATCH_SIZE) {
    const chunk = pairs.slice(i, i + COLUMN_FETCH_BATCH_SIZE);
    const placeholders: string[] = [];
    const params: string[] = [];
    for (const [s, t] of chunk) {
      placeholders.push("(?, ?)");
      params.push(s, t);
    }
    batches.push(
      adapter.executeReadQuery(
        `SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY FROM information_schema.COLUMNS WHERE (TABLE_SCHEMA, TABLE_NAME) IN (${placeholders.join(", ")}) ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION`,
        params,
      ),
    );
  }
  return Promise.all(batches);
}

function attachTableColumns(
  tableRows: Record<string, unknown>[],
  colsResults: QueryResult[],
): void {
  if (colsResults.length === 0) return;
  const columnsMap = new Map<string, Record<string, unknown>[]>();

  for (const colsResult of colsResults) {
    for (const row of colsResult.rows ?? []) {
      const key = `${typeof row["TABLE_SCHEMA"] === "string" ? row["TABLE_SCHEMA"] : ""}.${typeof row["TABLE_NAME"] === "string" ? row["TABLE_NAME"] : ""}`;
      let list = columnsMap.get(key);
      if (!list) {
        list = [];
        columnsMap.set(key, list);
      }
      list.push({
        name: row["COLUMN_NAME"],
        type: row["COLUMN_TYPE"],
        nullable: row["IS_NULLABLE"] === "YES" ? true : undefined,
        default: row["COLUMN_DEFAULT"],
        primaryKey: row["COLUMN_KEY"] === "PRI" ? true : undefined,
      });
    }
  }

  for (const row of tableRows) {
    const key = `${typeof row["schema_name"] === "string" ? row["schema_name"] : ""}.${typeof row["name"] === "string" ? row["name"] : ""}`;
    const cols = columnsMap.get(key);
    if (cols) {
      row["columns"] = cols;
    }
  }
}

function assembleSnapshotData(
  sectionResults: SnapshotTuple,
  limit: number,
): Record<string, unknown> {
  const snapshot: Record<string, unknown> = {};
  const stats = { tables: 0, views: 0, indexes: 0, constraints: 0, functions: 0, triggers: 0 };
  const sectionPairs = [
    ["tables", sectionResults[0]],
    ["views", sectionResults[1]],
    ["indexes", sectionResults[2]],
    ["constraints", sectionResults[3]],
    ["functions", sectionResults[4]],
    ["triggers", sectionResults[5]],
  ] as const;

  for (const [key, res] of sectionPairs) {
    if (res !== null) {
      if (res.rows && res.rows.length > 0) snapshot[key] = sanitizeLogValue(stripNulls(res.rows));
      stats[key] = res.rows?.length ?? 0;
    }
  }

  const finalStats = Object.fromEntries(
    Object.entries(stats).filter(([, v]) => v > 0),
  );

  const finalHint =
    stats.tables >= limit || stats.views >= limit || stats.indexes >= limit || stats.constraints >= limit
      ? `Result truncated to ${String(limit)} objects per section. Use more specific schema filters or request fewer sections.`
      : undefined;

  return {
    ...snapshot,
    ...(Object.keys(finalStats).length > 0 ? { stats: finalStats } : {}),
    ...(finalHint ? { hint: finalHint } : {}),
    generatedAt: new Date().toISOString(),
  };
}

async function executeSchemaSnapshot(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = SchemaSnapshotSchema.parse(params);
    await checkSchemaExists(adapter, parsed.schema);

    const includeAll = !parsed.sections || parsed.sections.length === 0;
    const sections = new Set(parsed.sections ?? []);
    const schemaExclude = parsed.includeSystem
      ? ""
      : "AND TABLE_SCHEMA NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')";
    const schemaParams: unknown[] = parsed.schema ? [parsed.schema] : [];
    const schemaWhere = parsed.schema ? "AND TABLE_SCHEMA = ?" : "";
    const limit = Math.min(Math.max(parsed.limit ?? 100, 1), 500);
    const limitClause = `LIMIT ${String(limit)}`;
    const qp = schemaParams.length > 0 ? schemaParams : undefined;

    const sectionResults = await fetchSnapshotSections(
      adapter,
      includeAll,
      sections,
      parsed.compact,
      schemaExclude,
      schemaWhere,
      limitClause,
      qp,
    );

    const authCtx = getAuthContext();
    const scopes = authCtx?.scopes;
    const strField = (r: Record<string, unknown>, k: string): string => {
      const v = r[k];
      return typeof v === "string" ? v : "";
    };
    const filteredSectionResults: SnapshotTuple =
      scopes !== undefined && hasResourceScopeRestrictions(scopes)
        ? [
            filterSnapshotSectionRows(sectionResults[0], (r) =>
              hasTableScope(scopes, strField(r, "schema_name"), strField(r, "name")),
            ),
            filterSnapshotSectionRows(sectionResults[1], (r) =>
              hasTableScope(scopes, strField(r, "schema_name"), strField(r, "name")),
            ),
            filterSnapshotSectionRows(sectionResults[2], (r) =>
              hasTableScope(scopes, strField(r, "schema_name"), strField(r, "table_name")),
            ),
            filterSnapshotSectionRows(sectionResults[3], (r) =>
              hasTableScope(scopes, strField(r, "schema_name"), strField(r, "table_name")),
            ),
            filterSnapshotSectionRows(sectionResults[4], (r) =>
              hasDatabaseScope(scopes, strField(r, "schema_name")),
            ),
            filterSnapshotSectionRows(sectionResults[5], (r) =>
              hasTableScope(scopes, strField(r, "schema_name"), strField(r, "table_name")),
            ),
          ]
        : sectionResults;

    const tablesResult = filteredSectionResults[0];
    if (!parsed.compact && tablesResult?.rows && tablesResult.rows.length > 0) {
      const colsResults = await fetchTableColumns(adapter, tablesResult.rows);
      attachTableColumns(tablesResult.rows, colsResults);
    }

    const data = assembleSnapshotData(filteredSectionResults, limit);
    return withTokenEstimate({ success: true, data });
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error);
  }
}

export function createSchemaSnapshotTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_schema_snapshot",
    title: "Schema Snapshot",
    description:
      "Get a complete schema snapshot in a single agent-optimized JSON structure. Includes tables, columns, constraints, indexes, views, routines, and triggers.",
    group: "introspection",
    inputSchema: SchemaSnapshotSchemaBase,
    outputSchema: SchemaSnapshotOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) =>
      executeSchemaSnapshot(adapter, params),
  };
}
