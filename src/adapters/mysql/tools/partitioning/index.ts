/**
 * MySQL Partitioning Tools
 *
 * 4 tools: partition_info, add_partition, drop_partition, reorganize_partition.
 */

import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type { ToolDefinition } from "../../../../types/index.js";
import { createPartitionInfoTool } from "./info.js";
import {
  createAddPartitionTool,
  createDropPartitionTool,
  createReorganizePartitionTool,
} from "./mutate.js";

/**
 * Get partitioning tools
 */
export function getPartitioningTools(adapter: MySQLAdapter): ToolDefinition[] {
  return [
    createPartitionInfoTool(adapter),
    createAddPartitionTool(adapter),
    createDropPartitionTool(adapter),
    createReorganizePartitionTool(adapter),
  ];
}
