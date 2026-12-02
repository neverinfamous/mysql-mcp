/**
 * MySQL Event Scheduler Tools - Query Operations (List, Status, Scheduler Status)
 */

import { ZodError } from "zod";
import { QueryError } from "../../../../types/modules/errors.js";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import {
  EventListSchemaBase,
  EventListSchema,
  EventStatusSchemaBase,
  EventStatusSchema,
  SchedulerStatusSchemaBase,
  SchedulerStatusSchema,
  EventListOutputSchema,
  EventStatusOutputSchema,
  SchedulerStatusOutputSchema,
} from "../../schemas/events.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type { ToolDefinition, RequestContext } from "../../../../types/index.js";
import { READ_ONLY } from "../../../../utils/annotations.js";

export function createEventListTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_event_list",
    title: "MySQL List Events",
    description:
      "List all scheduled events with status, schedule, and execution info.",
    group: "events",
    inputSchema: EventListSchemaBase,
    outputSchema: EventListOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { schema, pattern, status, limit, offset } = EventListSchema.parse(params);

        if (schema !== undefined && schema !== "") {
          const schemaCheck = await adapter.executeQuery(
            "(SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?)",
            [schema],
          );
          if (!schemaCheck.rows || schemaCheck.rows.length === 0) {
            return formatHandlerErrorResponse(new QueryError(`Schema '${schema}' does not exist`));
          }
        }

        let query = `
          (SELECT
              EVENT_NAME as name,
              EVENT_SCHEMA as schemaName,
              DEFINER as definer,
              TIME_ZONE as timeZone,
              EVENT_TYPE as eventType,
              EXECUTE_AT as executeAt,
              INTERVAL_VALUE as intervalValue,
              INTERVAL_FIELD as intervalField,
              STARTS as starts,
              ENDS as ends,
              STATUS as status,
              ON_COMPLETION as onCompletion,
              CREATED as created,
              LAST_ALTERED as lastAltered,
              LAST_EXECUTED as lastExecuted,
              EVENT_COMMENT as comment
          FROM information_schema.EVENTS
          WHERE EVENT_SCHEMA = COALESCE(?, DATABASE())
        `;

        const queryParams: unknown[] = [schema ?? null];

        if (status !== undefined) {
          query += " AND STATUS = ?";
          queryParams.push(status);
        }

        if (pattern !== undefined) {
          query += " AND EVENT_NAME LIKE ?";
          queryParams.push(pattern);
        }

        query += ` ORDER BY EVENT_NAME LIMIT ${String(limit)} OFFSET ${String(offset)})`;

        const result = await adapter.executeQuery(query, queryParams);
        return withTokenEstimate({
          success: true,
          data: {
            events: result.rows,
            count: result.rows?.length ?? 0,
          },
        });
      } catch (error: unknown) {
        if (error instanceof ZodError) {
          return formatHandlerErrorResponse(error);
        }
        return formatHandlerErrorResponse(error);
      }
    },
  };
}

export function createEventStatusTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_event_status",
    title: "MySQL Event Status",
    description:
      "Get detailed status and execution history for a specific event.",
    group: "events",
    inputSchema: EventStatusSchemaBase,
    outputSchema: EventStatusOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { name, schema } = EventStatusSchema.parse(params);

        if (schema) {
          const schemaCheck = await adapter.executeQuery(
            "(SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?)",
            [schema],
          );
          if (!schemaCheck.rows || schemaCheck.rows.length === 0) {
            return formatHandlerErrorResponse(new QueryError(`Schema '${schema}' does not exist`));
          }
        }

        const query = `
          (SELECT
              EVENT_NAME as name,
              EVENT_SCHEMA as schemaName,
              DEFINER as definer,
              TIME_ZONE as timeZone,
              EVENT_TYPE as eventType,
              EXECUTE_AT as executeAt,
              INTERVAL_VALUE as intervalValue,
              INTERVAL_FIELD as intervalField,
              STARTS as starts,
              ENDS as ends,
              STATUS as status,
              ON_COMPLETION as onCompletion,
              CREATED as created,
              LAST_ALTERED as lastAltered,
              LAST_EXECUTED as lastExecuted,
              EVENT_COMMENT as comment,
              EVENT_DEFINITION as definition
          FROM information_schema.EVENTS
          WHERE EVENT_SCHEMA = COALESCE(?, DATABASE())
            AND EVENT_NAME = ?)
        `;

        const result = await adapter.executeQuery(query, [
          schema ?? null,
          name,
        ]);

        if (!result.rows || result.rows.length === 0) {
          return formatHandlerErrorResponse(new QueryError("Event does not exist"));
        }

        return withTokenEstimate({
          success: true,
          data: { name, event: result.rows[0] },
        });
      } catch (error: unknown) {
        if (error instanceof ZodError) {
          return formatHandlerErrorResponse(error);
        }
        return formatHandlerErrorResponse(error);
      }
    },
  };
}

export function createSchedulerStatusTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_scheduler_status",
    title: "MySQL Scheduler Status",
    description: "Get the global Event Scheduler status and event statistics.",
    group: "events",
    inputSchema: SchedulerStatusSchemaBase,
    outputSchema: SchedulerStatusOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        SchedulerStatusSchema.parse(params ?? {});
        const statusResult = await adapter.executeQuery(
          "SHOW VARIABLES LIKE 'event_scheduler'",
        );

        const countResult = await adapter.executeQuery(`
          (SELECT
              STATUS as status,
              COUNT(*) as count
          FROM information_schema.EVENTS
          GROUP BY STATUS)
        `);

        const recentResult = await adapter.executeQuery(`
          (SELECT
              EVENT_NAME as name,
              EVENT_SCHEMA as schemaName,
              LAST_EXECUTED as lastExecuted
          FROM information_schema.EVENTS
          WHERE LAST_EXECUTED IS NOT NULL
          ORDER BY LAST_EXECUTED DESC
          LIMIT 10)
        `);

        const schedulerStatus = statusResult.rows?.[0];

        return withTokenEstimate({
          success: true,
          data: {
            schedulerEnabled: schedulerStatus?.["Value"] === "ON",
            schedulerStatus: schedulerStatus?.["Value"] ?? "UNKNOWN",
            status: schedulerStatus?.["Value"] ?? "UNKNOWN",
            eventCounts: countResult.rows ?? [],
            recentlyExecuted: recentResult.rows ?? [],
          },
        });
      } catch (error: unknown) {
        if (error instanceof ZodError) {
          return formatHandlerErrorResponse(error);
        }
        return formatHandlerErrorResponse(error);
      }
    },
  };
}
