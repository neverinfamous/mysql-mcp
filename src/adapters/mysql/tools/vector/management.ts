import type { ToolDefinition } from "../../../../types/modules/tools.js";
import type { RequestContext } from "../../../../types/index.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import { formatHandlerErrorResponse, withTokenEstimate } from "../core/error-helpers.js";
import { READ_ONLY, WRITE, ADMIN } from "../../../../utils/annotations.js";
import { ErrorCategory } from "../../../../types/modules/error-types.js";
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
import { escapeQualifiedTable } from "../../../../utils/validators.js";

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

        const tableInfo = await adapter.describeTable(sanitizeIdentifier(validated.table));

        await ensureVectorSupport(adapter);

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
        const targetColumn = await resolveVectorColumn(adapter, validated.table, validated.column);
        const column = sanitizeIdentifier(targetColumn);
        
        // Table existence pre-check is handled inside resolveVectorColumn

        // HNSW indexes were added in MySQL 9.1
        await ensureVectorIndexSupport(adapter);
        
        const indexName = `idx_${table}_${column}_vec`;

        // Syntax: ALTER TABLE t1 ADD VECTOR INDEX idx_t1_c1_vec (c1)
        const query = `
          ALTER TABLE ${escapeQualifiedTable(table)} 
          ADD VECTOR INDEX \`${indexName}\` (\`${column}\`)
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
        
        // Pre-check table existence and ensure it has a vector column to satisfy P154
        const tableInfo = await adapter.describeTable(table);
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

        await ensureVectorSupport(adapter);
        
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
            suggestion: undefined,
            recoverable: false,
            details: { results: rows },
          });
        }

        return withTokenEstimate({
          success: true,
          data: {
            optimized: true,
            table: validated.table,
            result: rows
          }
        });
      } catch (e) {
        return formatHandlerErrorResponse(e);
      }
    },
  };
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
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const validated = VectorStatsSchema.parse(params);

        const table = sanitizeIdentifier(validated.table);
        const targetColumn = await resolveVectorColumn(adapter, validated.table, validated.column);
        const column = sanitizeIdentifier(targetColumn);

        // Table existence pre-check is handled inside resolveVectorColumn

        await ensureVectorSupport(adapter);


        const query = `(
          SELECT 
            COUNT(*) as total_rows,
            COUNT(\`${column}\`) as non_null_count,
            COUNT(*) - COUNT(\`${column}\`) as null_count,
            MIN(VECTOR_DIM(\`${column}\`)) as min_dimensions,
            MAX(VECTOR_DIM(\`${column}\`)) as max_dimensions
          FROM ${escapeQualifiedTable(table)}
        )`;

        const result = await adapter.executeQuery(query);
        
        if (!result.rows || result.rows.length === 0) {
          return withTokenEstimate({
            success: true,
            data: {
              table,
              column,
              totalRows: 0,
              stats: null
            }
          });
        }

        const firstRow = result.rows[0];
        if (firstRow === undefined || firstRow === null) {
          return withTokenEstimate({
            success: true,
            data: {
              table,
              column,
              totalRows: 0,
              stats: null
            }
          });
        }
        const r = firstRow;
        const totalRows = Number(typeof r['total_rows'] === "number" || typeof r['total_rows'] === "string" ? r['total_rows'] : 0);
        const nonNullCount = Number(typeof r['non_null_count'] === "number" || typeof r['non_null_count'] === "string" ? r['non_null_count'] : 0);

        if (totalRows === 0 || nonNullCount === 0) {
          return withTokenEstimate({
            success: true,
            data: {
              table,
              column: targetColumn,
              totalRows,
              stats: null
            }
          });
        }

        const minDim = Number(typeof r['min_dimensions'] === "number" || typeof r['min_dimensions'] === "string" ? r['min_dimensions'] : 0);
        const maxDim = Number(typeof r['max_dimensions'] === "number" || typeof r['max_dimensions'] === "string" ? r['max_dimensions'] : 0);

        return withTokenEstimate({
          success: true,
          data: {
            table,
            column: targetColumn,
            totalRows,
            stats: {
              nonNullCount: Number(typeof r['non_null_count'] === "number" || typeof r['non_null_count'] === "string" ? r['non_null_count'] : 0),
              nullCount: Number(typeof r['null_count'] === "number" || typeof r['null_count'] === "string" ? r['null_count'] : 0),
              dimensions: {
                consistent: minDim === maxDim,
                min: minDim,
                max: maxDim
              }
            }
          }
        });
      } catch (e) {
        return formatHandlerErrorResponse(e);
      }
    },
  };
}
