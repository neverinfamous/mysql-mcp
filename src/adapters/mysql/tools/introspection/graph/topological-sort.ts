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
  TopologicalSortSchemaBase,
  TopologicalSortSchema,
  TopologicalSortOutputSchema,
} from "../../../schemas/index.js";
import { MySQLMcpError } from "../../../../../types/modules/errors.js";
import { ErrorCategory } from "../../../../../types/modules/error-types.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";
import { sanitizeLogText } from "../../../../../utils/log-sanitizer.js";
import {
  fetchForeignKeys,
  fetchTableNodes,
  qualifiedName,
  checkSchemaExists,
} from "../helpers.js";
import {
  detectCycles,
  topologicalSort,
} from "../algorithms.js";

function buildTopologicalStructures(
  tables: Awaited<ReturnType<typeof fetchTableNodes>>,
  fks: Awaited<ReturnType<typeof fetchForeignKeys>>,
  direction: "create" | "drop",
): {
  adjacency: Map<string, string[]>;
  allNodes: Set<string>;
  dependsOn: Map<string, Set<string>>;
  createAdj: Map<string, string[]>;
} {
  const adjacency = new Map<string, string[]>();
  const allNodes = new Set<string>();
  const dependsOn = new Map<string, Set<string>>();
  const createAdj = new Map<string, string[]>();

  for (const t of tables) {
    allNodes.add(qualifiedName(t.schema, t.table));
  }
  for (const fk of fks) {
    const from = qualifiedName(fk.fromSchema, fk.fromTable);
    const to = qualifiedName(fk.toSchema, fk.toTable);
    allNodes.add(from);
    allNodes.add(to);

    if (from === to) continue;

    const deps = dependsOn.get(from) ?? new Set<string>();
    deps.add(to);
    dependsOn.set(from, deps);

    if (direction === "create") {
      const existing = adjacency.get(to) ?? [];
      existing.push(from);
      adjacency.set(to, existing);
    } else {
      const existing = adjacency.get(from) ?? [];
      existing.push(to);
      adjacency.set(from, existing);

      const createExisting = createAdj.get(to) ?? [];
      createExisting.push(from);
      createAdj.set(to, createExisting);
    }
  }

  return { adjacency, allNodes, dependsOn, createAdj };
}

function computeTopologicalLevels(
  sorted: string[] | null,
  direction: "create" | "drop",
  createAdj: Map<string, string[]>,
  allNodes: Set<string>,
  dependsOn: Map<string, Set<string>>,
): Map<string, number> {
  const levelMap = new Map<string, number>();
  if (!sorted) return levelMap;

  const createOrder =
    direction === "create"
      ? sorted
      : (topologicalSort(createAdj, allNodes) ?? [...allNodes].sort());

  for (const node of createOrder) {
    const deps = dependsOn.get(node);
    if (!deps || deps.size === 0) {
      levelMap.set(node, 0);
      continue;
    }
    let maxParentLevel = 0;
    for (const dep of deps) {
      const parentLevel = levelMap.get(dep) ?? 0;
      maxParentLevel = Math.max(maxParentLevel, parentLevel + 1);
    }
    levelMap.set(node, maxParentLevel);
  }
  return levelMap;
}

async function executeTopologicalSort(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = TopologicalSortSchema.parse(params);
    await checkSchemaExists(adapter, parsed.schema);

    const direction = parsed.direction ?? "create";
    const [fks, tables] = await Promise.all([
      fetchForeignKeys(adapter, parsed.schema),
      fetchTableNodes(adapter, parsed.schema),
    ]);

    const { adjacency, allNodes, dependsOn, createAdj } =
      buildTopologicalStructures(tables, fks, direction);

    const sorted = topologicalSort(adjacency, allNodes);
    const cycles = sorted === null ? detectCycles(adjacency) : [];
    const levelMap = computeTopologicalLevels(
      sorted,
      direction,
      createAdj,
      allNodes,
      dependsOn,
    );

    const order = (sorted ?? [...allNodes].sort()).map((name) => {
      const parts = name.split(".");
      const deps = dependsOn.get(name);
      return {
        table: sanitizeLogText(parts[1] ?? name),
        schema: sanitizeLogText(parts[0] ?? "mysql"),
        level: levelMap.get(name) ?? 0,
        ...(deps && deps.size > 0
          ? { dependencies: [...deps].sort().map((d) => sanitizeLogText(d)) }
          : {}),
      };
    });

    if (sorted === null || cycles.length > 0) {
      throw new MySQLMcpError(
        `Circular dependency cycle detected: ${cycles.map((c) => c.join(" -> ")).join(", ")}`,
        "CIRCULAR_DEPENDENCY",
        ErrorCategory.VALIDATION,
        {
          suggestion:
            "Redesign schema to break the circular reference or defer constraints during operations",
          recoverable: false,
        },
      );
    }

    const data = {
      ...(order.length > 0 ? { order } : {}),
      direction,
      hasCycles: false,
    };
    return withTokenEstimate({ success: true, data });
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error);
  }
}

export function createTopologicalSortTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_topological_sort",
    title: "Topological Sort",
    description:
      "Get tables in safe DDL execution order. 'create' direction: dependencies first (for CREATE TABLE). 'drop' direction: dependents first (for DROP TABLE).",
    group: "introspection",
    inputSchema: TopologicalSortSchemaBase,
    outputSchema: TopologicalSortOutputSchema,
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) =>
      executeTopologicalSort(adapter, params),
  };
}
