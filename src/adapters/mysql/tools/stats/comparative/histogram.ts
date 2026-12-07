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
import { isRecord } from "../../../../../utils/type-guards.js";
import { validateQualifiedIdentifier, validateIdentifier, escapeQualifiedTable, parseQualifiedTable } from "../../../../../utils/validators.js";
import { HistogramOutputSchema } from "../../../schemas/stats.js";
import { WRITE } from "../../../../../utils/annotations.js";
import { HistogramSchemaBase, HistogramSchema } from "./schemas.js";

async function updateColumnHistogram(
  adapter: MySQLAdapter,
  table: string,
  column: string,
  buckets: number,
): Promise<string | undefined> {
  const numBuckets = Math.floor(Math.min(buckets, 1024));
  const warning =
    buckets > 1024
      ? `Requested ${buckets} buckets; clamped to max 1024`
      : undefined;
  const updateResult = await adapter.executeWriteQuery(
    `ANALYZE TABLE ${escapeQualifiedTable(table)} UPDATE HISTOGRAM ON \`${column}\` WITH ${String(numBuckets)} BUCKETS`,
  );
  if (updateResult.rows && updateResult.rows.length > 0) {
    const errorRow = updateResult.rows.find(
      (r: unknown) =>
        isRecord(r) &&
        typeof r["Msg_type"] === "string" &&
        r["Msg_type"].toLowerCase() === "error",
    );
    if (errorRow?.["Msg_text"] !== undefined) {
      const msgText =
        typeof errorRow["Msg_text"] === "string"
          ? errorRow["Msg_text"]
          : JSON.stringify(errorRow["Msg_text"]);
      throw new ValidationError(`Histogram update failed: ${msgText}`);
    }
  }
  return warning;
}

async function handleHistogram(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { table, column, buckets, update } = HistogramSchema.parse(params);
    validateQualifiedIdentifier(table, "table");
    validateIdentifier(column, "column");

    const { schema, table: parsedTableName } = parseQualifiedTable(table);
    const histogramQuery = `
      SELECT
          SCHEMA_NAME as schemaName,
          TABLE_NAME as tableName,
          COLUMN_NAME as columnName,
          JSON_EXTRACT(HISTOGRAM, '$."histogram-type"') as histogramType,
          JSON_EXTRACT(HISTOGRAM, '$."number-of-buckets-specified"') as bucketsSpecified,
          JSON_EXTRACT(HISTOGRAM, '$."sampling-rate"') as samplingRate,
          JSON_EXTRACT(HISTOGRAM, '$."last-updated"') as lastUpdated,
          JSON_LENGTH(JSON_EXTRACT(HISTOGRAM, '$.buckets')) as actualBuckets
      FROM information_schema.COLUMN_STATISTICS
      WHERE TABLE_NAME = ?
        AND COLUMN_NAME = ?
        AND SCHEMA_NAME = ${schema ? "?" : "DATABASE()"}
    `;
    const queryParams = schema
      ? [parsedTableName, column, schema]
      : [parsedTableName, column];

    const colCheckQuery = `SELECT \`${column}\` FROM ${escapeQualifiedTable(table)} LIMIT 1`;
    let warning: string | undefined;
    let result: Awaited<ReturnType<typeof adapter.executeReadQuery>>;
    if (update) {
      await adapter.executeReadQuery(colCheckQuery);
      warning = await updateColumnHistogram(adapter, table, column, buckets);
      result = await adapter.executeReadQuery(histogramQuery, queryParams);
    } else {
      [, result] = await Promise.all([
        adapter.executeReadQuery(colCheckQuery),
        adapter.executeReadQuery(histogramQuery, queryParams),
      ]);
    }

    if (!result.rows || result.rows.length === 0) {
      if (update) {
        throw new ValidationError(
          "Histogram created but not yet visible in metadata",
        );
      }
      return withTokenEstimate({
        success: true,
        data: {
          exists: false,
          table,
          column,
          updated: false,
          hint: "Histogram not found. Set 'update: true' to generate it.",
        },
      });
    }

    const histogramRow = result.rows[0];
    if (!histogramRow) {
      throw new ValidationError("Histogram data is empty");
    }
    return withTokenEstimate({
      success: true,
      data: {
        exists: true,
        table,
        column,
        ...histogramRow,
        updated: update,
        ...(warning && { warning }),
      },
    });
  } catch (error) {
    return formatHandlerErrorResponse(error);
  }
}

/**
 * Column histogram management
 */
export function createHistogramTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_stats_histogram",
    title: "MySQL Histogram Statistics",
    description: "View or update column histogram statistics (MySQL 8.0+).",
    group: "stats",
    inputSchema: HistogramSchemaBase,
    outputSchema: HistogramOutputSchema,
    requiredScopes: ["admin"], // Requires admin for ANALYZE TABLE DDL
    annotations: WRITE,
    handler: (params: unknown, _context: RequestContext) =>
      handleHistogram(adapter, params),
  };
}
