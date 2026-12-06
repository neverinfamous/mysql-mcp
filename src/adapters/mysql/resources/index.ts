/**
 * MySQL MCP Resources
 *
 * Provides structured data access via URI patterns.
 * 19 resources total.
 */
import type { MySQLAdapter } from "../mysql-adapter/index.js";
import type { ResourceDefinition } from "../../../types/index.js";

// Core resources
import { createSchemaResource } from "./schema.js";
import { createTablesResource } from "./tables.js";
import { createVariablesResource } from "./variables.js";
import { createStatusResource } from "./status.js";
import { createProcesslistResource } from "./processlist.js";
import { createPoolResource } from "./pool.js";

// Extended monitoring resources
import { createCapabilitiesResource } from "./capabilities.js";
import { createHealthResource } from "./health.js";
import { createPerformanceResource } from "./performance.js";
import { createIndexesResource } from "./indexes.js";
import { createReplicationResource } from "./replication.js";
import { createInnodbResource } from "./innodb.js";

// Domain (6) + Analytics (1) resources
import { createEventsResource } from "./events.js";
import { createSysSchemaResource } from "./sysschema.js";
import { createLocksResource } from "./locks.js";
import { createClusterResource } from "./cluster.js";
import { createSpatialResource } from "./spatial.js";
import { createDocstoreResource } from "./docstore.js";
import { createInsightsResource } from "./insights.js";

/** Get all MySQL resources. */
export function getMySQLResources(adapter: MySQLAdapter): ResourceDefinition[] {
  return [
    createSchemaResource(adapter),
    createTablesResource(adapter),
    createVariablesResource(adapter),
    createStatusResource(adapter),
    createProcesslistResource(adapter),
    createPoolResource(adapter),
    createCapabilitiesResource(adapter),
    createHealthResource(adapter),
    createPerformanceResource(adapter),
    createIndexesResource(adapter),
    createReplicationResource(adapter),
    createInnodbResource(adapter),
    createEventsResource(adapter),
    createSysSchemaResource(adapter),
    createLocksResource(adapter),
    createClusterResource(adapter),
    createSpatialResource(adapter),
    createDocstoreResource(adapter),
    createInsightsResource(),
  ];
}
