import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import {
  validateQualifiedIdentifier,
  escapeQualifiedTable,
  validateIdentifier,
} from "../../../../utils/validators.js";
import { DESTRUCTIVE, READ_ONLY, WRITE } from "../../../../utils/annotations.js";
import { validateSqlSafety } from "../../../database-adapter/validation.js";
import { sanitizeLogValue } from "../../../../utils/log-sanitizer.js";
import {
  ListViewsSchemaBase,
  ListViewsSchema,
  ListViewsOutputSchema,
  CreateViewSchemaBase,
  CreateViewSchema,
  CreateViewOutputSchema,
  DropViewSchemaBase,
  DropViewSchema,
  DropViewOutputSchema,
} from "./views-schemas.js";

async function assertSchemaExistsIfProvided(
  adapter: MySQLAdapter,
  targetSchema: string | undefined,
): Promise<void> {
  if (targetSchema === undefined || targetSchema === "") return;
  validateIdentifier(targetSchema, "schema");
  const schemaCheck = await adapter.executeReadQuery(
    "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?",
    [targetSchema],
  );
  if (schemaCheck.rows === undefined || schemaCheck.rows.length === 0) {
    throw new Error(`Schema '${targetSchema}' does not exist`);
  }
}

/**
 * List all views
 */
export function createListViewsTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_list_views",
    title: "MySQL List Views",
    description:
      "List all views with their definitions, security type, and check option.",
    group: "schema",
    inputSchema: ListViewsSchemaBase,
    outputSchema: ListViewsOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsedParams = ListViewsSchema.parse(params);
        const targetSchema = parsedParams.schema;
        await assertSchemaExistsIfProvided(adapter, targetSchema);

        let query = `
          SELECT
            TABLE_NAME as name,
            VIEW_DEFINITION as definition,
            DEFINER as definer,
            SECURITY_TYPE as securityType,
            CHECK_OPTION as checkOption,
            IS_UPDATABLE as isUpdatable
          FROM information_schema.VIEWS
          WHERE TABLE_SCHEMA = COALESCE(?, DATABASE())
        `;
        const queryParams: unknown[] = [targetSchema ?? null];
        if (parsedParams.pattern) {
          query += " AND TABLE_NAME LIKE ?";
          queryParams.push(parsedParams.pattern);
        }
        query += ` ORDER BY TABLE_NAME LIMIT ${parsedParams.limit} OFFSET ${parsedParams.offset}`;

        const result = await adapter.executeReadQuery(query, queryParams);
        return withTokenEstimate({
          success: true,
          data: {
            views: sanitizeLogValue(result.rows ?? []),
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
 * Create a view
 */
export function createCreateViewTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_create_view",
    title: "MySQL Create View",
    description:
      "Create or replace a view with specified algorithm and check option.",
    group: "schema",
    inputSchema: CreateViewSchemaBase,
    outputSchema: CreateViewOutputSchema,
    requiredScopes: ["write"],
    annotations: WRITE,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsedParams = CreateViewSchema.parse(params);
        let name = parsedParams.name;
        const targetSchema = parsedParams.schema;
        await assertSchemaExistsIfProvided(adapter, targetSchema);
        if (targetSchema !== undefined && targetSchema !== "" && !name.includes(".")) {
          name = `${targetSchema}.${name}`;
        }
        validateQualifiedIdentifier(name, "view");
        validateSqlSafety(parsedParams.definition, true);

        const fullViewName = escapeQualifiedTable(name);
        const createClause = parsedParams.orReplace ? "CREATE OR REPLACE" : "CREATE";
        const securityClause = parsedParams.security ? ` SQL SECURITY ${parsedParams.security}` : "";
        let sql = `${createClause} ALGORITHM=${parsedParams.algorithm}${securityClause} VIEW ${fullViewName} AS ${parsedParams.definition}`;
        if (parsedParams.checkOption !== "NONE") {
          sql += ` WITH ${parsedParams.checkOption} CHECK OPTION`;
        }

        try {
          await adapter.executeQuery(sql);
          adapter.clearSchemaCache();
          return withTokenEstimate({ success: true, data: { viewName: name } });
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          if (message.toLowerCase().includes("already exists")) {
            return formatHandlerErrorResponse(new Error(`View '${name}' already exists`));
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
 * Drop a view
 */
export function createDropViewTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_drop_view",
    title: "MySQL Drop View",
    description: "Drop a view.",
    group: "schema",
    inputSchema: DropViewSchemaBase,
    outputSchema: DropViewOutputSchema,
    requiredScopes: ["write"],
    annotations: DESTRUCTIVE,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsedParams = DropViewSchema.parse(params);
        let name = parsedParams.name;
        const targetSchema = parsedParams.schema;
        if (targetSchema !== undefined && targetSchema !== "" && !name.includes(".")) {
          name = `${targetSchema}.${name}`;
        }
        validateQualifiedIdentifier(name, "view");

        let unqualifiedName = name;
        let schemaForCheck = targetSchema;
        if (name.includes(".")) {
          const parts = name.split(".");
          schemaForCheck = parts[0] || targetSchema;
          unqualifiedName = parts[1] || name;
        }

        const checkQuery =
          "SELECT TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ?";
        const [schemaOutcome, checkOutcome] = await Promise.allSettled([
          assertSchemaExistsIfProvided(adapter, targetSchema),
          adapter.executeQuery(checkQuery, [schemaForCheck ?? null, unqualifiedName]),
        ]);
        if (schemaOutcome.status === "rejected") throw schemaOutcome.reason;
        if (checkOutcome.status === "rejected") throw checkOutcome.reason;
        const check = checkOutcome.value;
        const row = check.rows?.[0];

        if (row) {
          if (String(row["TABLE_TYPE"]) !== "VIEW") {
            return formatHandlerErrorResponse(
              new Error(`'${schemaForCheck ? schemaForCheck + "." : ""}${unqualifiedName}' is not VIEW`),
            );
          }
        } else if (parsedParams.ifExists) {
          return withTokenEstimate({
            success: true,
            data: { skipped: true, reason: "View did not exist" },
          });
        } else {
          return formatHandlerErrorResponse(
            new Error(`Unknown table '${schemaForCheck ? schemaForCheck + "." : ""}${unqualifiedName}'`),
          );
        }

        const fullViewName = escapeQualifiedTable(name);
        const ifExistsClause = parsedParams.ifExists ? "IF EXISTS " : "";
        await adapter.executeQuery(`DROP VIEW ${ifExistsClause}${fullViewName}`);
        adapter.clearSchemaCache();
        return withTokenEstimate({ success: true, data: { viewName: name } });
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}
