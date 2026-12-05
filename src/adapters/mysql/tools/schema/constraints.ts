import { isRecord } from "../../../../utils/type-guards.js";
import { z } from "zod";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";

import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import {
  MySQLMcpError,
  ErrorCategory,
} from "../../../../types/index.js";
import { BaseOutputSchema } from "../../schemas/output-schemas.js";
import { READ_ONLY } from "../../../../utils/annotations.js";
import { parseQualifiedTable } from "../../../../utils/validators.js";
import { sanitizeLogValue } from "../../../../utils/log-sanitizer.js";

const ListConstraintsSchemaBase = z.object({
  table: z.string().max(130).optional().describe("Table name"),
  tableName: z.string().max(130).optional().describe("Alias for table name"),
  name: z.string().max(130).optional().describe("Alias for table name"),
  schema: z.string().max(64).optional().describe("Schema name (defaults to current database)"),
  database: z.string().max(64).optional().describe("Alias for schema"),
  type: z.string().max(32).optional().describe("Filter by constraint type"),
}).strict();

const CONSTRAINT_TABLE_KEYS = ["table", "tableName", "name"] as const;
const CONSTRAINT_SCHEMA_KEYS = ["schema", "database"] as const;

const extractNestedString = (
  v: unknown,
  allowedKeys: readonly string[],
): string | undefined => {
  if (typeof v === "string") return v === "" ? undefined : v;
  if (typeof v === "object" && v !== null) {
    const inner = isRecord(v) ? v : {};
    for (const key of allowedKeys) {
      const extracted = inner[key];
      if (typeof extracted === "string" && extracted !== "") return extracted;
    }
  }
  return undefined;
};

const ListConstraintsSchema = z.preprocess(
  (val: unknown) => {
    if (typeof val === "object" && val !== null) {
      const obj = { ...(isRecord(val) ? val : {}) };
      const table =
        extractNestedString(obj["table"], CONSTRAINT_TABLE_KEYS) ??
        extractNestedString(obj["tableName"], CONSTRAINT_TABLE_KEYS) ??
        extractNestedString(obj["name"], CONSTRAINT_TABLE_KEYS);
      const schema =
        extractNestedString(obj["schema"], CONSTRAINT_SCHEMA_KEYS) ??
        extractNestedString(obj["database"], CONSTRAINT_SCHEMA_KEYS);
      for (const alias of ['tableName', 'name', 'database']) {
        Reflect.deleteProperty(obj, alias);
      }
      if (table !== undefined) obj['table'] = table;
      else Reflect.deleteProperty(obj, 'table');
      if (schema !== undefined) obj['schema'] = schema;
      else Reflect.deleteProperty(obj, 'schema');
      return obj;
    }
    return val;
  },
  z.object({
    table: z.string().max(130).default("").describe("Table name"),
    schema: z.string().max(64).optional(),
    type: z
      .enum(["PRIMARY KEY", "FOREIGN KEY", "UNIQUE", "CHECK"])
      .optional()
      .describe("Filter by constraint type"),
  }).strict()
).refine((data) => data.table !== "", {
  message: "table (or tableName/name alias) is required",
});

const ListConstraintsOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    constraints: z.array(z.record(z.string(), z.unknown())),
    count: z.number(),
  }).optional()
});

const LIST_CONSTRAINTS_BASE_SQL = `
      SELECT
          tc.CONSTRAINT_NAME as name,
          tc.CONSTRAINT_TYPE as type,
          tc.TABLE_NAME as tableName,
          GROUP_CONCAT(kcu.COLUMN_NAME ORDER BY kcu.ORDINAL_POSITION) as columns,
          kcu.REFERENCED_TABLE_NAME as referencedTable,
          GROUP_CONCAT(kcu.REFERENCED_COLUMN_NAME ORDER BY kcu.ORDINAL_POSITION) as referencedColumns,
          rc.UPDATE_RULE as onUpdate,
          rc.DELETE_RULE as onDelete
      FROM information_schema.TABLE_CONSTRAINTS tc
      LEFT JOIN information_schema.KEY_COLUMN_USAGE kcu
          ON tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
          AND tc.TABLE_SCHEMA = kcu.TABLE_SCHEMA
          AND tc.TABLE_NAME = kcu.TABLE_NAME
      LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS rc
          ON tc.CONSTRAINT_NAME = rc.CONSTRAINT_NAME
          AND tc.TABLE_SCHEMA = rc.CONSTRAINT_SCHEMA
      WHERE tc.TABLE_SCHEMA = COALESCE(?, DATABASE())
        AND tc.TABLE_NAME = ?
    `;

async function executeListConstraints(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { table, schema, type } = ListConstraintsSchema.parse(params);

    const parsed = parseQualifiedTable(table);
    let schemaName: string | null = schema ?? null;
    let tableName = table;

    if (parsed.schema !== undefined) {
      schemaName = parsed.schema;
      tableName = parsed.table;
    }

    const hasSchema = schemaName !== null && schemaName !== "";
    const [schemaCheck, existsResult] = await Promise.all([
      hasSchema
        ? adapter.executeReadQuery(
            "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?",
            [schemaName],
          )
        : Promise.resolve(null),
      adapter.executeReadQuery(
        `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ?`,
        [schemaName, tableName],
      ),
    ]);

    if (hasSchema && (schemaCheck?.rows === undefined || schemaCheck.rows.length === 0)) {
      return formatHandlerErrorResponse(
        new MySQLMcpError(
          `Schema '${schemaName}' does not exist`,
          "DATABASE_NOT_FOUND",
          ErrorCategory.RESOURCE,
        ),
      );
    }

    if (existsResult.rows === undefined || existsResult.rows.length === 0) {
      return formatHandlerErrorResponse(
        new MySQLMcpError(
          `Table '${tableName}' does not exist`,
          "TABLE_NOT_FOUND",
          ErrorCategory.RESOURCE,
        ),
      );
    }

    let query = LIST_CONSTRAINTS_BASE_SQL;

    const queryParams: unknown[] = [schemaName, tableName];
    if (type) {
      query += " AND tc.CONSTRAINT_TYPE = ?";
      queryParams.push(type);
    }
    query +=
      " GROUP BY tc.CONSTRAINT_NAME, tc.CONSTRAINT_TYPE, tc.TABLE_NAME, kcu.REFERENCED_TABLE_NAME, rc.UPDATE_RULE, rc.DELETE_RULE";
    query += " ORDER BY tc.CONSTRAINT_TYPE, tc.CONSTRAINT_NAME";

    const result = await adapter.executeReadQuery(query, queryParams);
    return withTokenEstimate({
      success: true,
      data: {
        constraints: sanitizeLogValue(result.rows ?? []),
        count: result.rows?.length ?? 0,
      },
    });
  } catch (err) {
    return formatHandlerErrorResponse(err);
  }
}

/**
 * List constraints
 */
export function createListConstraintsTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_list_constraints",
    title: "MySQL List Constraints",
    description:
      "List all constraints (primary key, foreign key, unique, check) for a table.",
    group: "schema",
    inputSchema: ListConstraintsSchemaBase,
    outputSchema: ListConstraintsOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) =>
      executeListConstraints(adapter, params),
  };
}
