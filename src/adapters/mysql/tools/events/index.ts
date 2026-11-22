/**
 * MySQL Event Scheduler Tools
 *
 * Tools for managing MySQL's built-in Event Scheduler.
 * 6 tools total.
 */

import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type { ToolDefinition } from "../../../../types/index.js";
import {
  createEventCreateTool,
  createEventAlterTool,
  createEventDropTool,
} from "./manage.js";
import {
  createEventListTool,
  createEventStatusTool,
  createSchedulerStatusTool,
} from "./query.js";

/**
 * Get all event scheduler tools
 */
export function getEventTools(adapter: MySQLAdapter): ToolDefinition[] {
  return [
    createEventCreateTool(adapter),
    createEventAlterTool(adapter),
    createEventDropTool(adapter),
    createEventListTool(adapter),
    createEventStatusTool(adapter),
    createSchedulerStatusTool(adapter),
  ];
}
