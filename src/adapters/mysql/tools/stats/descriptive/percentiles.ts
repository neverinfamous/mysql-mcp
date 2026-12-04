import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../../core/error-helpers.js";
import type { MySQLAdapter } from "../../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../../types/index.js";
import { ValidationError } from "../../../../../types/index.js";
import { validateQualifiedIdentifier, validateIdentifier, escapeQualifiedTable, parseQualifiedTable, validateWhereClause } from "../../../../../utils/validators.js";
import { PercentilesOutputSchema } from "../../../schemas/stats.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";
import { PercentilesSchemaBase, PercentilesSchema } from "./schemas.js";

const NUMERIC_TYPES = new Set([
  "tinyint",
  "smallint",
  "mediumint",
  "int",
  "bigint",
  "decimal",
  "numeric",
  "float",
  "double",
]);

async function assertNumericColumn(
  adapter: MySQLAdapter,
  table: string,
  column: string,
): Promise<void> {
  const { schema, table: parsedTableName } = parseQualifiedTable(table);
  const colCheck = await adapter.executeReadQuery(
    `SELECT DATA_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ${schema ? "?" : "DATABASE()"} AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    schema ? [schema, parsedTableName, column] : [parsedTableName, column],
  );
  const dataTypeVal = colCheck.rows?.[0]?.["DATA_TYPE"];
  const dataType =
    typeof dataTypeVal === "string" ? dataTypeVal.toLowerCase() : "";
  if (!colCheck.rows || colCheck.rows.length === 0) {
    throw new ValidationError(
      `Column '${column}' not found on table ${escapeQualifiedTable(table)}`,
    );
  }
  if (!NUMERIC_TYPES.has(dataType)) {
    throw new ValidationError(
      `Column type mismatch: '${column}' is not a numeric column (type: ${dataType})`,
    );
  }
}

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

    await adapter.executeReadQuery(`SELECT 1 FROM ${escapeQualifiedTable(table)} LIMIT 1`);
    await assertNumericColumn(adapter, table, column);

    const countResult = await adapter.executeReadQuery(
      `SELECT COUNT(*) as cnt FROM ${escapeQualifiedTable(table)} ${whereClause}`,
    );
    const totalCount = Number(countResult.rows?.[0]?.["cnt"] ?? 0);

    if (totalCount === 0) {
      return withTokenEstimate({
        success: true,
        data: { column, totalCount: 0, percentiles: {} },
      });
    }

    const entries = await Promise.all(
      percentiles.map(async (p): Promise<[string, unknown]> => {
        const offset = Math.floor((p / 100) * (totalCount - 1));
        const query = `
          SELECT \`${column}\` as value
          FROM ${escapeQualifiedTable(table)}
          ${whereClause}
          ORDER BY \`${column}\`
          LIMIT 1 OFFSET ${String(offset)}
        `;
        const result = await adapter.executeReadQuery(query);
        const valueRow = result.rows?.[0];
        return [`p${String(p)}`, valueRow?.["value"] ?? null];
      }),
    );

    return withTokenEstimate({
      success: true,
      data: {
        column,
        totalCount,
        percentiles: Object.fromEntries(entries),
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
