import type { ToolDefinition } from "../../../../types/index.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import { formatHandlerErrorResponse, withTokenEstimate } from "../core/error-helpers.js";
import { ValidationError } from "../../../../types/modules/errors.js";

import { WRITE, READ_ONLY, DESTRUCTIVE } from "../../../../utils/annotations.js";
import { escapeIdentifier, escapeQualifiedTable, validateIdentifier, validateQualifiedIdentifier } from "../../../../utils/validators.js";
import {
  VectorStoreSchemaBase,
  VectorStoreSchema,
  VectorBatchStoreSchemaBase,
  VectorBatchStoreSchema,
  VectorDeleteSchemaBase,
  VectorDeleteSchema,
  VectorGetSchemaBase,
  VectorGetSchema,
  VectorStoreOutputSchema,
  VectorBatchStoreOutputSchema,
  VectorDeleteOutputSchema,
  VectorGetOutputSchema,
} from "../../schemas/vector.js";
import { ensureVectorSupport, formatVector, parseVector, resolveVectorColumnWithMeta, sanitizeIdentifier } from "./helpers.js";

export function createVectorStoreTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_vector_store",
    title: "Store Vector Embedding",
    description: "Store a single vector embedding in a table with a VECTOR column.",
    group: "vector",
    inputSchema: VectorStoreSchemaBase,
    outputSchema: VectorStoreOutputSchema,
    requiredScopes: ["write"],
    annotations: WRITE,
    handler: async (params: unknown) => {
      try {
        const validated = VectorStoreSchema.parse(params);
        const table = sanitizeIdentifier(validated.table);
        validateQualifiedIdentifier(table, "table");
        const idCol = sanitizeIdentifier(validated.idColumn);
        validateIdentifier(idCol, "column");
        const [supportOutcome, metaOutcome] = await Promise.allSettled([
          ensureVectorSupport(adapter),
          resolveVectorColumnWithMeta(adapter, validated.table, validated.column),
        ]);
        if (supportOutcome.status === "rejected") throw supportOutcome.reason;
        if (metaOutcome.status === "rejected") throw metaOutcome.reason;
        const { columnName: targetColumn, columns } = metaOutcome.value;
        const column = sanitizeIdentifier(targetColumn);
        validateIdentifier(column, "column");

        const idColInfo = columns.find(c => c.name.toLowerCase() === idCol.toLowerCase());
        if (!idColInfo) {
          throw new ValidationError(`Column '${idCol}' does not exist in table '${table}'.`);
        }
        const actualIdCol = idColInfo.name;

        const vectorStr = formatVector(validated.vector);

        const safeIdCol = escapeIdentifier(actualIdCol);
        const safeCol = escapeIdentifier(column);
        const query = `
          INSERT INTO ${escapeQualifiedTable(table)} (\`${safeIdCol}\`, \`${safeCol}\`) 
          VALUES (?, STRING_TO_VECTOR('${vectorStr}'))
          AS new_row ON DUPLICATE KEY UPDATE \`${safeCol}\` = new_row.\`${safeCol}\`
        `;

        const result = await adapter.executeQuery(query, [validated.id]);

        return withTokenEstimate({
          success: true,
          data: {
            stored: true,
            table: validated.table,
            id: validated.id,
            affectedRows: result.rowsAffected ?? 0,
          }
        });
      } catch (e) {
        return formatHandlerErrorResponse(e);
      }
    },
  };
}

export function createVectorBatchStoreTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_vector_batch_store",
    title: "Batch Store Vector Embeddings",
    description: "Store multiple vector embeddings in a single batch operation.",
    group: "vector",
    inputSchema: VectorBatchStoreSchemaBase,
    outputSchema: VectorBatchStoreOutputSchema,
    requiredScopes: ["write"],
    annotations: WRITE,
    handler: async (params: unknown) => {
      try {
        const validated = VectorBatchStoreSchema.parse(params);
        const table = sanitizeIdentifier(validated.table);
        validateQualifiedIdentifier(table, "table");
        const idCol = sanitizeIdentifier(validated.idColumn);
        validateIdentifier(idCol, "column");
        const [supportOutcome, metaOutcome] = await Promise.allSettled([
          ensureVectorSupport(adapter),
          resolveVectorColumnWithMeta(adapter, validated.table, validated.column),
        ]);
        if (supportOutcome.status === "rejected") throw supportOutcome.reason;
        if (metaOutcome.status === "rejected") throw metaOutcome.reason;
        const { columnName: targetColumn, columns } = metaOutcome.value;
        const column = sanitizeIdentifier(targetColumn);
        validateIdentifier(column, "column");

        const idColInfo = columns.find(c => c.name.toLowerCase() === idCol.toLowerCase());
        if (!idColInfo) {
          throw new ValidationError(`Column '${idCol}' does not exist in table '${table}'.`);
        }
        const actualIdCol = idColInfo.name;

        const placeholders: string[] = [];
        const flatValues: unknown[] = [];

        for (const item of validated.items) {
          const itemVectorStr = formatVector(item.vector);
          placeholders.push(`(?, STRING_TO_VECTOR('${itemVectorStr}'))`);
          flatValues.push(item.id);
        }

        const safeIdCol = escapeIdentifier(actualIdCol);
        const safeCol = escapeIdentifier(column);
        const query = `
          INSERT INTO ${escapeQualifiedTable(table)} (\`${safeIdCol}\`, \`${safeCol}\`) 
          VALUES ${placeholders.join(", ")}
          AS new_row ON DUPLICATE KEY UPDATE \`${safeCol}\` = new_row.\`${safeCol}\`
        `;

        const result = await adapter.executeQuery(query, flatValues);

        return withTokenEstimate({
          success: true,
          data: {
            stored: true,
            table: validated.table,
            count: validated.items.length,
            affectedRows: result.rowsAffected ?? 0,
          }
        });
      } catch (e) {
        return formatHandlerErrorResponse(e);
      }
    },
  };
}

export function createVectorDeleteTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_vector_delete",
    title: "Delete Vector",
    description: "Delete a vector embedding by its row identifier.",
    group: "vector",
    inputSchema: VectorDeleteSchemaBase,
    outputSchema: VectorDeleteOutputSchema,
    requiredScopes: ["write"],
    annotations: DESTRUCTIVE,
    handler: async (params: unknown) => {
      try {
        const validated = VectorDeleteSchema.parse(params);
        const table = sanitizeIdentifier(validated.table);
        validateQualifiedIdentifier(table, "table");
        const idCol = sanitizeIdentifier(validated.idColumn);
        validateIdentifier(idCol, "column");

        const [supportOutcome, descOutcome] = await Promise.allSettled([
          ensureVectorSupport(adapter),
          adapter.describeTable(table),
        ]);
        if (supportOutcome.status === "rejected") throw supportOutcome.reason;
        if (descOutcome.status === "rejected") throw descOutcome.reason;
        const tableInfo = descOutcome.value;

        // Verify this is actually a vector table before allowing deletion
        const hasVector = tableInfo.columns?.some(c => 
          c.type === 'vector' || (typeof c.type === 'string' && c.type.toLowerCase().startsWith('vector'))
        );
        if (!hasVector) {
          throw new ValidationError(`Table '${table}' has no VECTOR columns.`);
        }
        const idColInfo = tableInfo.columns?.find(c => c.name.toLowerCase() === idCol.toLowerCase());
        if (!idColInfo) {
          throw new ValidationError(`Column '${idCol}' does not exist in table '${table}'.`);
        }
        const actualIdCol = idColInfo.name;

        const safeIdCol = escapeIdentifier(actualIdCol);
        const query = `DELETE FROM ${escapeQualifiedTable(table)} WHERE \`${safeIdCol}\` = ?`;
        const result = await adapter.executeQuery(query, [validated.id]);

        if ((result.rowsAffected ?? 0) === 0) {
          return withTokenEstimate({
            success: true,
            data: {
              deleted: false,
              table: validated.table,
              id: validated.id,
            }
          });
        }

        return withTokenEstimate({
          success: true,
          data: {
            deleted: true,
            table: validated.table,
            id: validated.id,
          }
        });
      } catch (e) {
        return formatHandlerErrorResponse(e);
      }
    },
  };
}

async function handleVectorGet(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const validated = VectorGetSchema.parse(params);
    const table = sanitizeIdentifier(validated.table);
    validateQualifiedIdentifier(table, "table");
    const idCol = sanitizeIdentifier(validated.idColumn);
    validateIdentifier(idCol, "column");

    const [supportOutcome, metaOutcome] = await Promise.allSettled([
      ensureVectorSupport(adapter),
      resolveVectorColumnWithMeta(adapter, validated.table, validated.column),
    ]);
    if (supportOutcome.status === "rejected") throw supportOutcome.reason;
    if (metaOutcome.status === "rejected") throw metaOutcome.reason;
    const { columnName: targetColumn, columns } = metaOutcome.value;

    const col = sanitizeIdentifier(targetColumn);
    validateIdentifier(col, "column");

    const idColInfo = columns.find(c => c.name.toLowerCase() === idCol.toLowerCase());
    if (!idColInfo) {
      throw new ValidationError(`Column '${idCol}' does not exist in table '${table}'.`);
    }
    const actualIdCol = idColInfo.name;

    const safeIdCol = escapeIdentifier(actualIdCol);
    const safeCol = escapeIdentifier(col);
    const query = `
      SELECT \`${safeIdCol}\`, VECTOR_TO_STRING(\`${safeCol}\`) as vector_str
      FROM ${escapeQualifiedTable(table)}
      WHERE \`${safeIdCol}\` = ?
      LIMIT 1
    `;

    const result = await adapter.executeReadQuery(query, [validated.id]);

    if (!result.rows || result.rows.length === 0) {
      return withTokenEstimate({
        success: true,
        data: {
          exists: false,
          table: validated.table,
          id: validated.id
        }
      });
    }

    const row = result.rows[0];
    if (!row) {
      return withTokenEstimate({
        success: true,
        data: {
          exists: false,
          table: validated.table,
          id: validated.id
        }
      });
    }

    return withTokenEstimate({
      success: true,
      data: {
        exists: true,
        table: validated.table,
        column: targetColumn,
        id: row[actualIdCol],
        vector: typeof row['vector_str'] === 'string' && row['vector_str'] ? parseVector(row['vector_str']) : null
      }
    });
  } catch (e) {
    return formatHandlerErrorResponse(e);
  }
}

export function createVectorGetTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_vector_get",
    title: "Get Vector",
    description: "Retrieve a vector embedding by its row identifier.",
    group: "vector",
    inputSchema: VectorGetSchemaBase,
    outputSchema: VectorGetOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: (params: unknown) => handleVectorGet(adapter, params),
  };
}
