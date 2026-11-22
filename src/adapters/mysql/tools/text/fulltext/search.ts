import type { MySQLAdapter } from "../../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../../types/index.js";
import { sanitizeFulltextQuery } from "../fulltext-helpers.js";
import {
  FulltextSearchSchema,
  FulltextSearchSchemaBase,
  FulltextSearchOutputSchema,
} from "../../../schemas/index.js";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../../core/error-helpers.js";
import {
  validateIdentifier,
  validateQualifiedIdentifier,
  escapeIdentifier,
  escapeQualifiedTable,
} from "../../../../../utils/validators.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";
import {
  truncateRowValues,
  parseFulltextCursor,
  collectFulltextFacets,
  formatFulltextSearchError,
} from "./helpers.js";

export function createFulltextSearchTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_fulltext_search",
    title: "MySQL FULLTEXT Search",
    description: "Perform FULLTEXT search with relevance ranking.",
    group: "fulltext",
    inputSchema: FulltextSearchSchemaBase,
    outputSchema: FulltextSearchOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = FulltextSearchSchema.parse(params);
        const { table, columns, query, mode, maxLength, limit, includeFacets, cursor } = parsed;

        validateQualifiedIdentifier(table, "table");
        for (const col of columns) {
          validateIdentifier(col, "column");
        }

        const sanitizedQuery = sanitizeFulltextQuery(query);
        if (!sanitizedQuery) {
          return withTokenEstimate({ success: true, data: { rows: [], count: 0 } });
        }

        const offset = parseFulltextCursor(cursor);
        const columnList = columns.map((c) => `\`${escapeIdentifier(c)}\``).join(", ");
        const matchModeModifier =
          mode === "BOOLEAN"
            ? "IN BOOLEAN MODE"
            : mode === "EXPANSION"
              ? "WITH QUERY EXPANSION"
              : "IN NATURAL LANGUAGE MODE";
        const matchClause = `MATCH(${columnList}) AGAINST(? ${matchModeModifier})`;

        let sql = `WITH cte AS (SELECT *, ${matchClause} as relevance FROM ${escapeQualifiedTable(table)} WHERE ${matchClause}) SELECT * FROM cte ORDER BY relevance DESC`;
        const finalLimit = limit !== undefined && limit > 0 ? limit : 5;
        sql += ` LIMIT ${Math.floor(finalLimit)}`;
        if (offset > 0) sql += ` OFFSET ${offset}`;

        try {
          const result = await adapter.executeReadQuery(sql, [sanitizedQuery, sanitizedQuery]);
          const data = truncateRowValues(result.rows ?? [], columns, maxLength ?? 250);
          const nextCursor =
            data.length === finalLimit
              ? Buffer.from(JSON.stringify({ offset: offset + finalLimit })).toString("base64")
              : undefined;

          const facetInfo =
            includeFacets && data.length > 0
              ? await collectFulltextFacets(adapter, table, columns, matchClause, matchModeModifier, sanitizedQuery, data.length)
              : { totalCount: data.length };

          return withTokenEstimate({
            success: true,
            data: {
              rows: data,
              count: includeFacets ? facetInfo.totalCount : data.length,
              ...(nextCursor ? { nextCursor } : {}),
              ...(facetInfo.facets ? { facets: facetInfo.facets } : {}),
              ...(facetInfo.warnings ? { warnings: facetInfo.warnings } : {}),
            },
          });
        } catch (error) {
          return formatFulltextSearchError(error, table, query);
        }
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error);
      }
    },
  };
}
