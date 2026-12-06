/**
 * MySQL sys Schema Tools - Performance Analysis
 *
 * Tools for analyzing statement execution, wait events, and I/O.
 * 3 tools: statement_summary, wait_summary, io_summary.
 */

import { z } from "zod";
import { toRecord } from "../../../../utils/type-guards.js";
import { copyWithoutAliases } from "../../schemas/preprocess/core.js";
import { coerceStrictInt } from "../../../../utils/validators.js";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import {
  SysStatementSummaryOutputSchema,
  SysWaitSummaryOutputSchema,
  SysIoSummaryOutputSchema,
} from "../../schemas/sysschema.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import {
  ValidationError,
  type ToolDefinition,
  type RequestContext,
} from "../../../../types/index.js";
import { READ_ONLY } from "../../../../utils/annotations.js";
import {
  cleanLatencyRow,
  cleanIOMetricRow,
  buildWaitSummaryQuery,
  buildIOSummaryQuery,
} from "./performance-helpers.js";


const VALID_ORDER_BY: readonly string[] = [
  "total_latency",
  "exec_count",
  "avg_latency",
  "rows_sent",
  "rows_examined",
];

const StatementSummarySchemaBase = z.object({
  orderBy: z.string().max(64).optional().describe("Order results by. Anti-Hallucination: Pass 'orderBy', not 'sort' or 'order'."),
  order: z.string().max(64).optional().describe("Alias for orderBy"),
  sort: z.string().max(64).optional().describe("Alias for orderBy"),
  sortBy: z.string().max(64).optional().describe("Alias for orderBy"),
  sort_by: z.string().max(64).optional().describe("Alias for orderBy"),
  order_by: z.string().max(64).optional().describe("Alias for orderBy"),
  limit: z.union([z.number(), z.string().max(16)]).optional().describe("Maximum number of results"),
  max: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for limit"),
  count: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for limit"),
}).strict();

const STATEMENT_SUMMARY_STRIP_SET: ReadonlySet<string> = new Set([
  "orderBy", "order_by", "sortBy", "sort_by", "order", "sort", "limit", "max", "count",
]);
const WAIT_IO_SUMMARY_STRIP_SET: ReadonlySet<string> = new Set([
  "type", "waitType", "wait_type", "ioType", "io_type", "limit", "max", "count",
]);

const StatementSummarySchema = z.preprocess(
  (val: unknown) => {
    if (val === undefined || val === null || typeof val !== "object") {
      return val;
    }
    const raw = toRecord(val);
    const resolvedOrderBy = raw["orderBy"] ?? raw["order_by"] ?? raw["sortBy"] ?? raw["sort_by"] ?? raw["order"] ?? raw["sort"];
    const resolvedLimit = raw["limit"] ?? raw["max"] ?? raw["count"];
    const v = copyWithoutAliases(raw, STATEMENT_SUMMARY_STRIP_SET);
    if (resolvedOrderBy !== undefined) v["orderBy"] = resolvedOrderBy;
    if (resolvedLimit !== undefined) v["limit"] = resolvedLimit;
    return v;
  },
  z.object({
    orderBy: z.string().max(64).toLowerCase().default("total_latency"),
    limit: z.preprocess(coerceStrictInt, z.number().int().positive().max(1000)).default(5),
  }).strict()
);

const VALID_WAIT_TYPES: readonly string[] = [
  "global",
  "by_host",
  "by_user",
  "by_instance",
];

const WaitSummarySchemaBase = z.object({
  type: z.string().max(64).optional().describe("Type of wait summary. Anti-Hallucination: Valid values are 'global', 'by_host', 'by_user', 'by_instance'."),
  waitType: z.string().max(64).optional().describe("Alias for type"),
  wait_type: z.string().max(64).optional().describe("Alias for type"),
  limit: z.union([z.number(), z.string().max(16)]).optional().describe("Maximum number of results"),
  max: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for limit"),
  count: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for limit"),
}).strict();

const WaitSummarySchema = z.preprocess(
  (val: unknown) => {
    if (val === undefined || val === null || typeof val !== "object") {
      return val;
    }
    const raw = toRecord(val);
    const resolvedType = raw["type"] ?? raw["waitType"] ?? raw["wait_type"];
    const resolvedLimit = raw["limit"] ?? raw["max"] ?? raw["count"];
    const v = copyWithoutAliases(raw, WAIT_IO_SUMMARY_STRIP_SET);
    if (resolvedType !== undefined) v["type"] = resolvedType;
    if (resolvedLimit !== undefined) v["limit"] = resolvedLimit;
    return v;
  },
  z.object({
    type: z.string().max(64).toLowerCase().default("global"),
    limit: z.preprocess(coerceStrictInt, z.number().int().positive().max(1000)).default(5),
  }).strict()
);

const VALID_IO_TYPES: readonly string[] = ["file", "table", "global"];

const IOSummarySchemaBase = z.object({
  type: z.string().max(64).optional().describe("Type of I/O summary. Anti-Hallucination: Valid values are 'file', 'table', 'global'."),
  ioType: z.string().max(64).optional().describe("Alias for type"),
  io_type: z.string().max(64).optional().describe("Alias for type"),
  limit: z.union([z.number(), z.string().max(16)]).optional().describe("Maximum number of results"),
  max: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for limit"),
  count: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for limit"),
}).strict();

const IOSummarySchema = z.preprocess(
  (val: unknown) => {
    if (val === undefined || val === null || typeof val !== "object") {
      return val;
    }
    const raw = toRecord(val);
    const resolvedType = raw["type"] ?? raw["ioType"] ?? raw["io_type"];
    const resolvedLimit = raw["limit"] ?? raw["max"] ?? raw["count"];
    const v = copyWithoutAliases(raw, WAIT_IO_SUMMARY_STRIP_SET);
    if (resolvedType !== undefined) v["type"] = resolvedType;
    if (resolvedLimit !== undefined) v["limit"] = resolvedLimit;
    return v;
  },
  z.object({
    type: z.string().max(64).toLowerCase().default("table"),
    limit: z.preprocess(coerceStrictInt, z.number().int().positive().max(1000)).default(5),
  }).strict()
);

/**
 * Get statement execution summary
 */
export function createSysStatementSummaryTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_sys_statement_summary",
    title: "MySQL Statement Summary",
    description:
      "Get statement execution statistics including latency and row counts from sys schema.",
    group: "sysschema",
    inputSchema: StatementSummarySchemaBase,
    outputSchema: SysStatementSummaryOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { orderBy, limit } = StatementSummarySchema.parse(params);
        if (!VALID_ORDER_BY.includes(orderBy)) {
          return formatHandlerErrorResponse(
            new ValidationError(
              `Invalid orderBy: '${orderBy}' — expected one of: ${VALID_ORDER_BY.join(", ")}`,
            ),
          );
        }

        const actualLimit = Math.min(limit, 100);
        const query = `
          (SELECT query, db, exec_count, total_latency, avg_latency, rows_sent,
            ROUND(rows_sent_avg) AS rows_sent_avg, rows_examined,
            ROUND(rows_examined_avg) AS rows_examined_avg, full_scan
           FROM sys.x$statement_analysis
           ORDER BY ${orderBy} DESC
           LIMIT ${String(actualLimit)})`;

        const result = await adapter.executeReadQuery(query);
        return withTokenEstimate({
          success: true,
          data: {
            rows: (result.rows ?? []).map(cleanLatencyRow),
            orderedBy: orderBy,
            count: result.rows?.length ?? 0,
          },
        });
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}

/**
 * Get wait event summary
 */
export function createSysWaitSummaryTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_sys_wait_summary",
    title: "MySQL Wait Summary",
    description:
      "Get wait event summary for performance analysis from sys schema.",
    group: "sysschema",
    inputSchema: WaitSummarySchemaBase,
    outputSchema: SysWaitSummaryOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { type, limit } = WaitSummarySchema.parse(params);
        if (!VALID_WAIT_TYPES.includes(type)) {
          return formatHandlerErrorResponse(
            new ValidationError(
              `Invalid type: '${type}' — expected one of: ${VALID_WAIT_TYPES.join(", ")}`,
            ),
          );
        }

        const query = buildWaitSummaryQuery(type, Math.min(limit, 100));
        const result = await adapter.executeReadQuery(query);
        return withTokenEstimate({
          success: true,
          data: {
            rows: (result.rows ?? []).map(cleanLatencyRow),
            type,
            count: result.rows?.length ?? 0,
          },
        });
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}

/**
 * Get I/O summary
 */
export function createSysIOSummaryTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_sys_io_summary",
    title: "MySQL I/O Summary",
    description:
      "Get I/O usage summary by file, table, or global from sys schema.",
    group: "sysschema",
    inputSchema: IOSummarySchemaBase,
    outputSchema: SysIoSummaryOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { type, limit } = IOSummarySchema.parse(params);
        if (!VALID_IO_TYPES.includes(type)) {
          return formatHandlerErrorResponse(
            new ValidationError(
              `Invalid type: '${type}' — expected one of: ${VALID_IO_TYPES.join(", ")}`,
            ),
          );
        }

        const query = buildIOSummaryQuery(type, Math.min(limit, 100));
        const result = await adapter.executeReadQuery(query);
        return withTokenEstimate({
          success: true,
          data: {
            rows: (result.rows ?? []).map((row) => cleanIOMetricRow(type, row)),
            type,
            count: result.rows?.length ?? 0,
          },
        });
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}
