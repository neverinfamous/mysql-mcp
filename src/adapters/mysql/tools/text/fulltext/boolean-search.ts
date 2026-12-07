import type { MySQLAdapter } from "../../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../../types/index.js";
import {
  FulltextBooleanSchema,
  FulltextBooleanSchemaBase,
  FulltextSearchOutputSchema,
} from "../../../schemas/index.js";
import { formatHandlerErrorResponse } from "../../core/error-helpers.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";
import { executeFulltextQuery } from "./helpers.js";

export function createFulltextBooleanTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_fulltext_boolean",
    title: "MySQL FULLTEXT Boolean",
    description:
      "Perform FULLTEXT search in BOOLEAN MODE with operators (+, -, *, etc.).",
    group: "fulltext",
    inputSchema: FulltextBooleanSchemaBase,
    outputSchema: FulltextSearchOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { table, columns, query, maxLength, limit, includeFacets, cursor, select } =
          FulltextBooleanSchema.parse(params);
        return await executeFulltextQuery(adapter, {
          table,
          columns,
          query,
          matchModeModifier: "IN BOOLEAN MODE",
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
