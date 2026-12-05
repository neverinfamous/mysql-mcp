import type { MySQLAdapter } from "../../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../../types/index.js";
import {
  FulltextSearchSchema,
  FulltextSearchSchemaBase,
  FulltextSearchOutputSchema,
} from "../../../schemas/index.js";
import { formatHandlerErrorResponse } from "../../core/error-helpers.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";
import { executeFulltextQuery } from "./helpers.js";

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
        const { table, columns, query, mode, maxLength, limit, includeFacets, cursor, select } =
          FulltextSearchSchema.parse(params);
        const matchModeModifier =
          mode === "BOOLEAN"
            ? "IN BOOLEAN MODE"
            : mode === "EXPANSION"
              ? "WITH QUERY EXPANSION"
              : "IN NATURAL LANGUAGE MODE";
        return await executeFulltextQuery(adapter, {
          table,
          columns,
          query,
          matchModeModifier,
          maxLength,
          limit,
          defaultLimit: 5,
          includeFacets,
          cursor,
          select,
        });
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error);
      }
    },
  };
}
