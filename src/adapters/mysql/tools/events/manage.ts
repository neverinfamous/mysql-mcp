/**
 * MySQL Event Scheduler Tools - Management Operations (Create, Alter, Drop)
 */

import { ZodError } from "zod";
import { ValidationError, QueryError } from "../../../../types/modules/errors.js";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import {
  EventCreateSchemaBase,
  EventCreateSchema,
  EventAlterSchemaBase,
  EventAlterSchema,
  EventDropSchemaBase,
  EventDropSchema,
  EventCreateOutputSchema,
  EventAlterOutputSchema,
  EventDropOutputSchema,
} from "../../schemas/events.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type { ToolDefinition, RequestContext } from "../../../../types/index.js";
import { WRITE, DESTRUCTIVE } from "../../../../utils/annotations.js";
import { escapeIdentifier, escapeSqlStringLiteral, validateIdentifier } from "../../../../utils/validators.js";
import { validateSqlSafety } from "../../../database-adapter/validation.js";

const EVERY_SCHEDULE_PATTERN =
  /^EVERY\s+\d+\s+(?:SECOND|MINUTE|HOUR|DAY|WEEK|MONTH|QUARTER|YEAR|YEAR_MONTH|DAY_HOUR|DAY_MINUTE|DAY_SECOND|HOUR_MINUTE|HOUR_SECOND|MINUTE_SECOND)S?(?:\s+STARTS\s+(?:'[^';\\]*(?:\\.[^';\\]*)*'|CURRENT_TIMESTAMP(?:\(\d*\))?(?:\s*\+\s*INTERVAL\s+\d+\s+[A-Z_]+)?))?(?:\s+ENDS\s+(?:'[^';\\]*(?:\\.[^';\\]*)*'|CURRENT_TIMESTAMP(?:\(\d*\))?(?:\s*\+\s*INTERVAL\s+\d+\s+[A-Z_]+)?))?$/i;

const AT_SCHEDULE_PATTERN =
  /^AT\s+(?:'[^';\\]*(?:\\.[^';\\]*)*'|CURRENT_TIMESTAMP(?:\(\d*\))?)(?:\s*\+\s*INTERVAL\s+\d+\s+[A-Z_]+)*$/i;

const DANGEROUS_SCHEDULE_RE = /(?:;|--|\/\*|\*\/|#|\bDO\b|\bUNION\b|\bSELECT\b)/i;

function validateEventSchedule(schedule: string): void {
  const trimmed = schedule.trim();
  if (DANGEROUS_SCHEDULE_RE.test(trimmed)) {
    throw new ValidationError("Invalid or unsafe characters in event schedule");
  }
  if (!EVERY_SCHEDULE_PATTERN.test(trimmed) && !AT_SCHEDULE_PATTERN.test(trimmed)) {
    throw new ValidationError("Invalid schedule format");
  }
}

export function createEventCreateTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_event_create",
    title: "MySQL Create Event",
    description:
      "Create a scheduled event (one-time or recurring) to execute SQL at specified times.",
    group: "events",
    inputSchema: EventCreateSchemaBase,
    outputSchema: EventCreateOutputSchema,
    requiredScopes: ["admin"],
    annotations: WRITE,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const {
          name,
          schedule,
          body,
          onCompletion,
          status,
          comment,
          ifNotExists,
        } = EventCreateSchema.parse(params);

        validateIdentifier(name, "event");
        validateEventSchedule(schedule);
        validateSqlSafety(body, false, { isStoredBody: true });

        if (ifNotExists) {
          const existsCheck = await adapter.executeQuery(
            "(SELECT EVENT_NAME FROM information_schema.EVENTS WHERE EVENT_SCHEMA = DATABASE() AND EVENT_NAME = ?)",
            [name],
          );
          if (existsCheck.rows && existsCheck.rows.length > 0) {
            return withTokenEstimate({
              success: true,
              data: { eventName: name, skipped: true, reason: "Event already exists" },
            });
          }
        }

        const ifNotExistsClause = ifNotExists ? "IF NOT EXISTS " : "";
        let sql = `CREATE EVENT ${ifNotExistsClause}\`${escapeIdentifier(name)}\`\nON SCHEDULE ${schedule.trim()}`;
        sql += `\nON COMPLETION ${onCompletion}`;
        sql += `\n${status}`;

        if (comment) {
          sql += `\nCOMMENT '${escapeSqlStringLiteral(comment)}'`;
        }

        sql += `\nDO ${body}`;

        await adapter.executeQuery(sql);
        if (typeof adapter.clearSchemaCache === "function") {
          adapter.clearSchemaCache();
        }
        return withTokenEstimate({ success: true, data: { eventName: name } });
      } catch (error: unknown) {
        if (error instanceof ZodError) {
          return formatHandlerErrorResponse(error);
        }
        const message = error instanceof Error ? error.message : String(error);
        if (message.toLowerCase().includes("already exists")) {
          return formatHandlerErrorResponse(new QueryError("Event already exists"));
        }
        return formatHandlerErrorResponse(error);
      }
    },
  };
}

export function createEventAlterTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_event_alter",
    title: "MySQL Alter Event",
    description:
      "Modify an existing scheduled event schedule, body, or status.",
    group: "events",
    inputSchema: EventAlterSchemaBase,
    outputSchema: EventAlterOutputSchema,
    requiredScopes: ["admin"],
    annotations: WRITE,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { name, newName, schedule, body, onCompletion, status, comment } =
          EventAlterSchema.parse(params);

        validateIdentifier(name, "event");
        if (schedule !== undefined && schedule !== "") {
          validateEventSchedule(schedule);
        }

        const clauses: string[] = [];
        if (schedule !== undefined && schedule !== "") {
          clauses.push(`ON SCHEDULE ${schedule.trim()}`);
        }
        if (onCompletion !== undefined) {
          clauses.push(`ON COMPLETION ${onCompletion}`);
        }
        if (newName !== undefined && newName !== "") {
          if (newName === name) {
            return formatHandlerErrorResponse(
              new ValidationError("New event name cannot be the same as the current name"),
            );
          }
          validateIdentifier(newName, "event");
          clauses.push(`RENAME TO \`${escapeIdentifier(newName)}\``);
        }
        if (status !== undefined) {
          clauses.push(status);
        }
        if (comment !== undefined) {
          clauses.push(`COMMENT '${escapeSqlStringLiteral(comment)}'`);
        }
        if (body !== undefined && body !== "") {
          validateSqlSafety(body, false, { isStoredBody: true });
          clauses.push(`DO ${body}`);
        }
        if (clauses.length === 0) {
          return formatHandlerErrorResponse(new ValidationError("No modifications specified"));
        }

        const sql = `ALTER EVENT \`${escapeIdentifier(name)}\`\n${clauses.join("\n")}`;
        await adapter.executeQuery(sql);
        if (typeof adapter.clearSchemaCache === "function") {
          adapter.clearSchemaCache();
        }
        return withTokenEstimate({
          success: true,
          data: { eventName: newName ?? name },
        });
      } catch (error: unknown) {
        if (error instanceof ZodError) {
          return formatHandlerErrorResponse(error);
        }
        const message = error instanceof Error ? error.message : String(error);
        if (message.toLowerCase().includes("unknown event")) {
          return formatHandlerErrorResponse(new QueryError("Event does not exist"));
        }
        return formatHandlerErrorResponse(error);
      }
    },
  };
}

export function createEventDropTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_event_drop",
    title: "MySQL Drop Event",
    description: "Remove a scheduled event.",
    group: "events",
    inputSchema: EventDropSchemaBase,
    outputSchema: EventDropOutputSchema,
    requiredScopes: ["admin"],
    annotations: DESTRUCTIVE,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { name, ifExists, schema } = EventDropSchema.parse(params);

        validateIdentifier(name, "event");
        const hasSchema = schema !== undefined && schema !== "";
        if (hasSchema) {
          validateIdentifier(schema, "schema");
        }

        const [schemaCheck, existsCheck] = await Promise.all([
          hasSchema
            ? adapter.executeQuery(
                "(SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?)",
                [schema],
              )
            : Promise.resolve(null),
          ifExists
            ? adapter.executeQuery(
                "(SELECT EVENT_NAME FROM information_schema.EVENTS WHERE EVENT_SCHEMA = COALESCE(?, DATABASE()) AND EVENT_NAME = ?)",
                [schema ?? null, name],
              )
            : Promise.resolve(null),
        ]);

        if (hasSchema && (!schemaCheck?.rows || schemaCheck.rows.length === 0)) {
          return formatHandlerErrorResponse(new QueryError(`Schema '${schema}' does not exist`));
        }

        if (ifExists && (!existsCheck?.rows || existsCheck.rows.length === 0)) {
          return withTokenEstimate({
            success: true,
            data: { eventName: name, skipped: true, reason: "Event did not exist" },
          });
        }

        const ifExistsClause = ifExists ? "IF EXISTS " : "";
        const targetEvent =
          schema !== undefined && schema !== ""
            ? `\`${escapeIdentifier(schema)}\`.\`${escapeIdentifier(name)}\``
            : `\`${escapeIdentifier(name)}\``;

        await adapter.executeQuery(`DROP EVENT ${ifExistsClause}${targetEvent}`);
        if (typeof adapter.clearSchemaCache === "function") {
          adapter.clearSchemaCache();
        }
        return withTokenEstimate({ success: true, data: { eventName: name } });
      } catch (error: unknown) {
        if (error instanceof ZodError) {
          return formatHandlerErrorResponse(error);
        }
        const message = error instanceof Error ? error.message : String(error);
        if (message.toLowerCase().includes("unknown event")) {
          return formatHandlerErrorResponse(new QueryError("Event does not exist"));
        }
        return formatHandlerErrorResponse(error);
      }
    },
  };
}
