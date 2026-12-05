import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../../core/error-helpers.js";
import type { MySQLAdapter } from "../../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../../types/index.js";
import { assertNumericColumn } from "../numeric-column.js";
import { validateQualifiedIdentifier, validateIdentifier, escapeQualifiedTable, validateWhereClause } from "../../../../../utils/validators.js";
import { PercentilesOutputSchema } from "../../../schemas/stats.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";
import { toFiniteNumber } from "../../../../../utils/type-guards.js";
import { sanitizeLogValue } from "../../../../../utils/log-sanitizer.js";
import { PercentilesSchemaBase, PercentilesSchema } from "./schemas.js";

async function handlePercentiles(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { table, column, percentiles, where } =
      PercentilesSchema.parse(params);
    validateQualifiedIdentifier(table, "table");
    validateIdentifier(column, "column");
    validateWhereClause(where);

    const baseWhere = where ? `(${where}) AND ` : "";
    const whereClause = `WHERE ${baseWhere}\`${column}\` IS NOT NULL`;

    await Promise.all([
      adapter.executeReadQuery(`SELECT 1 FROM ${escapeQualifiedTable(table)} LIMIT 1`),
      assertNumericColumn(adapter, table, column),
    ]);

    const uniquePercentiles = Array.from(new Set(percentiles));
    const rnExpressions = uniquePercentiles
      .map((p) => `FLOOR((${String(p)} * (total_count - 1)) / 100) + 1`)
      .join(", ");
    const query = `
      WITH ordered AS (
        SELECT \`${column}\` AS value,
               ROW_NUMBER() OVER (ORDER BY \`${column}\`) AS rn,
               COUNT(*) OVER () AS total_count
        FROM ${escapeQualifiedTable(table)}
        ${whereClause}
      )
      SELECT rn, value, total_count
      FROM ordered
      WHERE rn IN (${rnExpressions})
    `;
    const result = await adapter.executeReadQuery(query);
    const resultRows = result.rows ?? [];
    const totalCount =
      toFiniteNumber(resultRows[0]?.["total_count"]) ??
      toFiniteNumber(resultRows[0]?.["cnt"]) ??
      0;

    if (resultRows.length === 0 || totalCount === 0) {
      return withTokenEstimate({
        success: true,
        data: { column, totalCount: 0, percentiles: {} },
      });
    }

    const targetRows = percentiles.map((p) => ({
      key: `p${String(p)}`,
      rn: Math.floor((p * (totalCount - 1)) / 100) + 1,
    }));
    const byRn = new Map<number, unknown>();
    for (const row of resultRows) {
      const rnVal = toFiniteNumber(row["rn"]);
      if (rnVal !== null) {
        byRn.set(rnVal, row["value"] ?? null);
      }
    }
    const fallbackValue =
      byRn.size === 0 && resultRows.length === 1
        ? (resultRows[0]?.["value"] ?? null)
        : null;
    const entries: [string, unknown][] = targetRows.map(({ key, rn }) => [
      key,
      byRn.size > 0 ? (byRn.get(rn) ?? null) : fallbackValue,
    ]);

    return withTokenEstimate({
      success: true,
      data: {
        column,
        totalCount,
        percentiles: sanitizeLogValue(Object.fromEntries(entries)),
      },
    });
  } catch (error) {
    return formatHandlerErrorResponse(error);
  }
}

/**
 * Calculate percentiles
 */
export function createPercentilesTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_stats_percentiles",
    title: "MySQL Percentiles",
    description: "Calculate percentile values for a numeric column.",
    group: "stats",
    inputSchema: PercentilesSchemaBase,
    outputSchema: PercentilesOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: (params: unknown, _context: RequestContext) =>
      handlePercentiles(adapter, params),
  };
}
