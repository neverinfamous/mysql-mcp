/**
 * MySQL Introspection Tools - Schema Analysis
 *
 * Constraint analysis and migration risk assessment tools.
 * 2 tools total.
 */

import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { ValidationError } from "../../../../types/index.js";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import {
  checkSchemaExists,
  checkTableExists,
  fetchForeignKeys,
  isTableAllowedByAuthScope,
  qualifiedName,
} from "./helpers.js";
import { detectCycles } from "./algorithms.js";
import {
  ConstraintAnalysisSchemaBase,
  ConstraintAnalysisSchema,
  MigrationRisksSchemaBase,
  MigrationRisksSchema,
  ConstraintAnalysisOutputSchema,
  MigrationRisksOutputSchema,
} from "../../schemas/index.js";
import { READ_ONLY } from "../../../../utils/annotations.js";
import { DDL_RISK_PATTERNS, matchesTableName } from "./analysis-patterns.js";

interface ConstraintFinding {
  type: string;
  severity: "info" | "warning" | "error";
  table: string;
  description: string;
  suggestion?: string;
}

async function collectMissingPkFindings(
  adapter: MySQLAdapter,
  schemaWhere: string,
  tableWhere: string,
  schemaParams: unknown[],
): Promise<ConstraintFinding[]> {
  const result = await adapter.executeReadQuery(
    `SELECT c.TABLE_SCHEMA as schema_name, c.TABLE_NAME as table_name
     FROM information_schema.TABLES c
     WHERE c.TABLE_TYPE = 'BASE TABLE'
       AND c.TABLE_SCHEMA NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')
       AND NOT EXISTS (
         SELECT 1 FROM information_schema.TABLE_CONSTRAINTS pk
         WHERE pk.TABLE_SCHEMA = c.TABLE_SCHEMA AND pk.TABLE_NAME = c.TABLE_NAME AND pk.CONSTRAINT_TYPE = 'PRIMARY KEY'
       )
       ${schemaWhere} ${tableWhere}
     ORDER BY c.TABLE_SCHEMA, c.TABLE_NAME`,
    schemaParams.length > 0 ? schemaParams : undefined,
  );
  return (result.rows ?? [])
    .filter((row) =>
      isTableAllowedByAuthScope(
        typeof row["schema_name"] === "string" ? row["schema_name"] : "",
        typeof row["table_name"] === "string" ? row["table_name"] : "",
      ),
    )
    .map((row) => ({
      type: "missing_pk",
      severity: "error",
      table: qualifiedName(
        typeof row["schema_name"] === "string" ? row["schema_name"] : "",
        typeof row["table_name"] === "string" ? row["table_name"] : "",
      ),
      description: "Table has no primary key",
      suggestion:
        "Add a primary key column (e.g., id INT AUTO_INCREMENT PRIMARY KEY) for data integrity and efficient lookups",
    }));
}

async function collectCircularDependencyFindings(
  adapter: MySQLAdapter,
  schema: string | undefined,
  tableFilter: string | undefined,
): Promise<ConstraintFinding[]> {
  const fks = await fetchForeignKeys(adapter, schema);
  const adjacency = new Map<string, string[]>();
  for (const fk of fks) {
    const from = qualifiedName(fk.fromSchema, fk.fromTable);
    const to = qualifiedName(fk.toSchema, fk.toTable);
    if (from === to) continue;
    if (tableFilter && fk.fromTable !== tableFilter && fk.toTable !== tableFilter) {
      continue;
    }
    const existing = adjacency.get(from) ?? [];
    existing.push(to);
    adjacency.set(from, existing);
  }

  const findings: ConstraintFinding[] = [];
  for (const cycle of detectCycles(adjacency)) {
    const firstTable = cycle[0] ?? "";
    if (tableFilter && !cycle.some((t) => matchesTableName(t, tableFilter))) {
      continue;
    }
    findings.push({
      type: "circular_dependency",
      severity: "error",
      table: firstTable,
      description: `Circular foreign key dependency detected: ${cycle.join(" -> ")}`,
      suggestion:
        "Redesign schema to break the circular reference or defer constraints during operations",
    });
  }
  return findings;
}

async function collectMissingNotNullFindings(
  adapter: MySQLAdapter,
  schemaWhere: string,
  tableWhere: string,
  schemaParams: unknown[],
): Promise<ConstraintFinding[]> {
  const result = await adapter.executeReadQuery(
    `SELECT
       c.TABLE_SCHEMA as schema_name, c.TABLE_NAME as table_name,
       c.COLUMN_NAME as column_name, c.COLUMN_TYPE as type
     FROM information_schema.COLUMNS c
     JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
     WHERE t.TABLE_TYPE = 'BASE TABLE'
       AND c.IS_NULLABLE = 'YES'
       AND c.TABLE_SCHEMA NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')
       AND c.COLUMN_NAME IN ('id', 'uuid', 'email', 'name', 'created_at', 'updated_at', 'status', 'type')
       AND NOT EXISTS (
         SELECT 1 FROM information_schema.KEY_COLUMN_USAGE kcu
         JOIN information_schema.TABLE_CONSTRAINTS pk
           ON pk.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
           AND pk.TABLE_SCHEMA = kcu.TABLE_SCHEMA
           AND pk.TABLE_NAME = kcu.TABLE_NAME
         WHERE kcu.TABLE_SCHEMA = c.TABLE_SCHEMA AND kcu.TABLE_NAME = c.TABLE_NAME AND kcu.COLUMN_NAME = c.COLUMN_NAME
           AND pk.CONSTRAINT_TYPE = 'PRIMARY KEY'
       )
       ${schemaWhere} ${tableWhere.replace("c.TABLE_NAME", "t.TABLE_NAME")}
     ORDER BY c.TABLE_SCHEMA, c.TABLE_NAME, c.COLUMN_NAME`,
    schemaParams.length > 0 ? schemaParams : undefined,
  );
  return (result.rows ?? [])
    .filter((row) =>
      isTableAllowedByAuthScope(
        typeof row["schema_name"] === "string" ? row["schema_name"] : "",
        typeof row["table_name"] === "string" ? row["table_name"] : "",
      ),
    )
    .map((row) => {
      const tbl = qualifiedName(
        typeof row["schema_name"] === "string" ? row["schema_name"] : "",
        typeof row["table_name"] === "string" ? row["table_name"] : "",
      );
      const col = typeof row["column_name"] === "string" ? row["column_name"] : "";
      const colType = typeof row["type"] === "string" ? row["type"] : "";
      return {
        type: "missing_not_null",
        severity: "info",
        table: tbl,
        description: `Column '${col}' (${colType}) is nullable but commonly expected to be NOT NULL`,
        suggestion: `ALTER TABLE ${tbl} MODIFY COLUMN \`${col}\` ${colType} NOT NULL`,
      };
    });
}

// =============================================================================
// mysql_constraint_analysis
// =============================================================================

export function createConstraintAnalysisTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_constraint_analysis",
    title: "Constraint Analysis",
    description:
      "Analyze all constraints for issues: missing NOT NULL, missing primary keys.",
    group: "introspection",
    inputSchema: ConstraintAnalysisSchemaBase,
    outputSchema: ConstraintAnalysisOutputSchema,
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = ConstraintAnalysisSchema.parse(params);
        await Promise.all([
          checkSchemaExists(adapter, parsed.schema),
          checkTableExists(adapter, parsed.table, parsed.schema),
        ]);

        const runAll = !parsed.checks || parsed.checks.length === 0;
        const checks = new Set(parsed.checks ?? []);
        const schemaParams: unknown[] = [];
        const schemaWhere = parsed.schema ? (schemaParams.push(parsed.schema), "AND c.TABLE_SCHEMA = ?") : "";
        const tableWhere = parsed.table ? (schemaParams.push(parsed.table), "AND c.TABLE_NAME = ?") : "";

        const [missingPk, circularDep, missingNotNull] = await Promise.all([
          runAll || checks.has("missing_pk")
            ? collectMissingPkFindings(adapter, schemaWhere, tableWhere, schemaParams)
            : Promise.resolve([]),
          runAll || checks.has("circular_dependency")
            ? collectCircularDependencyFindings(adapter, parsed.schema, parsed.table)
            : Promise.resolve([]),
          runAll || checks.has("missing_not_null")
            ? collectMissingNotNullFindings(adapter, schemaWhere, tableWhere, schemaParams)
            : Promise.resolve([]),
        ]);
        const findings: ConstraintFinding[] = [
          ...missingPk,
          ...circularDep,
          ...missingNotNull,
        ];

        const byType: Record<string, number> = {};
        const bySeverity: Record<string, number> = {};
        for (const f of findings) {
          byType[f.type] = (byType[f.type] ?? 0) + 1;
          bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
        }

        return withTokenEstimate({
          success: true,
          data: {
            ...(findings.length > 0 ? { findings } : {}),
            summary: {
              totalFindings: findings.length,
              ...(Object.keys(byType).length > 0 ? { byType } : {}),
              ...(Object.keys(bySeverity).length > 0 ? { bySeverity } : {}),
            },
          },
        });
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error);
      }
    },
  };
}

// =============================================================================
// mysql_migration_risks
// =============================================================================

async function executeMigrationRisks(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const rawParsed = MigrationRisksSchema.parse(params);
    const parsed = {
      schema: rawParsed.schema,
      statements: rawParsed.statements ?? [],
    };

    if (parsed.statements.length === 0) {
      throw new ValidationError("Validation error: statements parameter is required");
    }

    if (parsed.schema) {
      await checkSchemaExists(adapter, parsed.schema);
    }

    interface Risk {
      statement: string;
      statementIndex: number;
      severity: "low" | "medium" | "high" | "critical";
      category: string;
      description: string;
      mitigation?: string | undefined;
    }

    const risks: Risk[] = [];
    let requiresDowntime = false;
    let highestRiskLevel: "low" | "medium" | "high" | "critical" = "low";
    const lockImpacts = new Set<string>();
    const riskOrder = { low: 0, medium: 1, high: 2, critical: 3 };

    for (let i = 0; i < parsed.statements.length; i++) {
      const stmt = parsed.statements[i] ?? "";
      for (const pattern of DDL_RISK_PATTERNS) {
        if (!pattern.pattern.test(stmt)) continue;
        risks.push({
          statement: stmt.length > 200 ? stmt.slice(0, 200) + "..." : stmt,
          statementIndex: i,
          severity: pattern.riskLevel,
          category: pattern.category,
          description: pattern.description,
          mitigation: pattern.mitigation,
        });
        if (pattern.requiresDowntime) requiresDowntime = true;
        if (riskOrder[pattern.riskLevel] > riskOrder[highestRiskLevel]) {
          highestRiskLevel = pattern.riskLevel;
        }
        lockImpacts.add(pattern.lockImpact);
      }
    }

    return withTokenEstimate({
      success: true,
      data: {
        ...(risks.length > 0 ? { risks } : {}),
        summary: {
          totalStatements: parsed.statements.length,
          totalRisks: risks.length,
          highestSeverity: risks.length > 0 ? highestRiskLevel : "none",
          requiresDowntime,
          estimatedLockImpact:
            lockImpacts.size > 0 ? [...lockImpacts].join("; ") : "None",
        },
      },
    });
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error);
  }
}

export function createMigrationRisksTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_migration_risks",
    title: "Migration Risks",
    description:
      "Analyze proposed DDL statements for risks: data loss, lock contention, constraint violations, and breaking changes. Pre-flight check before executing migrations.",
    group: "introspection",
    inputSchema: MigrationRisksSchemaBase,
    outputSchema: MigrationRisksOutputSchema,
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) =>
      executeMigrationRisks(adapter, params),
  };
}
