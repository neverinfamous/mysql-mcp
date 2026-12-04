/**
 * MySQL Partitioning Tools - Info Query
 */

import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type { ToolDefinition, RequestContext } from "../../../../types/index.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  PartitionInfoSchema,
  PartitionInfoSchemaBase,
  PartitionInfoOutputSchema,
} from "../../schemas/partitioning.js";
import { READ_ONLY } from "../../../../utils/annotations.js";
import { buildTokenResponse, verifyPartitionTarget } from "./helpers.js";

export function createPartitionInfoTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_partition_info",
    title: "MySQL Partition Info",
    description: "Get partition information for a table.",
    group: "partitioning",
    inputSchema: PartitionInfoSchemaBase,
    outputSchema: PartitionInfoOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { table, summary, database } = PartitionInfoSchema.parse(params);
        const target = await verifyPartitionTarget(adapter, table, database);
        if (!target.ok) {
          return target.errorResponse;
        }

        const result = await adapter.executeReadQuery(
          `
            SELECT
                PARTITION_NAME,
                PARTITION_ORDINAL_POSITION,
                PARTITION_METHOD,
                PARTITION_EXPRESSION,
                PARTITION_DESCRIPTION,
                TABLE_ROWS,
                AVG_ROW_LENGTH,
                DATA_LENGTH,
                INDEX_LENGTH,
                CREATE_TIME,
                UPDATE_TIME
            FROM information_schema.PARTITIONS
            WHERE TABLE_SCHEMA = ${target.dbFilter}
              AND TABLE_NAME = ?
            ORDER BY PARTITION_ORDINAL_POSITION
          `,
          target.checkParams,
        );

        const firstRow = result.rows?.[0];
        if (!firstRow || firstRow["PARTITION_NAME"] === null) {
          return buildTokenResponse({
            success: true as const,
            data: { partitioned: false },
          });
        }

        const partitions = (result.rows ?? []).map((row) =>
          summary
            ? {
                PARTITION_NAME: row["PARTITION_NAME"],
                PARTITION_METHOD: row["PARTITION_METHOD"],
                PARTITION_EXPRESSION: row["PARTITION_EXPRESSION"],
                PARTITION_DESCRIPTION: row["PARTITION_DESCRIPTION"],
                TABLE_ROWS: row["TABLE_ROWS"],
              }
            : row,
        );

        return buildTokenResponse({
          success: true as const,
          data: {
            partitioned: true,
            method: firstRow["PARTITION_METHOD"],
            expression: firstRow["PARTITION_EXPRESSION"],
            partitions,
          },
        });
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}
