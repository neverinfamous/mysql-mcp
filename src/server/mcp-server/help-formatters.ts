import { TOOL_GROUPS } from "../../filtering/tool-constants.js";
import { getToolGroup } from "../../filtering/tool-filter.js";
import { isRecord } from "../../utils/type-guards.js";
import type { ToolDefinition } from "../../types/index.js";
import {
  extractJsonSchema,
  extractParameterSummary,
} from "./schema-extractor.js";
import { toolNameToMethodName } from "../../codemode/api/generator.js";

export function stringifyWithTokenEstimate(payload: Record<string, unknown>): string {
  const initial = JSON.stringify({ ...payload, _meta: { tokenEstimate: 0 } }, null, 2);
  const tokenEstimate = Math.ceil(initial.length / 4);
  const needle = '"tokenEstimate": 0';
  const idx = initial.lastIndexOf(needle);
  if (idx === -1) return initial;
  return `${initial.slice(0, idx)}"tokenEstimate": ${String(tokenEstimate)}${initial.slice(idx + needle.length)}`;
}

const TOOL_GROUP_SETS = new Map<string, ReadonlySet<string>>(
  Object.entries(TOOL_GROUPS).map(([k, list]) => [k, new Set<string>(list)]),
);

export const GROUP_DESCRIPTIONS: Record<string, string> = {
  core: "Basic CRUD, schema operations, and query execution",
  json: "JSON data manipulation and querying",
  text: "Text string operations and manipulation",
  fulltext: "Full-text search indexing and querying",
  performance: "Performance Schema insights and tuning",
  optimization: "Query optimization and EXPLAIN analysis",
  admin: "Server administration and configuration",
  monitoring: "Server status and monitoring metrics",
  backup: "Database backup and restoration",
  replication: "Replication status and management",
  partitioning: "Table partitioning operations",
  transactions: "Transaction management and isolation levels",
  router: "MySQL Router configuration and status",
  proxysql: "ProxySQL configuration and connection pooling",
  shell: "MySQL Shell operations and script execution",
  schema: "Information Schema queries and database metadata",
  events: "Event Scheduler and scheduled tasks",
  sysschema: "Sys Schema for DBA diagnostics",
  stats: "Statistical analysis, window functions, and optimizer histograms",
  spatial: "Geospatial data types and GIS functions",
  security: "Users, grants, and TLS configuration",
  cluster: "InnoDB Cluster and Group Replication",
  roles: "Role-based access control (RBAC)",
  docstore: "X DevAPI and Document Store",
  introspection: "Schema dependency graphs, topological sort, cascade simulation, and migration risk analysis",
  migration: "Schema migration versioning, tracking, and rollback",
  vector: "Vector embeddings and similarity search",
  codemode: "Sandboxed JavaScript execution via isolated-vm V8 isolate",
  gotchas: "Crucial context and behavioral rules for MySQL interactions",
};

export interface HelpToolSummary {
  name: string;
  annotations?: { readOnlyHint?: boolean };
}

export interface CachedHelpDirectory {
  [x: string]: unknown;
  contents: { uri: string; mimeType: string; text: string }[];
  ttlMs: number;
  cacheScope: "public";
}

export function collectHelpDirectoryGroups(
  enabledTools: Set<string>,
  allTools: readonly HelpToolSummary[],
  codemodeEnabled: boolean,
  excludedTools?: ReadonlySet<string>,
): {
  includedToolCount: number;
  formattedGroups: {
    name: string;
    description: string;
    toolCount: number;
    readOnly: boolean;
    tools: string[];
    helpUri: string;
  }[];
} {
  const groups: Record<string, { tools: string[]; allReadOnly: boolean }> = {};
  let includedToolCount = 0;

  for (const tool of allTools) {
    if (codemodeEnabled) {
      if (excludedTools?.has(tool.name)) continue;
    } else if (!enabledTools.has(tool.name)) {
      continue;
    }

    const toolGroup = getToolGroup(tool.name) ?? "core";
    if (toolGroup === "codemode") continue;

    const entry = (groups[toolGroup] ??= { tools: [], allReadOnly: true });
    entry.tools.push(tool.name);
    includedToolCount++;
    if (tool.annotations?.readOnlyHint !== true) {
      entry.allReadOnly = false;
    }
  }

  groups["gotchas"] = { tools: [], allReadOnly: true };

  const formattedGroups = Object.keys(groups).map((groupName) => {
    const groupInfo = groups[groupName];
    const toolCount = groupInfo?.tools.length ?? 0;
    const readOnly =
      groupName === "gotchas" ||
      (toolCount > 0 && groupInfo?.allReadOnly === true);
    return {
      name: groupName,
      description:
        GROUP_DESCRIPTIONS[groupName] || `Tools related to ${groupName}`,
      toolCount,
      readOnly,
      tools: groupInfo?.tools ?? [],
      helpUri: `mysql://help/${groupName}`,
    };
  });

  return { includedToolCount, formattedGroups };
}

export function formatGroupToolsForHelp(
  group: string,
  allTools: readonly ToolDefinition[],
  codemodeEnabled: boolean,
  enabledTools: ReadonlySet<string>,
  excludedTools?: ReadonlySet<string>,
): {
  name: string;
  title: string;
  description: string;
  parameters: {
    name: string;
    type: string;
    required: boolean;
    description?: string;
  }[];
  annotations: Record<string, unknown>;
  hasOutputSchema: boolean;
}[] {
  const groupToolSet = TOOL_GROUP_SETS.get(group);
  const toolDefs = groupToolSet
    ? allTools.filter((t) => {
        if (!groupToolSet.has(t.name)) return false;
        if (codemodeEnabled) {
          return !excludedTools?.has(t.name);
        }
        return enabledTools.has(t.name);
      })
    : [];

  return toolDefs.map((tool) => {
    let parameters: {
      name: string;
      type: string;
      required: boolean;
      description?: string;
    }[] = [];
    const hasOutputSchema = Boolean(tool.outputSchema);

    try {
      const jsonSchema = extractJsonSchema(tool.inputSchema);
      if (jsonSchema !== null) {
        parameters = extractParameterSummary(jsonSchema);
      }
    } catch {
      // Fallback if extraction fails
    }

    let toolName = tool.name;
    if (codemodeEnabled) {
      const methodName = toolNameToMethodName(tool.name, group);
      toolName = `mysql.${group}.${methodName}`;
    }

    return {
      name: toolName,
      title: tool.title ?? toolName,
      description: tool.description,
      parameters,
      annotations: isRecord(tool.annotations) ? tool.annotations : {},
      hasOutputSchema,
    };
  });
}
