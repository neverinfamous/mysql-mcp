import type { MySQLAdapter } from "../../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../../types/index.js";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../../core/error-helpers.js";
import {
  CascadeSimulatorSchemaBase,
  CascadeSimulatorSchema,
  CascadeSimulatorOutputSchema,
} from "../../../schemas/index.js";
import { MySQLMcpError } from "../../../../../types/modules/errors.js";
import { ErrorCategory } from "../../../../../types/modules/error-types.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";
import { getAuthContext } from "../../../../../auth/auth-context.js";
import { hasScope, hasTableScope, SCOPES } from "../../../../../auth/scopes.js";
import type { FkEdge } from "../helpers.js";
import {
  fetchForeignKeys,
  fetchTableNodes,
  qualifiedName,
  checkTableExists,
} from "../helpers.js";

interface AffectedEntry {
  table: string;
  schema: string;
  action: string;
  estimatedRows?: number | undefined;
  path: string[];
  depth: number;
}

function traverseCascadeBfs(
  sourceQName: string,
  operation: "DELETE" | "DROP" | "TRUNCATE",
  referencedBy: Map<string, FkEdge[]>,
  tableMap: Map<string, { rowCount?: number | undefined }>,
): {
  affected: AffectedEntry[];
  cascadeActions: number;
  blockingActions: number;
  setNullActions: number;
} {
  const affected: AffectedEntry[] = [];
  const visited = new Set<string>([sourceQName]);
  const queue: { tableName: string; path: string[]; depth: number }[] = [
    { tableName: sourceQName, path: [sourceQName], depth: 0 },
  ];

  let cascadeActions = 0;
  let blockingActions = 0;
  let setNullActions = 0;

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    const refs = referencedBy.get(current.tableName) ?? [];

    for (const ref of refs) {
      const refQName = qualifiedName(ref.fromSchema, ref.fromTable);
      const isAlreadyVisited = visited.has(refQName);
      visited.add(refQName);

      const action = operation === "DELETE" ? ref.onDelete : "RESTRICT";
      const tableInfo = tableMap.get(refQName);

      if (action === "CASCADE") {
        cascadeActions++;
      } else if (action === "RESTRICT" || action === "NO ACTION") {
        blockingActions++;
      } else if (action === "SET NULL" || action === "SET DEFAULT") {
        setNullActions++;
      }

      if (
        action === "CASCADE" ||
        action === "RESTRICT" ||
        action === "NO ACTION" ||
        action === "SET NULL" ||
        action === "SET DEFAULT"
      ) {
        affected.push({
          table: ref.fromTable,
          schema: ref.fromSchema,
          action,
          estimatedRows: tableInfo?.rowCount,
          path: [...current.path, refQName],
          depth: current.depth + 1,
        });
      }

      if (action === "CASCADE" && !isAlreadyVisited) {
        queue.push({
          tableName: refQName,
          path: [...current.path, refQName],
          depth: current.depth + 1,
        });
      }
    }
  }

  return { affected, cascadeActions, blockingActions, setNullActions };
}

function assessCascadeSeverity(
  operation: "DELETE" | "DROP" | "TRUNCATE",
  blockingActions: number,
  cascadeActions: number,
  maxDepth: number,
): "low" | "medium" | "high" | "critical" {
  if (blockingActions > 0) {
    return operation === "DELETE" ? "high" : "critical";
  }
  if (cascadeActions > 5 || maxDepth > 3) {
    return "high";
  }
  if (cascadeActions > 0) {
    return "medium";
  }
  return "low";
}

async function loadScopedTopology(adapter: MySQLAdapter): Promise<{
  fks: FkEdge[];
  tableMap: Map<string, ReturnType<typeof fetchTableNodes> extends Promise<(infer U)[]> ? U : never>;
}> {
  const [rawFks, rawTables] = await Promise.all([
    fetchForeignKeys(adapter, undefined),
    fetchTableNodes(adapter, undefined),
  ]);
  const authCtx = getAuthContext();
  const isRestricted = authCtx !== undefined && !hasScope(authCtx.scopes, SCOPES.ADMIN);
  const fks = isRestricted
    ? rawFks.filter(
        (fk) =>
          hasTableScope(authCtx.scopes, fk.fromSchema, fk.fromTable) &&
          hasTableScope(authCtx.scopes, fk.toSchema, fk.toTable),
      )
    : rawFks;
  const tables = isRestricted
    ? rawTables.filter((t) => hasTableScope(authCtx.scopes, t.schema, t.table))
    : rawTables;
  return {
    fks,
    tableMap: new Map(tables.map((t) => [qualifiedName(t.schema, t.table), t])),
  };
}

async function executeCascadeSimulator(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = CascadeSimulatorSchema.parse(params);

    let schema = parsed.schema;
    if (!schema) {
      const dbRow = (
        await adapter.executeReadQuery("SELECT DATABASE() as db")
      ).rows?.[0];
      schema = typeof dbRow?.["db"] === "string" ? dbRow["db"] : "mysql";
    }

    await checkTableExists(adapter, parsed.table, schema);

    const operation = parsed.operation ?? "DELETE";
    const sourceQName = qualifiedName(schema, parsed.table);
    const { fks, tableMap } = await loadScopedTopology(adapter);

    if (!tableMap.has(sourceQName)) {
      throw new MySQLMcpError(
        `Table '${sourceQName}' does not exist. Use mysql_list_tables to verify.`,
        "TABLE_NOT_FOUND",
        ErrorCategory.VALIDATION,
        {
          suggestion: "Ensure you are specifying the correct table and schema.",
          recoverable: true,
        },
      );
    }

    const referencedBy = new Map<string, FkEdge[]>();
    for (const fk of fks) {
      const to = qualifiedName(fk.toSchema, fk.toTable);
      const existing = referencedBy.get(to) ?? [];
      existing.push(fk);
      referencedBy.set(to, existing);
    }

    const { affected, cascadeActions, blockingActions, setNullActions } =
      traverseCascadeBfs(sourceQName, operation, referencedBy, tableMap);
    const maxDepth = affected.reduce((max, a) => Math.max(max, a.depth), 0);
    const severity = assessCascadeSeverity(
      operation,
      blockingActions,
      cascadeActions,
      maxDepth,
    );

    const data = {
      sourceTable: sourceQName,
      operation,
      ...(affected.length > 0 ? { affectedTables: affected } : {}),
      severity,
      stats: {
        totalTablesAffected: affected.length,
        cascadeActions,
        blockingActions,
        setNullActions,
        maxDepth,
      },
    };
    const tokenEstimate = Math.ceil(
      Buffer.byteLength(JSON.stringify(data), "utf8") / 4,
    );
    return withTokenEstimate({ success: true, data, metrics: { tokenEstimate } });
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error);
  }
}

export function createCascadeSimulatorTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_cascade_simulator",
    title: "Cascade Simulator",
    description:
      "Simulate the impact of DELETE, DROP, or TRUNCATE on a table. Returns affected tables, estimated row counts, cascade paths, and severity assessment.",
    group: "introspection",
    inputSchema: CascadeSimulatorSchemaBase,
    outputSchema: CascadeSimulatorOutputSchema,
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) =>
      executeCascadeSimulator(adapter, params),
  };
}
