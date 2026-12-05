/**
 * MySQL Partitioning Tools - Mutation Operations (Add, Drop, Reorganize)
 */

import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type { ToolDefinition, RequestContext } from "../../../../types/index.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  AddPartitionSchema,
  AddPartitionSchemaBase,
  DropPartitionSchema,
  DropPartitionSchemaBase,
  ReorganizePartitionSchema,
  ReorganizePartitionSchemaBase,
  AddPartitionOutputSchema,
  DropPartitionOutputSchema,
  ReorganizePartitionOutputSchema,
} from "../../schemas/partitioning.js";
import { WRITE, DESTRUCTIVE } from "../../../../utils/annotations.js";
import {
  escapeIdentifier,
  validateIdentifier,
} from "../../../../utils/validators.js";
import {
  buildTokenResponse,
  buildValidationFailure,
  mapPartitionDdlError,
  resolveExistingPartitionMethod,
  validatePartitionValue,
  verifyPartitionTarget,
} from "./helpers.js";

function buildAddPartitionSql(
  tableRef: string,
  partitionName: string,
  partitionType: string,
  value: string,
): string | null {
  validatePartitionValue(value, partitionType);
  const safePart = `\`${escapeIdentifier(partitionName)}\``;
  const trimmedVal = value.trim();

  switch (partitionType) {
    case "RANGE":
    case "RANGE COLUMNS":
      return `ALTER TABLE ${tableRef} ADD PARTITION (PARTITION ${safePart} VALUES LESS THAN (${trimmedVal}))`;
    case "LIST":
    case "LIST COLUMNS":
      return `ALTER TABLE ${tableRef} ADD PARTITION (PARTITION ${safePart} VALUES IN (${trimmedVal}))`;
    case "HASH":
    case "KEY":
      return `ALTER TABLE ${tableRef} ADD PARTITION PARTITIONS ${trimmedVal}`;
    default:
      return null;
  }
}

export function createAddPartitionTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_add_partition",
    title: "MySQL Add Partition",
    description: "Add a new partition to a partitioned table.",
    group: "partitioning",
    inputSchema: AddPartitionSchemaBase,
    outputSchema: AddPartitionOutputSchema,
    requiredScopes: ["admin"],
    annotations: WRITE,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { table, partitionName, partitionType, value, database } =
          AddPartitionSchema.parse(params);

        validateIdentifier(partitionName, "partition");
        const target = await verifyPartitionTarget(
          adapter,
          table,
          database,
          partitionType === undefined,
        );
        if (!target.ok) {
          return target.errorResponse;
        }

        const resolvedType =
          partitionType ??
          target.partitionMethod ??
          (await resolveExistingPartitionMethod(
            adapter,
            target.dbFilter,
            target.checkParams,
          ));

        const sql = buildAddPartitionSql(
          target.tableRef,
          partitionName,
          resolvedType,
          value,
        );
        if (sql === null) {
          return buildValidationFailure(`Unsupported partition type: ${resolvedType}`);
        }

        try {
          await adapter.executeQuery(sql);
          adapter.clearSchemaCache();
          return buildTokenResponse({
            success: true as const,
            data: { table, partitionName },
          });
        } catch (error) {
          const mapped = mapPartitionDdlError(error, table, {
            partitionLabel: partitionName,
          });
          return mapped ?? formatHandlerErrorResponse(error);
        }
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}

export function createDropPartitionTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_drop_partition",
    title: "MySQL Drop Partition",
    description:
      "Drop a partition from a partitioned table. Warning: This deletes all data in the partition!",
    group: "partitioning",
    inputSchema: DropPartitionSchemaBase,
    outputSchema: DropPartitionOutputSchema,
    requiredScopes: ["admin"],
    annotations: DESTRUCTIVE,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { table, partitionName, database } =
          DropPartitionSchema.parse(params);

        for (const part of partitionName) {
          validateIdentifier(part, "partition");
        }

        const target = await verifyPartitionTarget(adapter, table, database);
        if (!target.ok) {
          return target.errorResponse;
        }

        try {
          const partitionsList = partitionName
            .map((p) => `\`${escapeIdentifier(p)}\``)
            .join(", ");

          await adapter.executeQuery(
            `ALTER TABLE ${target.tableRef} DROP PARTITION ${partitionsList}`,
          );

          adapter.clearSchemaCache();
          return buildTokenResponse({
            success: true as const,
            data: {
              table,
              partitionName,
              warning: "All data in this partition has been deleted",
            },
          });
        } catch (error) {
          const mapped = mapPartitionDdlError(error, table, {
            partitionLabel: partitionName.join(", "),
          });
          return mapped ?? formatHandlerErrorResponse(error);
        }
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}

export function createReorganizePartitionTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_reorganize_partition",
    title: "MySQL Reorganize Partition",
    description: "Reorganize partitions by splitting or merging them.",
    group: "partitioning",
    inputSchema: ReorganizePartitionSchemaBase,
    outputSchema: ReorganizePartitionOutputSchema,
    requiredScopes: ["admin"],
    annotations: WRITE,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { table, fromPartitions, partitionType, toPartitions, database } =
          ReorganizePartitionSchema.parse(params);

        for (const p of fromPartitions) {
          validateIdentifier(p, "partition");
        }
        for (const p of toPartitions) {
          validateIdentifier(p.name, "partition");
        }

        const target = await verifyPartitionTarget(
          adapter,
          table,
          database,
          partitionType === undefined,
        );
        if (!target.ok) {
          return target.errorResponse;
        }

        const resolvedType =
          partitionType ??
          target.partitionMethod ??
          (await resolveExistingPartitionMethod(
            adapter,
            target.dbFilter,
            target.checkParams,
          ));

        const isRange =
          resolvedType === "RANGE" || resolvedType === "RANGE COLUMNS";
        const fromList = fromPartitions
          .map((p) => `\`${escapeIdentifier(p)}\``)
          .join(", ");
        const toList = toPartitions
          .map((p) => {
            validatePartitionValue(p.value, resolvedType);
            const kw = isRange ? "VALUES LESS THAN" : "VALUES IN";
            return `PARTITION \`${escapeIdentifier(p.name)}\` ${kw} (${p.value.trim()})`;
          })
          .join(", ");

        const sql = `ALTER TABLE ${target.tableRef} REORGANIZE PARTITION ${fromList} INTO (${toList})`;

        try {
          await adapter.executeQuery(sql);
          adapter.clearSchemaCache();
          return buildTokenResponse({
            success: true as const,
            data: {
              table,
              fromPartitions,
              toPartitions: toPartitions.map((p) => p.name),
            },
          });
        } catch (error) {
          const mapped = mapPartitionDdlError(error, table, {
            listErrorMessage: `One or more source partitions (${fromPartitions.join(", ")}) do not exist on table '${table}'`,
            dupErrorMessage: "One of the specified partition names already exists",
          });
          return mapped ?? formatHandlerErrorResponse(error);
        }
      } catch (err: unknown) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}
