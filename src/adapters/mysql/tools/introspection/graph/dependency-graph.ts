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
  DependencyGraphSchemaBase,
  DependencyGraphSchema,
  DependencyGraphOutputSchema,
} from "../../../schemas/index.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";
import {
  fetchForeignKeys,
  fetchTableNodes,
  qualifiedName,
  checkSchemaExists,
  checkTableExists,
} from "../helpers.js";
import {
  detectCycles,
  calculateMaxDepth,
} from "../algorithms.js";

function buildReverseAdjacency(
  adjacency: Map<string, string[]>,
): Map<string, string[]> {
  const reverseAdjacency = new Map<string, string[]>();
  for (const [from, tos] of adjacency) {
    for (const to of tos) {
      const existing = reverseAdjacency.get(to) ?? [];
      existing.push(from);
      reverseAdjacency.set(to, existing);
    }
  }
  return reverseAdjacency;
}

function collectConnectedNodes(
  targetName: string,
  adjacency: Map<string, string[]>,
): Set<string> {
  const connected = new Set<string>([targetName]);
  const queue = [targetName];
  const reverseAdjacency = buildReverseAdjacency(adjacency);

  let head = 0;
  while (head < queue.length) {
    const current = queue[head++];
    if (current === undefined) continue;
    const forward = adjacency.get(current) ?? [];
    const backward = reverseAdjacency.get(current) ?? [];

    for (const neighbor of [...forward, ...backward]) {
      if (!connected.has(neighbor)) {
        connected.add(neighbor);
        queue.push(neighbor);
      }
    }
  }
  return connected;
}

function computeNodeDepths(
  rootTables: string[],
  adjacency: Map<string, string[]>,
  maxDepth: number,
): Map<string, number> {
  const nodeDepth = new Map<string, number>();
  for (const root of rootTables) {
    nodeDepth.set(root, 0);
  }

  const reverseAdjacency = buildReverseAdjacency(adjacency);
  let currentLevel = [...rootTables];
  let depth = 0;
  while (currentLevel.length > 0 && depth < maxDepth) {
    const nextLevel: string[] = [];
    for (const node of currentLevel) {
      for (const dependent of reverseAdjacency.get(node) ?? []) {
        if (!nodeDepth.has(dependent)) {
          nodeDepth.set(dependent, depth + 1);
          nextLevel.push(dependent);
        }
      }
    }
    currentLevel = nextLevel;
    depth++;
  }
  return nodeDepth;
}

function filterDependencyNodes(
  allNodes: Set<string>,
  adjacency: Map<string, string[]>,
  rootTables: string[],
  schema: string,
  table: string | undefined,
  maxDepthFilter: number | undefined,
): void {
  if (table) {
    const targetName = qualifiedName(schema, table);
    const connected = collectConnectedNodes(targetName, adjacency);
    for (const node of [...allNodes]) {
      if (!connected.has(node)) {
        allNodes.delete(node);
      }
    }
  }

  if (maxDepthFilter !== undefined && maxDepthFilter >= 0) {
    const nodeDepth = computeNodeDepths(rootTables, adjacency, maxDepthFilter);
    for (const node of [...allNodes]) {
      const d = nodeDepth.get(node);
      if (d === undefined || d > maxDepthFilter) {
        allNodes.delete(node);
      }
    }
  }
}

function buildGraphStructures(
  fks: Awaited<ReturnType<typeof fetchForeignKeys>>,
  tables: Awaited<ReturnType<typeof fetchTableNodes>>,
): {
  tableMap: Map<string, Awaited<ReturnType<typeof fetchTableNodes>>[number]>;
  adjacency: Map<string, string[]>;
  allNodes: Set<string>;
  rootTables: string[];
  leafTables: string[];
} {
  const tableMap = new Map(
    tables.map((t) => [qualifiedName(t.schema, t.table), t]),
  );
  const adjacency = new Map<string, string[]>();
  const allNodes = new Set<string>();

  for (const t of tables) {
    allNodes.add(qualifiedName(t.schema, t.table));
  }
  for (const fk of fks) {
    const from = qualifiedName(fk.fromSchema, fk.fromTable);
    const to = qualifiedName(fk.toSchema, fk.toTable);
    allNodes.add(from);
    allNodes.add(to);
    const existing = adjacency.get(from) ?? [];
    existing.push(to);
    adjacency.set(from, existing);
  }

  const dependents = new Set<string>();
  for (const [, neighbors] of adjacency) {
    for (const n of neighbors) {
      dependents.add(n);
    }
  }
  const rootTables = [...allNodes]
    .filter((n) => !adjacency.has(n) || (adjacency.get(n)?.length ?? 0) === 0)
    .sort();
  const leafTables = [...allNodes].filter((n) => !dependents.has(n)).sort();

  return { tableMap, adjacency, allNodes, rootTables, leafTables };
}

function formatDependencyGraphData(
  allNodes: Set<string>,
  tableMap: Map<string, Awaited<ReturnType<typeof fetchTableNodes>>[number]>,
  fks: Awaited<ReturnType<typeof fetchForeignKeys>>,
  cycles: string[][],
  rootTables: string[],
  leafTables: string[],
  originalNodeCount: number,
  maxDepth: number,
  limit: number,
  includeRowCounts: boolean,
  compact: boolean | undefined,
): Record<string, unknown> {
  let finalNodes = [...allNodes].sort();
  const isTruncated = finalNodes.length > limit;
  if (isTruncated) {
    finalNodes = finalNodes.slice(0, limit);
  }
  const activeNodes = new Set(finalNodes);

  const nodes = finalNodes.map((name) => {
    const info = tableMap.get(name);
    const parts = name.split(".");
    return {
      table: parts[1] ?? name,
      schema: parts[0] ?? "mysql",
      ...(includeRowCounts && info
        ? { rowCount: info.rowCount, sizeBytes: info.sizeBytes }
        : {}),
    };
  });

  const finalEdges = fks.filter(
    (fk) =>
      activeNodes.has(qualifiedName(fk.fromSchema, fk.fromTable)) &&
      activeNodes.has(qualifiedName(fk.toSchema, fk.toTable)),
  );

  const edges = compact
    ? finalEdges.map((fk) => ({
        from: qualifiedName(fk.fromSchema, fk.fromTable),
        to: qualifiedName(fk.toSchema, fk.toTable),
      }))
    : finalEdges.map((fk) => ({
        from: qualifiedName(fk.fromSchema, fk.fromTable),
        to: qualifiedName(fk.toSchema, fk.toTable),
        constraint: fk.constraintName,
        columns: fk.fromColumns.map((col, i) => ({
          from: col,
          to: fk.toColumns[i] ?? col,
        })),
        onDelete: fk.onDelete,
        onUpdate: fk.onUpdate,
      }));

  return {
    ...(nodes.length > 0 ? { nodes } : {}),
    ...(edges.length > 0 ? { edges } : {}),
    ...(cycles.length > 0 ? { circularDependencies: cycles } : {}),
    stats: {
      totalTables: originalNodeCount,
      totalRelationships: fks.length,
      maxDepth,
      ...(compact
        ? {}
        : {
            ...(rootTables.length > 0 ? { rootTables } : {}),
            ...(leafTables.length > 0 ? { leafTables } : {}),
          }),
    },
    ...(isTruncated
      ? {
          hint: `Result truncated to ${String(limit)} nodes. Use 'schema' filter to narrow the graph.`,
        }
      : {}),
  };
}

async function executeDependencyGraph(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = DependencyGraphSchema.parse(params) as {
      schema: string;
      table?: string;
      compact?: boolean;
      includeRowCounts?: boolean;
      limit?: number;
      maxDepth?: number;
    };

    await checkSchemaExists(adapter, parsed.schema);
    if (parsed.table) {
      await checkTableExists(adapter, parsed.table, parsed.schema);
    }

    const includeRowCounts = parsed.includeRowCounts !== false && !parsed.compact;
    const [fks, tables] = await Promise.all([
      fetchForeignKeys(adapter, parsed.schema),
      includeRowCounts
        ? fetchTableNodes(adapter, parsed.schema)
        : Promise.resolve([]),
    ]);

    const { tableMap, adjacency, allNodes, rootTables, leafTables } =
      buildGraphStructures(fks, tables);
    const cycles = detectCycles(adjacency);
    const maxDepth = calculateMaxDepth(adjacency, leafTables);

    const limit = Math.min(Math.max(parsed.limit ?? 100, 1), 500);
    const originalNodeCount = allNodes.size;

    filterDependencyNodes(
      allNodes,
      adjacency,
      rootTables,
      parsed.schema,
      parsed.table,
      parsed.maxDepth,
    );

    const data = formatDependencyGraphData(
      allNodes,
      tableMap,
      fks,
      cycles,
      rootTables,
      leafTables,
      originalNodeCount,
      maxDepth,
      limit,
      includeRowCounts,
      parsed.compact,
    );
    const tokenEstimate = Math.ceil(
      Buffer.byteLength(JSON.stringify(data), "utf8") / 4,
    );
    return withTokenEstimate({ success: true, data, metrics: { tokenEstimate } });
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error);
  }
}

export function createDependencyGraphTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_dependency_graph",
    title: "Dependency Graph",
    description:
      "Get the full foreign key dependency graph with cascade paths, row counts, circular dependency detection, and severity assessment. Agent-optimized structured output.",
    group: "introspection",
    inputSchema: DependencyGraphSchemaBase,
    outputSchema: DependencyGraphOutputSchema,
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) =>
      executeDependencyGraph(adapter, params),
  };
}
