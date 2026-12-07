/**
 * MySQL Security - Sensitive Tables Discovery Tool
 *
 * Extracted from data-protection.ts for modularity.
 */

import { isRecord } from "../../../../utils/type-guards.js";
import { coerceStrictInt, escapeLikeParam } from "../../../../utils/validators.js";
import { z } from "zod";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import { SecuritySensitiveTablesOutputSchema } from "../../schemas/security.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { ValidationError } from "../../../../types/modules/errors.js";
import { READ_ONLY } from "../../../../utils/annotations.js";
import { format } from "mysql2";
import { sanitizeLogText, sanitizeLogValue } from "../../../../utils/log-sanitizer.js";

const SensitiveTablesSchemaBase = z.object({
  schema: z
    .unknown()
    .optional()
    .describe("Schema to scan. Required to prevent payload bloat."),
  database: z.unknown().optional().describe("Alias for schema"),
  db: z.unknown().optional().describe("Alias for schema"),
  table: z
    .unknown()
    .optional()
    .describe(
      "Anti-hallucination hint: This scans a schema, not a single table. Alias for schema",
    ),
  tableName: z
    .unknown()
    .optional()
    .describe(
      "Anti-hallucination hint: This scans a schema, not a single table. Alias for schema",
    ),
  patterns: z
    .unknown()
    .optional()
    .describe("Column name patterns to consider sensitive"),
  limit: z
    .unknown()
    .optional()
    .describe(
      "Maximum number of tables to return (default: 20). Set higher for full scan.",
    ),
}).strict();

const SensitiveTablesSchema = z
  .preprocess(
    (val: unknown) => {
      if (typeof val !== "object" || val === null) return val;
      const obj = { ...(isRecord(val) ? val : {}) };
      const schemaRaw =
        obj["schema"] ??
        obj["database"] ??
        obj["db"] ??
        obj["table"] ??
        obj["tableName"];
      let schema: unknown = schemaRaw;
      if (Array.isArray(schema) && schema.length > 0) {
        schema = String(schema[0]);
      }
      const patterns =
        typeof obj["patterns"] === "string" ? [obj["patterns"]] : obj["patterns"];
      for (const alias of ["database", "db", "table", "tableName"]) {
        Reflect.deleteProperty(obj, alias);
      }
      if (schema !== undefined) obj["schema"] = schema;
      else Reflect.deleteProperty(obj, "schema");
      if (patterns !== undefined) obj["patterns"] = patterns;
      else Reflect.deleteProperty(obj, "patterns");
      return obj;
    },
    z.object({
      schema: z.string().max(64).default(""),
      patterns: z
        .array(
          z.string().min(2, "Pattern must be at least 2 characters long").max(128),
        )
        .min(1, "At least one pattern must be provided")
        .max(50, "Cannot specify more than 50 patterns")
        .default([
          "password",
          "secret",
          "token",
          "key",
          "ssn",
          "credit",
          "card",
          "phone",
          "email",
          "address",
          "salary",
          "medical",
          "health",
        ]),
      limit: z
        .preprocess(coerceStrictInt, z.number().int().positive().max(100))
        .optional()
        .default(20),
    }).strict(),
  )
  .transform((data) => ({
    schema: data.schema,
    patterns: data.patterns,
    limit: data.limit,
  }));

async function scanSensitiveColumns(
  adapter: MySQLAdapter,
  schema: string,
  patterns: string[],
  limit: number,
): Promise<Record<string, unknown>> {
  const patternConditions = patterns.map(() => "COLUMN_NAME LIKE ?").join(" OR ");
  const patternParams = patterns.map((p) => `%${escapeLikeParam(p)}%`);
  const query = `
    /* mcp-force-write */ SELECT
      TABLE_NAME AS tableName,
      COLUMN_NAME AS columnName,
      DATA_TYPE AS dataType,
      COLUMN_TYPE AS columnType,
      IS_NULLABLE AS nullable,
      COLUMN_COMMENT AS comment
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = ?
      AND (${patternConditions})
    ORDER BY TABLE_NAME, COLUMN_NAME
  `;

  const result = await adapter.rawQuery(format(query, [schema, ...patternParams]));
  const tableMap = new Map<string, Record<string, unknown>[]>();
  for (const row of result.rows ?? []) {
    const tableName = sanitizeLogText(String(row["tableName"]));
    const list = tableMap.get(tableName) ?? [];
    const sanitizedRow = sanitizeLogValue(row);
    list.push(isRecord(sanitizedRow) ? sanitizedRow : row);
    tableMap.set(tableName, list);
  }

  const allItems = Array.from(tableMap.entries()).map(([table, columns]) => ({
    table,
    sensitiveColumns: columns,
    columnCount: columns.length,
  }));
  const totalAvailable = allItems.length;
  const limited = totalAvailable > limit;
  const sensitiveItems = limited ? allItems.slice(0, limit) : allItems;

  return {
    sensitiveTables: sensitiveItems,
    tableCount: sensitiveItems.length,
    totalSensitiveColumns: result.rows?.length ?? 0,
    patternsUsed: patterns,
    ...(limited ? { limited: true, totalAvailable } : {}),
  };
}

/**
 * Scan information_schema.COLUMNS for potentially sensitive columns in a schema.
 */
export function createSecuritySensitiveTablesTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_security_sensitive_tables",
    title: "MySQL Sensitive Tables",
    description: "Identify tables and columns that may contain sensitive data.",
    group: "security",
    inputSchema: SensitiveTablesSchemaBase,
    outputSchema: SecuritySensitiveTablesOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { schema, patterns, limit } = SensitiveTablesSchema.parse(params);
        if (!schema) {
          return formatHandlerErrorResponse(
            new ValidationError("Parameter 'schema' (or 'database') is required to prevent payload bloat."),
            { module: "security", tool: "mysql_security_sensitive_tables" },
          );
        }

        const [schemaCheck, data] = await Promise.all([
          adapter.rawQuery(
            format("/* mcp-force-write */ SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?", [schema]),
          ),
          scanSensitiveColumns(adapter, schema, patterns, limit),
        ]);
        if (!schemaCheck.rows || schemaCheck.rows.length === 0) {
          return formatHandlerErrorResponse(
            new ValidationError(`Schema '${schema}' does not exist.`),
            { module: "security", tool: "mysql_security_sensitive_tables" },
          );
        }

        return withTokenEstimate({ success: true, data });
      } catch (err) {
        return formatHandlerErrorResponse(err, {
          module: "security",
          tool: "mysql_security_sensitive_tables",
        });
      }
    },
  };
}
