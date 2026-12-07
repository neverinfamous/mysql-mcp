import type { MySQLAdapter } from "../../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../../types/index.js";
import {
  FulltextExpandSchema,
  FulltextExpandSchemaBase,
  FulltextSearchOutputSchema,
} from "../../../schemas/index.js";
import { formatHandlerErrorResponse } from "../../core/error-helpers.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";
import { executeFulltextQuery } from "./helpers.js";

export function createFulltextExpandTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_fulltext_expand",
    title: "MySQL FULLTEXT Expand",
    description:
      "Perform FULLTEXT search WITH QUERY EXPANSION for finding related terms.",
    group: "fulltext",
    inputSchema: FulltextExpandSchemaBase,
    outputSchema: FulltextSearchOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { table, columns, query, maxLength, limit, includeFacets, cursor, select } =
          FulltextExpandSchema.parse(params);
        return await executeFulltextQuery(adapter, {
          table,
          columns,
          query,
          matchModeModifier: "WITH QUERY EXPANSION",
          maxLength,
          limit,
          defaultLimit: 3,
          includeFacets,
          cursor,
          omitEmptyFacets: true,
          select,
        });
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error);
      }
    },
  };
}
