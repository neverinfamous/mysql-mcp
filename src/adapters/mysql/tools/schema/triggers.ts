import {
  formatHandlerErrorResponse,
  withTokenEstimate,
  stripErrorPrefix,
} from "../core/error-helpers.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import {
  MySQLMcpError,
  ErrorCategory,
  type ToolDefinition,
  type RequestContext,
} from "../../../../types/index.js";
import {
  validateQualifiedIdentifier,
  escapeQualifiedTable,
  parseQualifiedTable,
} from "../../../../utils/validators.js";
import { READ_ONLY, WRITE, DESTRUCTIVE } from "../../../../utils/annotations.js";
import { validateSqlSafety } from "../../../database-adapter/validation.js";
import { sanitizeLogValue } from "../../../../utils/log-sanitizer.js";
import {
  ListTriggersSchemaBase,
  ListTriggersSchema,
  ListTriggersOutputSchema,
  CreateTriggerSchemaBase,
  CreateTriggerSchema,
  CreateTriggerOutputSchema,
  DropTriggerSchemaBase,
  DropTriggerSchema,
  DropTriggerOutputSchema,
} from "./triggers-schemas.js";

async function assertTriggerSchemaExists(
  adapter: MySQLAdapter,
  targetSchema: string | undefined,
): Promise<void> {
  if (targetSchema === undefined || targetSchema === "") return;
  const schemaCheck = await adapter.executeReadQuery(
    "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?",
    [targetSchema],
  );
  if (schemaCheck.rows === undefined || schemaCheck.rows.length === 0) {
    throw new MySQLMcpError(
      `Schema '${targetSchema}' does not exist`,
      "DATABASE_NOT_FOUND",
      ErrorCategory.RESOURCE,
    );
  }
}

async function assertTriggerTableExists(
  adapter: MySQLAdapter,
  table: string,
  targetSchema: string | undefined,
): Promise<string> {
  let unqualifiedTable = table;
  let tableSchemaForCheck = targetSchema || null;
  const parsed = parseQualifiedTable(table);
  if (parsed.schema !== undefined) {
    tableSchemaForCheck = parsed.schema || tableSchemaForCheck;
    unqualifiedTable = parsed.table || table;
  }
  const tableCheck = await adapter.executeReadQuery(
    "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ?",
    [tableSchemaForCheck, unqualifiedTable],
  );
  if (tableCheck.rows === undefined || tableCheck.rows.length === 0) {
    throw new MySQLMcpError(
      `Table '${table}' does not exist`,
      "TABLE_NOT_FOUND",
      ErrorCategory.RESOURCE,
    );
  }
  return unqualifiedTable;
}

/**
 * List triggers
 */
export function createListTriggersTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_list_triggers",
    title: "MySQL List Triggers",
    description: "List all triggers with event timing, action, and definition.",
    group: "schema",
    inputSchema: ListTriggersSchemaBase,
    outputSchema: ListTriggersOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsedParams = ListTriggersSchema.parse(params);
        const targetSchema = parsedParams.schema;
        const table = parsedParams.table;
        const hasTable = table !== undefined && table !== "";
        const parsedTable = hasTable ? parseQualifiedTable(table) : undefined;
        const unqualifiedTable =
          parsedTable?.schema !== undefined
            ? parsedTable.table || table
            : table;

        let query = `
          SELECT
            TRIGGER_NAME as name,
            EVENT_OBJECT_TABLE as tableName,
            EVENT_MANIPULATION as event,
            ACTION_TIMING as timing,
            ACTION_STATEMENT as statement,
            DEFINER as definer,
            CREATED as created
          FROM information_schema.TRIGGERS
          WHERE TRIGGER_SCHEMA = COALESCE(?, DATABASE())
        `;
        const queryParams: unknown[] = [targetSchema || null];
        if (hasTable) {
          query += " AND EVENT_OBJECT_TABLE = ?";
          queryParams.push(unqualifiedTable);
        }
        query += ` ORDER BY EVENT_OBJECT_TABLE, ACTION_TIMING, EVENT_MANIPULATION LIMIT ${parsedParams.limit} OFFSET ${parsedParams.offset}`;

        const [, , result] = await Promise.all([
          assertTriggerSchemaExists(adapter, targetSchema),
          hasTable
            ? assertTriggerTableExists(adapter, table, targetSchema)
            : Promise.resolve(""),
          adapter.executeReadQuery(query, queryParams),
        ]);
        return withTokenEstimate({
          success: true,
          data: { triggers: sanitizeLogValue(result.rows ?? []), count: result.rows?.length ?? 0 },
        });
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}

/**
 * Create a trigger
 */
export function createCreateTriggerTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_create_trigger",
    title: "MySQL Create Trigger",
    description: "Create a new trigger.",
    group: "schema",
    inputSchema: CreateTriggerSchemaBase,
    outputSchema: CreateTriggerOutputSchema,
    requiredScopes: ["write"],
    annotations: WRITE,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsedParams = CreateTriggerSchema.parse(params);
        let name = parsedParams.name;
        const targetSchema = parsedParams.schema;
        if (targetSchema !== undefined && targetSchema !== "" && !name.includes(".")) {
          name = `${targetSchema}.${name}`;
        }
        validateQualifiedIdentifier(parsedParams.table, "table");
        validateQualifiedIdentifier(name, "trigger");
        validateSqlSafety(parsedParams.body, false, { isStoredBody: true });
        await Promise.all([
          assertTriggerSchemaExists(adapter, targetSchema),
          assertTriggerTableExists(adapter, parsedParams.table, targetSchema),
        ]);

        const fullTriggerName = escapeQualifiedTable(name);
        const fullTableName = escapeQualifiedTable(parsedParams.table);
        const ifNotExistsClause = parsedParams.ifNotExists ? "IF NOT EXISTS " : "";
        let sql = `CREATE TRIGGER ${ifNotExistsClause}${fullTriggerName} ${parsedParams.timing} ${parsedParams.event} ON ${fullTableName} FOR EACH ROW`;

        if (parsedParams.order && parsedParams.otherTrigger) {
          validateQualifiedIdentifier(parsedParams.otherTrigger, "trigger");
          sql += ` ${parsedParams.order} ${escapeQualifiedTable(parsedParams.otherTrigger)}`;
        }
        sql += ` ${parsedParams.body}`;

        try {
          await adapter.executeQuery(sql);
          adapter.clearSchemaCache();
          return withTokenEstimate({ success: true, data: { triggerName: name } });
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          if (message.toLowerCase().includes("already exists")) {
            return formatHandlerErrorResponse(new Error(`Trigger '${name}' already exists`));
          }
          if (message.includes("does not exist") && message.includes("Referenced trigger")) {
            return formatHandlerErrorResponse(
              new MySQLMcpError(stripErrorPrefix(message), "TRIGGER_NOT_FOUND", ErrorCategory.RESOURCE),
            );
          }
          return formatHandlerErrorResponse(err);
        }
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}

/**
 * Drop a trigger
 */
export function createDropTriggerTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_drop_trigger",
    title: "MySQL Drop Trigger",
    description: "Drop a trigger.",
    group: "schema",
    inputSchema: DropTriggerSchemaBase,
    outputSchema: DropTriggerOutputSchema,
    requiredScopes: ["write"],
    annotations: DESTRUCTIVE,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsedParams = DropTriggerSchema.parse(params);
        let name = parsedParams.name;
        const targetSchema = parsedParams.schema;
        if (targetSchema !== undefined && targetSchema !== "" && !name.includes(".")) {
          name = `${targetSchema}.${name}`;
        }
        validateQualifiedIdentifier(name, "trigger");

        let unqualifiedName = name;
        let schemaForCheck = targetSchema;
        const parsedName = parseQualifiedTable(name);
        if (parsedName.schema !== undefined) {
          schemaForCheck = parsedName.schema || targetSchema;
          unqualifiedName = parsedName.table || name;
        }

        const [schemaOutcome, checkOutcome] = await Promise.allSettled([
          assertTriggerSchemaExists(adapter, targetSchema),
          adapter.executeQuery(
            "SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = COALESCE(?, DATABASE()) AND TRIGGER_NAME = ?",
            [schemaForCheck ?? null, unqualifiedName],
          ),
        ]);
        if (schemaOutcome.status === "rejected") throw schemaOutcome.reason;
        if (checkOutcome.status === "rejected") throw checkOutcome.reason;
        const check = checkOutcome.value;
        if (check.rows === undefined || check.rows.length === 0) {
          if (parsedParams.ifExists) {
            return withTokenEstimate({
              success: true,
              data: { skipped: true, reason: "Trigger did not exist" },
            });
          }
          return formatHandlerErrorResponse(
            new MySQLMcpError(
              `Unknown trigger '${schemaForCheck ? schemaForCheck + "." : ""}${unqualifiedName}'`,
              "TRIGGER_NOT_FOUND",
              ErrorCategory.RESOURCE,
            ),
          );
        }

        const fullTriggerName = escapeQualifiedTable(name);
        const ifExistsClause = parsedParams.ifExists ? "IF EXISTS " : "";
        await adapter.executeQuery(`DROP TRIGGER ${ifExistsClause}${fullTriggerName}`);
        adapter.clearSchemaCache();
        return withTokenEstimate({ success: true, data: { triggerName: name } });
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}


