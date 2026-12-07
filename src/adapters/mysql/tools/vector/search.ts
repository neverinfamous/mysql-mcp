import type { ColumnInfo, RequestContext, ToolDefinition } from "../../../../types/index.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import { formatHandlerErrorResponse, withTokenEstimate } from "../core/error-helpers.js";
import { READ_ONLY } from "../../../../utils/annotations.js";
import {
  VectorSearchSchemaBase,
  VectorSearchSchema,
  VectorRangeSearchSchemaBase,
  VectorRangeSearchSchema,
  VectorHybridSearchSchemaBase,
  VectorHybridSearchSchema,
  VectorSearchOutputSchema,
  VectorRangeSearchOutputSchema,
  VectorHybridSearchOutputSchema,
} from "../../schemas/vector.js";
import { ensureVectorSupport, formatVector, sanitizeIdentifier, resolveVectorColumnWithMeta } from "./helpers.js";
import {
  escapeIdentifier,
  escapeQualifiedTable,
  validateIdentifier,
  validateQualifiedIdentifier,
  validateWhereClause,
} from "../../../../utils/validators.js";
import { sanitizeFulltextQuery } from "../text/fulltext-helpers.js";
import { toFiniteNumber } from "../../../../utils/type-guards.js";
import { MySQLMcpError } from "../../../../types/modules/errors.js";
import { ErrorCategory } from "../../../../types/modules/error-types.js";

function buildNonVectorSelectColumns(
  select: string[] | undefined,
  columns: ColumnInfo[],
  targetColumn: string,
  tableAlias?: string,
): string {
  const prefix = tableAlias ? `${tableAlias}.` : "";
  if (select && select.length > 0) {
    return select
      .map((c) => {
        if (c === "*") return `${prefix}*`;
        validateIdentifier(c, "column");
        return `${prefix}\`${escapeIdentifier(c)}\``;
      })
      .join(", ");
  }
  const targetLower = targetColumn.toLowerCase();
  const nonVectorCols = columns
    .filter((c) => c.name.toLowerCase() !== targetLower)
    .map((c) => `${prefix}\`${escapeIdentifier(c.name)}\``);
  return nonVectorCols.length > 0 ? nonVectorCols.join(", ") : `${prefix}*`;
}

function transformVectorSearchRows(
  rows: Record<string, unknown>[] | undefined,
  select: string[] | undefined,
  targetColumn: string,
): Record<string, unknown>[] {
  // Strip the raw vector from the output to save tokens when fallback * projection was used
  return (rows ?? []).map((row) =>
    (select && select.length > 0) || !(targetColumn in row)
      ? row
      : Object.fromEntries(Object.entries(row).filter(([key]) => key !== targetColumn)),
  );
}

async function handleVectorSearch(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const validated = VectorSearchSchema.parse(params);
    validateQualifiedIdentifier(validated.table, "table");
    const table = sanitizeIdentifier(validated.table);
    const [metaOutcome, supportOutcome] = await Promise.allSettled([
      resolveVectorColumnWithMeta(adapter, validated.table, validated.column),
      ensureVectorSupport(adapter),
    ]);
    if (metaOutcome.status === "rejected") throw metaOutcome.reason;
    if (supportOutcome.status === "rejected") throw supportOutcome.reason;
    const { columnName: targetColumn, columns } = metaOutcome.value;
    validateIdentifier(targetColumn, "column");
    const column = escapeIdentifier(sanitizeIdentifier(targetColumn));

    const selectCols = buildNonVectorSelectColumns(validated.select, columns, targetColumn);
    const vectorStr = formatVector(validated.queryVector);
    let whereClause = `WHERE \`${column}\` IS NOT NULL`;
    if (validated.filter && validated.filter.trim().length > 0) {
      validateWhereClause(validated.filter);
      whereClause += ` AND (${validated.filter})`;
    }

    const metricLiteral = validated.metric === "DOT" ? "DOT" : validated.metric === "EUCLIDEAN" ? "EUCLIDEAN" : "COSINE";
    const query = `SELECT ${selectCols}, DISTANCE(\`${column}\`, STRING_TO_VECTOR('${vectorStr}'), '${metricLiteral}') as distance FROM ${escapeQualifiedTable(table)} ${whereClause} ORDER BY distance ASC LIMIT ${validated.k}`.replace(/\s+/g, " ").trim();
    const result = await adapter.executeReadQuery(query, []);
    const transformedRows = transformVectorSearchRows(result.rows, validated.select, targetColumn);

    return withTokenEstimate({
      success: true,
      data: {
        table: validated.table,
        metric: validated.metric,
        results: transformedRows,
        count: transformedRows.length,
      },
    });
  } catch (error) {
    return formatHybridSearchError(error);
  }
}

export function createVectorSearchTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_vector_search",
    title: "Vector KNN Search",
    description: "Find the K nearest neighbors to a query vector.",
    group: "vector",
    inputSchema: VectorSearchSchemaBase,
    outputSchema: VectorSearchOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: (params: unknown, _context: RequestContext) =>
      handleVectorSearch(adapter, params),
  };
}

async function handleVectorRangeSearch(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const validated = VectorRangeSearchSchema.parse(params);
    validateQualifiedIdentifier(validated.table, "table");
    const table = sanitizeIdentifier(validated.table);
    const [metaOutcome, supportOutcome] = await Promise.allSettled([
      resolveVectorColumnWithMeta(adapter, validated.table, validated.column),
      ensureVectorSupport(adapter),
    ]);
    if (metaOutcome.status === "rejected") throw metaOutcome.reason;
    if (supportOutcome.status === "rejected") throw supportOutcome.reason;
    const { columnName: targetColumn, columns } = metaOutcome.value;
    validateIdentifier(targetColumn, "column");
    const column = escapeIdentifier(sanitizeIdentifier(targetColumn));

    const vectorStr = formatVector(validated.queryVector);
    let whereClause = `WHERE \`${column}\` IS NOT NULL`;
    if (validated.filter && validated.filter.trim().length > 0) {
      validateWhereClause(validated.filter);
      whereClause += ` AND (${validated.filter})`;
    }

    const metricLiteral = validated.metric === "DOT" ? "DOT" : validated.metric === "EUCLIDEAN" ? "EUCLIDEAN" : "COSINE";
    const selectCols = buildNonVectorSelectColumns(validated.select, columns, targetColumn);
    const query = `SELECT * FROM (SELECT ${selectCols}, DISTANCE(\`${column}\`, STRING_TO_VECTOR('${vectorStr}'), '${metricLiteral}') as distance FROM ${escapeQualifiedTable(table)} ${whereClause}) AS _vr WHERE distance <= ? ORDER BY distance ASC LIMIT ${validated.limit}`.replace(/\s+/g, " ").trim();
    const result = await adapter.executeReadQuery(query, [validated.maxDistance]);
    const transformedRows = transformVectorSearchRows(result.rows, validated.select, targetColumn);

    return withTokenEstimate({
      success: true,
      data: {
        table: validated.table,
        metric: validated.metric,
        maxDistance: validated.maxDistance,
        results: transformedRows,
        count: transformedRows.length,
      },
    });
  } catch (error) {
    return formatHybridSearchError(error);
  }
}

export function createVectorRangeSearchTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_vector_range_search",
    title: "Vector Range Search",
    description: "Find all vectors within a maximum distance threshold.",
    group: "vector",
    inputSchema: VectorRangeSearchSchemaBase,
    outputSchema: VectorRangeSearchOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: (params: unknown, _context: RequestContext) =>
      handleVectorRangeSearch(adapter, params),
  };
}

function formatHybridSearchError(error: unknown): unknown {
  const msg = error instanceof Error ? error.message : String(error);
  if (msg.includes("FUNCTION") && msg.includes("DISTANCE") && msg.includes("does not exist")) {
    return formatHandlerErrorResponse(
      new MySQLMcpError(
        "Vector distance functions require MySQL HeatWave or a specific vector plugin.",
        "EXTENSION_MISSING",
        ErrorCategory.CONFIGURATION,
        { suggestion: "Vector similarity search is only available in MySQL HeatWave or with compatible plugins." },
      ),
    );
  }
  if (msg.includes("from_vector") || msg.includes("VECTOR_TO_STRING")) {
    return formatHandlerErrorResponse(
      new MySQLMcpError(
        "Column is not a valid VECTOR type.",
        "INVALID_COLUMN_TYPE",
        ErrorCategory.VALIDATION,
        { suggestion: "Ensure the specified column is a VECTOR data type." },
      ),
    );
  }
  if (msg.includes("Can't find FULLTEXT index")) {
    return formatHandlerErrorResponse(
      new MySQLMcpError(
        "No FULLTEXT index found for the specified text column",
        "FULLTEXT_INDEX_MISSING",
        ErrorCategory.QUERY,
        { suggestion: "Create a FULLTEXT index: ALTER TABLE ... ADD FULLTEXT(textColumn)" },
      ),
    );
  }
  if (msg.includes("Unknown column")) {
    return formatHandlerErrorResponse(
      new MySQLMcpError(msg, "COLUMN_NOT_FOUND", ErrorCategory.QUERY),
    );
  }
  return formatHandlerErrorResponse(error);
}

interface HybridQueryConfig {
  table: string;
  pkCol: string;
  vCol: string;
  tCols: string;
  selectCols: string;
  tSelectCols: string;
  whereClause: string;
  filterAnd: string;
  metricLiteral: string;
  rrfK: number;
  limit: number;
  vectorWeight: number;
  textWeight: number;
  queryVector: number[] | undefined;
  queryText: string | undefined;
}

function buildHybridSearchQuery(cfg: HybridQueryConfig): { query: string; queryParams: unknown[] } {
  const hasVector = (cfg.queryVector?.length ?? 0) > 0;
  const hasText = (cfg.queryText?.length ?? 0) > 0;
  const escapedTable = escapeQualifiedTable(cfg.table);

  if (hasVector && hasText) {
    const vectorStr = formatVector(cfg.queryVector ?? []);
    const query = `WITH vector_results AS ( SELECT \`${cfg.pkCol}\`, distance, ROW_NUMBER() OVER (ORDER BY distance ASC) as v_rank FROM ( SELECT \`${cfg.pkCol}\`, DISTANCE(\`${cfg.vCol}\`, STRING_TO_VECTOR('${vectorStr}'), '${cfg.metricLiteral}') as distance FROM ${escapedTable} ${cfg.whereClause} ORDER BY distance ASC LIMIT ${cfg.limit} ) ranked_v ), text_results AS ( SELECT \`${cfg.pkCol}\`, text_score, ROW_NUMBER() OVER (ORDER BY text_score DESC) as t_rank FROM ( SELECT \`${cfg.pkCol}\`, MATCH(${cfg.tCols}) AGAINST(? IN NATURAL LANGUAGE MODE) as text_score FROM ${escapedTable} WHERE MATCH(${cfg.tCols}) AGAINST(? IN NATURAL LANGUAGE MODE) ${cfg.filterAnd} ORDER BY text_score DESC LIMIT ${cfg.limit} ) ranked_t ), candidate_ids AS ( SELECT \`${cfg.pkCol}\` FROM vector_results UNION SELECT \`${cfg.pkCol}\` FROM text_results ) SELECT ${cfg.tSelectCols}, COALESCE(v.distance, NULL) as vector_distance, COALESCE(tx.text_score, 0) as text_score, COALESCE(v.v_rank, 1000) as vector_rank, COALESCE(tx.t_rank, 1000) as text_rank, ( (1.0 / (${cfg.rrfK} + COALESCE(v.v_rank, 1000))) * ${cfg.vectorWeight} + (1.0 / (${cfg.rrfK} + COALESCE(tx.t_rank, 1000))) * ${cfg.textWeight} ) as combined_score FROM candidate_ids c INNER JOIN ${escapedTable} t ON t.\`${cfg.pkCol}\` = c.\`${cfg.pkCol}\` LEFT JOIN vector_results v ON v.\`${cfg.pkCol}\` = c.\`${cfg.pkCol}\` LEFT JOIN text_results tx ON tx.\`${cfg.pkCol}\` = c.\`${cfg.pkCol}\` ORDER BY combined_score DESC LIMIT ${cfg.limit}`.replace(/\s+/g, " ").trim();
    return { query, queryParams: [cfg.queryText, cfg.queryText] };
  }
  if (hasVector) {
    const vectorStr = formatVector(cfg.queryVector ?? []);
    const query = `SELECT ${cfg.selectCols}, distance as vector_distance, 0 as text_score, (1.0 / (${cfg.rrfK} + ROW_NUMBER() OVER (ORDER BY distance ASC))) * ${cfg.vectorWeight} as combined_score FROM ( SELECT ${cfg.selectCols}, DISTANCE(\`${cfg.vCol}\`, STRING_TO_VECTOR('${vectorStr}'), '${cfg.metricLiteral}') as distance FROM ${escapedTable} ${cfg.whereClause} ORDER BY distance ASC LIMIT ${cfg.limit} ) ranked`.replace(/\s+/g, " ").trim();
    return { query, queryParams: [] };
  }
  const query = `SELECT ${cfg.selectCols}, NULL as vector_distance, text_score, (1.0 / (${cfg.rrfK} + ROW_NUMBER() OVER (ORDER BY text_score DESC))) * ${cfg.textWeight} as combined_score FROM ( SELECT ${cfg.selectCols}, MATCH(${cfg.tCols}) AGAINST(? IN NATURAL LANGUAGE MODE) as text_score FROM ${escapedTable} WHERE MATCH(${cfg.tCols}) AGAINST(? IN NATURAL LANGUAGE MODE) ${cfg.filterAnd} ORDER BY text_score DESC LIMIT ${cfg.limit} ) ranked`.replace(/\s+/g, " ").trim();
  return { query, queryParams: [cfg.queryText, cfg.queryText] };
}

function formatHybridSearchRows(
  rows: Record<string, unknown>[],
  select: string[] | undefined,
  targetColumn: string,
): Record<string, unknown>[] {
  return rows.map((row) => {
    ["combined_score", "vector_distance", "text_score"].forEach((key) => {
      const parsed = toFiniteNumber(row[key]);
      if (parsed !== null) {
        row[key] = parsed;
      }
    });
    if (
      (select && select.length > 0) ||
      (!(targetColumn in row) && !("distance" in row) && !("v_rank" in row) && !("t_rank" in row))
    ) {
      return row;
    }
    return Object.fromEntries(
      Object.entries(row).filter(([key]) => key !== targetColumn && key !== "distance" && key !== "v_rank" && key !== "t_rank"),
    );
  });
}

async function handleVectorHybridSearch(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const validated = VectorHybridSearchSchema.parse(params);
    validateQualifiedIdentifier(validated.table, "table");
    const table = sanitizeIdentifier(validated.table);
    const [metaOutcome, supportOutcome] = await Promise.allSettled([
      resolveVectorColumnWithMeta(adapter, validated.table, validated.vectorColumn),
      ensureVectorSupport(adapter),
    ]);
    if (metaOutcome.status === "rejected") throw metaOutcome.reason;
    if (supportOutcome.status === "rejected") throw supportOutcome.reason;
    const { columnName: targetColumn, columns } = metaOutcome.value;
    validateIdentifier(targetColumn, "column");
    const vCol = escapeIdentifier(sanitizeIdentifier(targetColumn));
    const tCols = validated.textColumn
      .split(",")
      .map((c) => {
        const trimmed = sanitizeIdentifier(c.trim());
        validateIdentifier(trimmed, "column");
        return `\`${escapeIdentifier(trimmed)}\``;
      })
      .join(", ");

    const queryText = validated.queryText ? sanitizeFulltextQuery(validated.queryText) : validated.queryText;
    if ((validated.queryVector?.length ?? 0) === 0 && (queryText?.length ?? 0) === 0) {
      throw new MySQLMcpError("Must provide either a valid queryVector or queryText", "VALIDATION_ERROR", ErrorCategory.VALIDATION);
    }

    const selectCols = buildNonVectorSelectColumns(validated.select, columns, targetColumn);
    const tSelectCols = buildNonVectorSelectColumns(validated.select, columns, targetColumn, "t");

    let whereClause = `WHERE \`${vCol}\` IS NOT NULL`;
    let filterAnd = "";
    if (validated.filter && validated.filter.trim().length > 0) {
      validateWhereClause(validated.filter);
      whereClause += ` AND (${validated.filter})`;
      filterAnd = `AND (${validated.filter})`;
    }

    const pkColumnInfo = columns.find((c) => c.primaryKey);
    const rawPkCol = pkColumnInfo ? sanitizeIdentifier(pkColumnInfo.name) : "id";
    validateIdentifier(rawPkCol, "column");
    const pkCol = escapeIdentifier(rawPkCol);

    const metricLiteral = validated.metric === "DOT" ? "DOT" : validated.metric === "EUCLIDEAN" ? "EUCLIDEAN" : "COSINE";
    const { query, queryParams } = buildHybridSearchQuery({
      table, pkCol, vCol, tCols, selectCols, tSelectCols, whereClause, filterAnd,
      metricLiteral, rrfK: validated.rrfK, limit: validated.k,
      vectorWeight: validated.vectorWeight, textWeight: validated.textWeight,
      queryVector: validated.queryVector, queryText,
    });

    const result = await adapter.executeReadQuery(query, queryParams);
    const transformedRows = formatHybridSearchRows(
      result.rows ?? [],
      validated.select,
      targetColumn,
    );

    return withTokenEstimate({
      success: true,
      data: {
        table: validated.table,
        results: transformedRows,
        count: transformedRows.length,
        weights: { vector: validated.vectorWeight, text: validated.textWeight },
      },
    });
  } catch (error) {
    return formatHybridSearchError(error);
  }
}

export function createVectorHybridSearchTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_vector_hybrid_search",
    title: "Hybrid Search (Vector + Fulltext)",
    description: "Combine vector similarity and fulltext search using Reciprocal Rank Fusion (RRF).",
    group: "vector",
    inputSchema: VectorHybridSearchSchemaBase,
    outputSchema: VectorHybridSearchOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: (params: unknown, _context: RequestContext) =>
      handleVectorHybridSearch(adapter, params),
  };
}
