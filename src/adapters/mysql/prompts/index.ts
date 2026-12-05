/**
 * MySQL MCP Prompts
 *
 * AI-powered prompts for query building, schema design, and optimization.
 * 21 prompts total.
 */
import type { MySQLAdapter } from "../mysql-adapter/index.js";
import type {
  PromptDefinition,
  RequestContext,
  ToolDefinition,
} from "../../../types/index.js";
import {
  generateCompactIndex,
  generateDiscoveryPrompt,
} from "../../../utils/prompt-generator.js";
import { sanitizeLogText } from "../../../utils/log-sanitizer.js";

// Modular prompt imports
import { createDatabaseHealthCheckPrompt } from "./health-check.js";
import { createBackupStrategyPrompt } from "./backup-strategy.js";
import { createIndexTuningPrompt } from "./index-tuning.js";
import { createSetupRouterPrompt } from "./router-setup.js";
import { createSetupProxysqlPrompt } from "./proxysql-setup.js";
import { createSetupReplicationPrompt } from "./replication-setup.js";
import { createSetupMysqlshPrompt } from "./mysqlsh-setup.js";
// New prompts (6)
import { createSetupEventsPrompt } from "./event-scheduler.js";
import { createSysSchemaGuidePrompt } from "./sys-schema.js";
import { createSetupSpatialPrompt } from "./spatial-setup.js";
import { createSetupClusterPrompt } from "./cluster-setup.js";
import { createSetupDocstorePrompt } from "./docstore-setup.js";
import { createMcpHealPrompt } from "./mcp-heal.js";
import { createSetupObservabilityPrompt } from "./observability-setup.js";

/**
 * Get all MySQL prompts (21 total)
 *
 * Core (7):
 * - mysql_tool_index - Lazy hydration tool index
 * - mysql_quick_query - Quick query shortcut
 * - mysql_quick_schema - Quick schema exploration
 * - mysql_query_builder - Query construction assistance
 * - mysql_schema_design - Schema design guidance
 * - mysql_performance_analysis - Query performance analysis
 * - mysql_migration - Migration script generation
 *
 * Extended (7):
 * - mysql_database_health_check - Comprehensive health assessment
 * - mysql_backup_strategy - Enterprise backup planning
 * - mysql_index_tuning - Index analysis and optimization
 * - mysql_setup_router - MySQL Router configuration
 * - mysql_setup_proxysql - ProxySQL configuration
 * - mysql_setup_replication - Replication setup guide
 * - mysql_setup_shell - MySQL Shell usage guide
 *
 * New (7):
 * - mysql_setup_observability - Observability stack configuration
 * - mysql_setup_events - Event Scheduler setup guide
 * - mysql_sys_schema_guide - sys schema usage and diagnostics
 * - mysql_setup_spatial - Spatial/GIS data setup guide
 * - mysql_setup_cluster - InnoDB Cluster/Group Replication guide
 * - mysql_setup_docstore - Document Store / X DevAPI guide
 * - mysql_mcp_heal - Codebase healing and anti-hallucination guardrails
 */
export function getMySQLPrompts(adapter: MySQLAdapter): PromptDefinition[] {
  // Get tool definitions for generating indexes
  const toolDefs = adapter.getToolDefinitions();

  return [
    // Lazy hydration prompts
    createToolIndexPrompt(adapter, toolDefs),
    createQuickQueryPrompt(),
    createQuickSchemaPrompt(),
    // Original prompts
    createQueryBuilderPrompt(),
    createSchemaDesignPrompt(),
    createPerformanceAnalysisPrompt(),
    createMigrationPrompt(),
    // Extended prompts (modular imports)
    createDatabaseHealthCheckPrompt(),
    createBackupStrategyPrompt(),
    createIndexTuningPrompt(),
    createSetupRouterPrompt(),
    createSetupProxysqlPrompt(),
    createSetupReplicationPrompt(),
    createSetupMysqlshPrompt(),
    // New prompts (7)
    createSetupObservabilityPrompt(),
    createSetupEventsPrompt(),
    createSysSchemaGuidePrompt(),
    createSetupSpatialPrompt(),
    createSetupClusterPrompt(),
    createSetupDocstorePrompt(),
    createMcpHealPrompt(),
  ];
}

// =============================================================================
// Core Prompts (inline for simplicity)
// =============================================================================

export function getSkillDirective(): string {
  const envPath = process.env["MYSQL_SKILL_PATH"]?.trim();
  const fallbackPath = envPath && envPath.length > 0 ? envPath : "skills/mysql-mcp/SKILL.md";
  return `\n\n> **CRITICAL**: Before proceeding, you MUST read the MySQL production standards skill by reading the MCP resource \`skill://mysql-mcp/SKILL.md\` (fallback if the resource is unavailable: the file \`${fallbackPath}\`). Adhere strictly to its rules for query safety, connection pooling, and schema configurations.`;
}

function createQueryBuilderPrompt(): PromptDefinition {
  return {
    name: "mysql_query_builder",
    description: "Help build SQL queries for common operations",
    arguments: [
      {
        name: "operation",
        description: "Type of query (SELECT, INSERT, UPDATE, DELETE)",
        required: true,
      },
      { name: "table", description: "Target table name", required: true },
      {
        name: "description",
        description: "What you want to accomplish",
        required: true,
      },
    ],
    handler: (
      args: Record<string, string>,
      _context: RequestContext,
    ): Promise<string> => {
      const safeOp = sanitizeLogText(args["operation"] ?? "");
      const safeTable = sanitizeLogText(args["table"] ?? "");
      const safeDesc = sanitizeLogText(args["description"] ?? "");
      return Promise.resolve(`
You are a MySQL query expert. Help build a ${safeOp} query for the table "${safeTable}".

User's goal: ${safeDesc}

Please provide:
1. The complete SQL query with proper escaping
2. Explanation of what the query does
3. Any indexes that would improve performance
4. Security considerations (parameterization, input validation)

Use MySQL best practices:
- Use backticks for identifiers
- Use prepared statement placeholders (?)
- Include appropriate WHERE clauses
- Consider using LIMIT for large result sets
${getSkillDirective()}`);
    },
  };
}

/**
 * Tool index prompt - shows available tools (honoring --tool-filter) in a compact format
 */
function createToolIndexPrompt(
  adapter: MySQLAdapter,
  toolDefs: ToolDefinition[],
): PromptDefinition {
  return {
    name: "mysql_tool_index",
    description: "Show all available MySQL tools organized by category",
    arguments: [],
    handler: (_args: Record<string, string>, _context: RequestContext) => {
      const enabled =
        typeof adapter.getEnabledTools === "function"
          ? adapter.getEnabledTools()
          : null;
      const excluded =
        typeof adapter.getExcludedTools === "function"
          ? adapter.getExcludedTools()
          : new Set<string>();

      let filteredDefs = toolDefs;
      if (enabled !== null) {
        if (enabled.has("mysql_execute_code")) {
          filteredDefs = toolDefs.filter((t) => !excluded.has(t.name));
        } else {
          filteredDefs = toolDefs.filter((t) => enabled.has(t.name));
        }
      }

      const compactIndex = generateCompactIndex(filteredDefs);
      const discovery = generateDiscoveryPrompt(filteredDefs);

      return Promise.resolve(`
# MySQL MCP Tool Index

This server provides ${String(filteredDefs.length)} MySQL tools for database operations.

${discovery}
## Complete Tool List

${compactIndex}

**Usage**: Call any tool by name with the required arguments. Use \`mysql_read_query\` for SELECT queries and \`mysql_write_query\` for INSERT/UPDATE/DELETE.
`);
    },
  };
}

/**
 * Quick query prompt - shortcut for running queries
 */
function createQuickQueryPrompt(): PromptDefinition {
  return {
    name: "mysql_quick_query",
    description:
      "Quickly run a SQL query - shortcut for mysql_read_query or mysql_write_query",
    arguments: [
      { name: "sql", description: "SQL query to execute", required: true },
      {
        name: "type",
        description: "Query type: read or write (default: read)",
        required: false,
      },
    ],
    handler: (args: Record<string, string>, _context: RequestContext) => {
      const queryType =
        args["type"]?.toLowerCase() === "write" ? "write" : "read";
      const toolName =
        queryType === "write" ? "mysql_write_query" : "mysql_read_query";

      const safeSql = sanitizeLogText(args["sql"] ?? "");
      const safeFenceSql = safeSql.replace(/```/g, "` ` `");
      const serializedQueryArgs = JSON.stringify({ query: safeSql }).replace(/`/g, "\\u0060");
      return Promise.resolve(`
Execute this ${queryType} query using the \`${toolName}\` tool:

\`\`\`sql
${safeFenceSql}
\`\`\`

**Tool to use**: \`${toolName}\`
**Arguments**: \`${serializedQueryArgs}\`
`);
    },
  };
}

/**
 * Quick schema prompt - shortcut for exploring database schema
 */
function createQuickSchemaPrompt(): PromptDefinition {
  return {
    name: "mysql_quick_schema",
    description:
      "Quickly explore database schema - lists tables or describes a specific table",
    arguments: [
      {
        name: "table",
        description: "Table name to describe (leave empty to list all tables)",
        required: false,
      },
    ],
    handler: (args: Record<string, string>, _context: RequestContext) => {
      if (args["table"]) {
        const safeTable = sanitizeLogText(args["table"]).trim();
        const serializedArgs = JSON.stringify({ table: safeTable }).replace(/`/g, "\\u0060");
        return Promise.resolve(`
Describe the structure of table **${safeTable}** using the \`mysql_describe_table\` tool:

**Tool to use**: \`mysql_describe_table\`
**Arguments**: \`${serializedArgs}\`

This will show columns, types, indexes, and constraints.
`);
      }

      return Promise.resolve(`
List all tables in the database using the \`mysql_list_tables\` tool:

**Tool to use**: \`mysql_list_tables\`
**Arguments**: \`{}\`

This will show all tables with their row counts and metadata.
`);
    },
  };
}

function createSchemaDesignPrompt(): PromptDefinition {
  return {
    name: "mysql_schema_design",
    description: "Help design table schemas",
    arguments: [
      {
        name: "entity",
        description: "What entity/data you want to store",
        required: true,
      },
      {
        name: "requirements",
        description: "Any specific requirements",
        required: false,
      },
    ],
    handler: (args: Record<string, string>, _context: RequestContext) => {
      const safeEntity = sanitizeLogText(args["entity"] ?? "");
      const safeReqs = args["requirements"] ? sanitizeLogText(args["requirements"]) : "";
      return Promise.resolve(`
Design a MySQL schema for: ${safeEntity}

${safeReqs ? `Requirements: ${safeReqs}` : ""}

Provide a CREATE TABLE statement with:
- Appropriate data types
- Primary key
- Indexes for common queries
- Foreign key relationships if applicable
- Engine: InnoDB (for transactions)
- Charset: utf8mb4 (for full Unicode support)

Follow these conventions: underscore_case columns, created_at/updated_at timestamps, UNSIGNED for positive integers, JSON columns where appropriate.

Briefly explain key design decisions.
${getSkillDirective()}`);
    },
  };
}

function createPerformanceAnalysisPrompt(): PromptDefinition {
  return {
    name: "mysql_performance_analysis",
    description: "Analyze and optimize slow queries",
    arguments: [
      {
        name: "query",
        description: "The slow query to analyze",
        required: true,
      },
      {
        name: "context",
        description: "Table structure and data volume",
        required: false,
      },
    ],
    handler: (args: Record<string, string>, _context: RequestContext) => {
      const safeQuery = sanitizeLogText(args["query"] ?? "").replace(/```/g, "` ` `");
      const safeContext = args["context"] ? sanitizeLogText(args["context"]) : "";
      return Promise.resolve(`
You are a MySQL performance expert. Analyze this query:

\`\`\`sql
${safeQuery}
\`\`\`

${safeContext ? `Context: ${safeContext}` : ""}

Please provide:
1. Run EXPLAIN on the query and interpret results
2. Identify performance bottlenecks:
   - Full table scans
   - Missing indexes
   - Suboptimal join order
   - Unnecessary columns in SELECT
   
3. Recommended optimizations:
   - Index recommendations
   - Query rewrites
   - Schema changes if needed
   
4. Estimated improvement

Use these MySQL tools to analyze:
- mysql_explain for execution plan
- mysql_explain_analyze for actual timing
- mysql_index_usage to check index utilization
- mysql_table_stats for data volume
${getSkillDirective()}`);
    },
  };
}

function createMigrationPrompt(): PromptDefinition {
  return {
    name: "mysql_migration",
    description: "Generate migration scripts for schema changes",
    arguments: [
      {
        name: "change",
        description: "What schema change you need",
        required: true,
      },
      { name: "table", description: "Target table name", required: true },
    ],
    handler: (args: Record<string, string>, _context: RequestContext) => {
      const safeChange = sanitizeLogText(args["change"] ?? "");
      const safeTable = sanitizeLogText(args["table"] ?? "");
      return Promise.resolve(`
You are a MySQL migration expert. Create a migration for: ${safeChange}

Target table: ${safeTable}

Please provide:
1. UP migration (apply the change):
   - ALTER TABLE statements
   - Create any new indexes
   - Update any constraints
   
2. DOWN migration (rollback):
   - Reverse all changes
   - Handle data safely
   
3. Safety considerations:
   - Impact on running queries
   - Lock time estimates
   - Data preservation
   
4. For large tables, provide online migration options:
   - pt-online-schema-change approach
   - gh-ost compatibility
   - Rolling deployment strategy

Best practices:
- Test on staging first
- Backup before migration
- Run during low-traffic periods
- Monitor for lock contention
${getSkillDirective()}`);
    },
  };
}
