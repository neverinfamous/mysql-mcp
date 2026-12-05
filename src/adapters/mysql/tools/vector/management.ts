import type { ToolDefinition } from "../../../../types/modules/tools.js";
import type { RequestContext } from "../../../../types/index.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import { formatHandlerErrorResponse, withTokenEstimate } from "../core/error-helpers.js";
import { sanitizeLogValue } from "../../../../utils/log-sanitizer.js";
import { READ_ONLY, WRITE, ADMIN } from "../../../../utils/annotations.js";
import { ErrorCategory } from "../../../../types/modules/error-types.js";
import { toFiniteNumber } from "../../../../utils/type-guards.js";
import { MySQLMcpError } from "../../../../types/modules/errors.js";
import {
  VectorInfoSchemaBase,
  VectorInfoSchema,
  VectorCreateIndexSchemaBase,
  VectorCreateIndexSchema,
  VectorOptimizeSchemaBase,
  VectorOptimizeSchema,
  VectorStatsSchemaBase,
  VectorStatsSchema,
  VectorInfoOutputSchema,
  VectorCreateIndexOutputSchema,
  VectorOptimizeOutputSchema,
  VectorStatsOutputSchema,
} from "../../schemas/vector.js";
import { ensureVectorSupport, ensureVectorIndexSupport, sanitizeIdentifier, resolveVectorColumn } from "./helpers.js";
import {
  escapeIdentifier,
  escapeQualifiedTable,
  parseQualifiedTable,
  validateIdentifier,
  validateQualifiedIdentifier,
} from "../../../../utils/validators.js";

export function createVectorInfoTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_vector_info",
    title: "Get Vector Columns Info",
    description: "List all vector columns for a table and their dimensions.",
    group: "vector",
    inputSchema: VectorInfoSchemaBase,
    outputSchema: VectorInfoOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const validated = VectorInfoSchema.parse(params);
        const table = sanitizeIdentifier(validated.table);
        validateQualifiedIdentifier(table, "table");

        const [tableOutcome, supportOutcome] = await Promise.allSettled([
          adapter.describeTable(table),
          ensureVectorSupport(adapter),
        ]);
        if (tableOutcome.status === "rejected") throw tableOutcome.reason;
        if (supportOutcome.status === "rejected") throw supportOutcome.reason;
        const tableInfo = tableOutcome.value;

        const columns = (tableInfo.columns ?? [])
          .filter((col) => {
            if (validated.column && col.name !== validated.column) return false;
            return typeof col.type === 'string' && col.type.toLowerCase().startsWith('vector');
          })
          .map((col) => {
            let dimensions: number | null = null;
            const typeStr = col.type;
            const match = /vector\((\d+)\)/i.exec(typeStr);
            if (match?.[1]) {
              dimensions = parseInt(match[1], 10);
            }
            return {
              name: col.name,
              dimensions,
              isNullable: col.nullable,
              default: col.defaultValue ?? null,
            };
          });

        if (validated.column && columns.length === 0) {
          const colExists = (tableInfo.columns ?? []).some((c) => c.name === validated.column);
          if (!colExists) {
            return formatHandlerErrorResponse(
              new MySQLMcpError(
                `Column '${validated.column}' does not exist in table '${validated.table}'.`,
                "COLUMN_NOT_FOUND",
                ErrorCategory.VALIDATION
              )
            );
          }
          return formatHandlerErrorResponse(
            new MySQLMcpError(
              `Column '${validated.column}' is not a VECTOR column.`,
              "INVALID_COLUMN_TYPE",
              ErrorCategory.VALIDATION
            )
          );
        }

        return withTokenEstimate({
          success: true,
          data: {
            table: validated.table,
            columns,
          }
        });
      } catch (e) {
        return formatHandlerErrorResponse(e);
      }
    },
  };
}

export function createVectorCreateIndexTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_vector_create_index",
    title: "Create Vector Index",
    description: "Create an HNSW vector index for faster KNN searches (requires MySQL 9.1+).",
    group: "vector",
    inputSchema: VectorCreateIndexSchemaBase,
    outputSchema: VectorCreateIndexOutputSchema,
    requiredScopes: ["write"],
    annotations: WRITE,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const validated = VectorCreateIndexSchema.parse(params);

        const table = sanitizeIdentifier(validated.table);
        const [colOutcome, indexSupportOutcome] = await Promise.allSettled([
          resolveVectorColumn(adapter, validated.table, validated.column),
          // HNSW indexes were added in MySQL 9.1
          ensureVectorIndexSupport(adapter),
        ]);
        if (colOutcome.status === "rejected") throw colOutcome.reason;
        if (indexSupportOutcome.status === "rejected") throw indexSupportOutcome.reason;
        const targetColumn = colOutcome.value;
        const column = sanitizeIdentifier(targetColumn);
        
        const bareTable = parseQualifiedTable(table).table || table;
        const rawIndexName = `idx_${bareTable}_${column}_vec`;
        const indexName =
          rawIndexName.length > 64 ? rawIndexName.slice(0, 64) : rawIndexName;
        validateIdentifier(indexName, "index");

        // Syntax: ALTER TABLE t1 ADD VECTOR INDEX idx_t1_c1_vec (c1)
        const query = `
          ALTER TABLE ${escapeQualifiedTable(table)} 
          ADD VECTOR INDEX \`${escapeIdentifier(indexName)}\` (\`${escapeIdentifier(column)}\`)
        `;

        await adapter.executeQuery(query);
        adapter.clearSchemaCache();

        return withTokenEstimate({
          success: true,
          data: {
            created: true,
            table: validated.table,
            column: targetColumn,
            indexName
          }
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.includes("syntax") || msg.includes("parse")) {
          return formatHandlerErrorResponse(
            new MySQLMcpError(
              "Vector indexes require MySQL HeatWave or a specific vector plugin.",
              "EXTENSION_MISSING",
              ErrorCategory.CONFIGURATION,
              { suggestion: "Vector index creation is only available in MySQL HeatWave or with compatible plugins." }
            )
          );
        }
        return formatHandlerErrorResponse(e);
      }
    },
  };
}

export function createVectorOptimizeTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_vector_optimize",
    title: "Optimize Vector Indexes",
    description: "Run ANALYZE TABLE to update vector index statistics.",
    group: "vector",
    inputSchema: VectorOptimizeSchemaBase,
    outputSchema: VectorOptimizeOutputSchema,
    requiredScopes: ["write"],
    annotations: ADMIN,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const validated = VectorOptimizeSchema.parse(params);

        const table = sanitizeIdentifier(validated.table);
        validateQualifiedIdentifier(table, "table");
        
        // Pre-check table existence and ensure it has a vector column to satisfy P154
        const [tableOutcome, supportOutcome] = await Promise.allSettled([
          adapter.describeTable(table),
          ensureVectorSupport(adapter),
        ]);
        if (tableOutcome.status === "rejected") throw tableOutcome.reason;
        const tableInfo = tableOutcome.value;
        const hasVector = tableInfo.columns?.some(c => typeof c.type === 'string' && c.type.toLowerCase().startsWith('vector'));
        
        if (!hasVector) {
          return formatHandlerErrorResponse(
            new MySQLMcpError(
              `Table '${table}' does not contain any VECTOR columns.`,
              "INVALID_COLUMN_TYPE",
              ErrorCategory.VALIDATION
            )
          );
        }

        if (supportOutcome.status === "rejected") throw supportOutcome.reason;
        
        const query = `ANALYZE TABLE ${escapeQualifiedTable(table)}`;
        const result = await adapter.rawQuery(query);

        const rows = result.rows ?? [];
        const errorRow = rows.find(
          (r: Record<string, unknown>) =>
            String(r["Msg_type"]).toLowerCase() === "error",
        );
        if (errorRow) {
          return withTokenEstimate({
            success: false,
            error: String(errorRow["Msg_text"]),
            code: "MAINTENANCE_ERROR",
            category: ErrorCategory.RESOURCE,
            recoverable: false,
            details: { results: rows },
          });
        }

        return withTokenEstimate({
          success: true,
          data: {
            optimized: true,
            table: validated.table,
            result: sanitizeLogValue(rows),
          }
        });
      } catch (e) {
        return formatHandlerErrorResponse(e);
      }
    },
  };
}

function toNumericValue(val: unknown): number {
  return toFiniteNumber(val) ?? 0;
}

async function handleVectorStats(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const validated = VectorStatsSchema.parse(params);
    const table = sanitizeIdentifier(validated.table);
    validateQualifiedIdentifier(table, "table");
    const [colOutcome, supportOutcome] = await Promise.allSettled([
      resolveVectorColumn(adapter, validated.table, validated.column),
      ensureVectorSupport(adapter),
    ]);
    if (colOutcome.status === "rejected") throw colOutcome.reason;
    if (supportOutcome.status === "rejected") throw supportOutcome.reason;
    const targetColumn = colOutcome.value;
    const column = sanitizeIdentifier(targetColumn);
    validateIdentifier(column, "column");

    const safeCol = escapeIdentifier(column);
    const query = `(
      SELECT 
        COUNT(*) as total_rows,
        COUNT(\`${safeCol}\`) as non_null_count,
        COUNT(*) - COUNT(\`${safeCol}\`) as null_count,
        MIN(VECTOR_DIM(\`${safeCol}\`)) as min_dimensions,
        MAX(VECTOR_DIM(\`${safeCol}\`)) as max_dimensions
      FROM ${escapeQualifiedTable(table)}
    )`;

    const result = await adapter.executeReadQuery(query);
    const firstRow = result.rows?.[0];
    if (firstRow === undefined || firstRow === null) {
      return withTokenEstimate({
        success: true,
        data: { table, column, totalRows: 0, stats: null },
      });
    }

    const totalRows = toNumericValue(firstRow["total_rows"]);
    const nonNullCount = toNumericValue(firstRow["non_null_count"]);
    if (totalRows === 0 || nonNullCount === 0) {
      return withTokenEstimate({
        success: true,
        data: { table, column: targetColumn, totalRows, stats: null },
      });
    }

    const minDim = toNumericValue(firstRow["min_dimensions"]);
    const maxDim = toNumericValue(firstRow["max_dimensions"]);

    return withTokenEstimate({
      success: true,
      data: {
        table,
        column: targetColumn,
        totalRows,
        stats: {
          nonNullCount,
          nullCount: toNumericValue(firstRow["null_count"]),
          dimensions: {
            consistent: minDim === maxDim,
            min: minDim,
            max: maxDim,
          },
        },
      },
    });
  } catch (e) {
    return formatHandlerErrorResponse(e);
  }
}

export function createVectorStatsTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_vector_stats",
    title: "Vector Column Statistics",
    description: "Get statistics about a vector column, including dimension validation and sampling.",
    group: "vector",
    inputSchema: VectorStatsSchemaBase,
    outputSchema: VectorStatsOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: (params: unknown, _context: RequestContext) =>
      handleVectorStats(adapter, params),
  };
}
