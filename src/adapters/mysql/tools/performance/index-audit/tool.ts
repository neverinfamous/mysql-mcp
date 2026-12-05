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
import { formatHandlerErrorResponse } from "../../core/error-helpers.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";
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
  const tokenEstimate = Math.ceil(
    Buffer.byteLength(JSON.stringify(response), "utf8") / 4,
  );
  return { ...response, metrics: { tokenEstimate } };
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

    const bulkMeta = !table ? await bulkFetchDatabaseMetadata(adapter) : null;
    const indexesByTable = bulkMeta
      ? bulkMeta.indexesByTable
      : await getAllUserIndexes(adapter, table);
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
              bulkMeta?.columnsByTable ?? singleTableColumns,
            ),
      ]);
    findings.push(...fkFindings, ...unindexedFindings, ...queryOrHeuristicFindings);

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
