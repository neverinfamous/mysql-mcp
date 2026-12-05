import type { MySQLAdapter } from "../../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../../types/index.js";
import {
  IndexRecommendationSchema,
  IndexRecommendationSchemaBase,
  IndexRecommendationOutputSchema,
} from "../../../schemas/index.js";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../../core/error-helpers.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";
import { getAuthContext } from "../../../../../auth/auth-context.js";
import {
  hasResourceScopeRestrictions,
  isTableAllowedByAuthScope,
} from "../../../../../auth/scope-enforcement.js";
import { parseQualifiedTable } from "../../../../../utils/validators.js";
import type { IndexFinding } from "./types.js";
import {
  validateTable,
  bulkFetchDatabaseMetadata,
  getAllUserIndexes,
  detectRedundantIndexes,
  detectMissingFkIndexes,
  detectUnindexedTables,
  analyzeQueriesWithExplain,
  heuristicColumnRecommendations,
} from "./helpers.js";

function buildIndexRecommendationResponse(
  table: string | undefined,
  indexesByTable: Map<
    string,
    { name: string; columns: string[]; unique: boolean; type: string }[]
  >,
  findings: IndexFinding[],
  warnings: string[] = [],
): unknown {
  const existingIndexes = table
    ? Array.from(indexesByTable.values())
        .flat()
        .map((i) => ({
          name: i.name,
          columns: i.columns,
          unique: i.unique,
          type: i.type,
        }))
    : [];

  const legacyRecommendations: { column: string; reason: string }[] = [];
  for (const f of findings) {
    if (f.column != null && f.type === "heuristic") {
      legacyRecommendations.push({ column: f.column, reason: f.rationale });
    }
  }

  let redundant = 0;
  let missingFk = 0;
  let unindexedLarge = 0;
  let composite = 0;
  let heuristic = 0;
  for (const f of findings) {
    if (f.type === "redundant") redundant++;
    else if (f.type === "missing_fk_index") missingFk++;
    else if (f.type === "unindexed_large_table") unindexedLarge++;
    else if (f.type === "composite") composite++;
    else if (f.type === "heuristic") heuristic++;
  }

  const response = {
    success: true,
    data: {
      table,
      existingIndexes,
      findings,
      summary: {
        redundant,
        missingFk,
        unindexedLarge,
        composite,
        heuristic,
        total: findings.length,
      },
      recommendations: legacyRecommendations,
      ...(warnings.length > 0 ? { warnings } : {}),
    },
  };
  return withTokenEstimate(response);
}

function isScopedTableEntryAllowed(
  scopes: string[],
  fallbackDb: string,
  tableName: string,
): boolean {
  const parsed = parseQualifiedTable(tableName);
  return isTableAllowedByAuthScope(
    scopes,
    parsed.schema ?? fallbackDb,
    parsed.table,
  );
}

function filterScopedMap<V>(
  source: Map<string, V>,
  scopes: string[],
  fallbackDb: string,
): Map<string, V> {
  const out = new Map<string, V>();
  for (const [key, val] of source) {
    if (isScopedTableEntryAllowed(scopes, fallbackDb, key)) {
      out.set(key, val);
    }
  }
  return out;
}

async function executeIndexRecommendation(
  adapter: MySQLAdapter,
  params: unknown,
  context: RequestContext,
): Promise<unknown> {
  try {
    const { table, queries, includeRedundant, includeUnindexed } =
      IndexRecommendationSchema.parse(params);

    let singleTableColumns: Map<string, string[]> | undefined;
    if (table) {
      try {
        const colNames = await validateTable(adapter, table);
        singleTableColumns = new Map([[table, colNames]]);
      } catch (err: unknown) {
        return formatHandlerErrorResponse(err);
      }
    }

    const authCtx = getAuthContext();
    const restrictedScopes =
      !table && authCtx !== undefined && hasResourceScopeRestrictions(authCtx.scopes)
        ? authCtx.scopes
        : undefined;
    let restrictedDb = "";
    if (restrictedScopes !== undefined) {
      const dbRes = await adapter.executeReadQuery("SELECT DATABASE() AS db");
      const rawDb = dbRes.rows?.[0]?.["db"];
      restrictedDb = typeof rawDb === "string" ? rawDb : "";
    }

    const bulkMeta = !table ? await bulkFetchDatabaseMetadata(adapter) : null;
    const rawIndexesByTable = bulkMeta
      ? bulkMeta.indexesByTable
      : await getAllUserIndexes(adapter, table);
    const indexesByTable =
      restrictedScopes !== undefined
        ? filterScopedMap(rawIndexesByTable, restrictedScopes, restrictedDb)
        : rawIndexesByTable;
    const scopedColumnsByTable =
      restrictedScopes !== undefined && bulkMeta?.columnsByTable
        ? filterScopedMap(bulkMeta.columnsByTable, restrictedScopes, restrictedDb)
        : (bulkMeta?.columnsByTable ?? singleTableColumns);
    const warnings: string[] = [];
    const findings: IndexFinding[] = [];

    if (includeRedundant !== false) {
      findings.push(...detectRedundantIndexes(indexesByTable));
    }
    const [fkFindings, unindexedFindings, queryOrHeuristicFindings] =
      await Promise.all([
        detectMissingFkIndexes(adapter, indexesByTable, table, warnings),
        includeUnindexed !== false
          ? detectUnindexedTables(adapter, indexesByTable, table, warnings)
          : Promise.resolve([]),
        queries && queries.length > 0
          ? analyzeQueriesWithExplain(adapter, queries, context.progressToken)
          : heuristicColumnRecommendations(
              adapter,
              indexesByTable,
              table,
              warnings,
              scopedColumnsByTable,
            ),
      ]);
    const scopedFk =
      restrictedScopes !== undefined
        ? fkFindings.filter((f) => isScopedTableEntryAllowed(restrictedScopes, restrictedDb, f.table))
        : fkFindings;
    const scopedUnindexed =
      restrictedScopes !== undefined
        ? unindexedFindings.filter((f) => isScopedTableEntryAllowed(restrictedScopes, restrictedDb, f.table))
        : unindexedFindings;
    findings.push(...scopedFk, ...scopedUnindexed, ...queryOrHeuristicFindings);

    return buildIndexRecommendationResponse(table, indexesByTable, findings, warnings);
  } catch (err) {
    return formatHandlerErrorResponse(err);
  }
}

export function createIndexRecommendationTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_index_recommendation",
    title: "MySQL Index Recommendation",
    description:
      "Analyze table and suggest potentially missing indexes based on query patterns. Run an index audit for redundant/duplicate indexes, missing foreign key indexes, and unindexed large tables.",
    group: "optimization",
    inputSchema: IndexRecommendationSchemaBase,
    outputSchema: IndexRecommendationOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, context: RequestContext) =>
      executeIndexRecommendation(adapter, params, context),
  };
}
