import {
  ProtocolError,
  ProtocolErrorCode,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import type {
  McpServer as SdkMcpServer,
  Variables,
} from "@modelcontextprotocol/server";
import type { McpServer } from "./mcp-server.js";
import { HELP_CONTENT } from "../../constants/server-instructions.js";
import { TOOL_GROUPS } from "../../filtering/tool-constants.js";
import {
  getEnabledGroups,
  getExplicitlyExcludedTools,
  getToolGroup,
} from "../../filtering/tool-filter.js";
import { metrics } from "../../observability/metrics/index.js";
import { logger } from "../../utils/logger.js";
import { isRecord } from "../../utils/type-guards.js";
import type { ToolDefinition } from "../../types/index.js";
import {
  extractJsonSchema,
  extractParameterSummary,
} from "./schema-extractor.js";
import { toolNameToMethodName } from "../../codemode/api/generator.js";
import { getAuthContext } from "../../auth/auth-context.js";
import { authorizeResourceScope } from "../../auth/scope-enforcement.js";

function stringifyWithTokenEstimate(payload: Record<string, unknown>): string {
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

interface HelpToolSummary {
  name: string;
  annotations?: { readOnlyHint?: boolean };
}

interface CachedHelpDirectory {
  [x: string]: unknown;
  contents: { uri: string; mimeType: string; text: string }[];
  ttlMs: number;
  cacheScope: "public";
}

const helpDirectoryCache = new WeakMap<
  Set<string>,
  WeakMap<readonly HelpToolSummary[], CachedHelpDirectory>
>();

function collectHelpDirectoryGroups(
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

const helpDirectoryExclCache = new WeakMap<
  ReadonlySet<string>,
  WeakMap<Set<string>, WeakMap<readonly HelpToolSummary[], CachedHelpDirectory>>
>();

export function buildHelpDirectory(
  enabledTools: Set<string>,
  allTools: readonly HelpToolSummary[],
  excludedTools?: ReadonlySet<string>,
): CachedHelpDirectory {
  const hasExclusions = excludedTools !== undefined && excludedTools.size > 0;
  let byTools: WeakMap<readonly HelpToolSummary[], CachedHelpDirectory> | undefined;
  let byEnabled: WeakMap<Set<string>, WeakMap<readonly HelpToolSummary[], CachedHelpDirectory>> | undefined;
  if (hasExclusions) {
    byEnabled = helpDirectoryExclCache.get(excludedTools);
    byTools = byEnabled?.get(enabledTools);
  } else {
    byTools = helpDirectoryCache.get(enabledTools);
  }
  const existing = byTools?.get(allTools);
  if (existing !== undefined) {
    return existing;
  }

  const codemodeEnabled = getEnabledGroups(enabledTools).has("codemode");
  const { includedToolCount, formattedGroups } = collectHelpDirectoryGroups(
    enabledTools,
    allTools,
    codemodeEnabled,
    excludedTools,
  );

  const built: CachedHelpDirectory = {
    contents: [
      {
        uri: "mysql://help",
        mimeType: "application/json",
        text: stringifyWithTokenEstimate({
          totalTools: includedToolCount,
          totalGroups: formattedGroups.length,
          groups: formattedGroups,
          hint: "Read mysql://help/{group} for detailed parameter info on each tool.",
        }),
      },
    ],
    ttlMs: 3600000,
    cacheScope: "public",
  };
  if (hasExclusions) {
    if (!byEnabled) {
      byEnabled = new WeakMap<Set<string>, WeakMap<readonly HelpToolSummary[], CachedHelpDirectory>>();
      helpDirectoryExclCache.set(excludedTools, byEnabled);
    }
    if (!byTools) {
      byTools = new WeakMap<readonly HelpToolSummary[], CachedHelpDirectory>();
      byEnabled.set(enabledTools, byTools);
    }
    byTools.set(allTools, built);
  } else {
    if (!byTools) {
      byTools = new WeakMap<readonly HelpToolSummary[], CachedHelpDirectory>();
      helpDirectoryCache.set(enabledTools, byTools);
    }
    byTools.set(allTools, built);
  }
  return built;
}

function formatGroupToolsForHelp(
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

interface HelpGroupCacheEntry {
  enabledTools: ReadonlySet<string>;
  rules: readonly unknown[] | undefined;
  allTools: readonly ToolDefinition[];
  byGroup: Map<string, string>;
}

interface ServerToolsCacheEntry {
  toolLists: readonly (readonly ToolDefinition[])[];
  merged: readonly ToolDefinition[];
}

const serverAllToolsCache = new WeakMap<McpServer, ServerToolsCacheEntry>();

function getCachedAllTools(server: McpServer): readonly ToolDefinition[] {
  const adapters = Array.from(server.getAdapters().values());
  if (adapters.length === 1) {
    return adapters[0]?.getToolDefinitions() ?? [];
  }
  const toolLists = adapters.map((adapter) => adapter.getToolDefinitions());
  const cached = serverAllToolsCache.get(server);
  if (
    cached?.toolLists.length === toolLists.length &&
    cached.toolLists.every((list, idx) => list === toolLists[idx])
  ) {
    return cached.merged;
  }
  const merged = toolLists.flat();
  serverAllToolsCache.set(server, { toolLists, merged });
  return merged;
}

const helpGroupCache = new WeakMap<McpServer, HelpGroupCacheEntry>();

function buildHelpGroupResponse(
  server: McpServer,
  uri: URL,
  variables: Variables,
): {
  contents: { uri: string; mimeType: string; text: string }[];
  ttlMs: number;
  cacheScope: "public";
} {
  const rawGroup = variables["group"];
  const group = Array.isArray(rawGroup) ? (rawGroup[0] ?? "") : (rawGroup ?? "");
  const content = HELP_CONTENT.get(group);

  if (!content) {
    throw new ProtocolError(
      ProtocolErrorCode.ResourceNotFound,
      `Help group '${group}' not found`,
    );
  }

  metrics.recordResourceRead(`mysql://help/${group}`);

  const toolFilter = server.getToolFilter();
  const allTools = getCachedAllTools(server);

  let cachedText: string | undefined;
  let cacheEntry = helpGroupCache.get(server);
  if (
    cacheEntry?.enabledTools === toolFilter.enabledTools &&
    cacheEntry.rules === toolFilter.rules &&
    cacheEntry.allTools === allTools
  ) {
    cachedText = cacheEntry.byGroup.get(group);
  }

  if (cachedText === undefined) {
    const codemodeEnabled = toolFilter.enabledTools.has("mysql_execute_code");
    const excludedTools = Array.isArray(toolFilter.rules)
      ? getExplicitlyExcludedTools(toolFilter)
      : undefined;
    const formattedTools = formatGroupToolsForHelp(
      group,
      allTools,
      codemodeEnabled,
      toolFilter.enabledTools,
      excludedTools,
    );

    cachedText = stringifyWithTokenEstimate({
      group,
      description: GROUP_DESCRIPTIONS[group] ?? `Documentation for ${group}`,
      toolCount: formattedTools.length,
      tools: formattedTools,
      helpContent: content,
    });

    if (
      cacheEntry?.enabledTools !== toolFilter.enabledTools ||
      cacheEntry.rules !== toolFilter.rules ||
      cacheEntry.allTools !== allTools
    ) {
      cacheEntry = {
        enabledTools: toolFilter.enabledTools,
        rules: toolFilter.rules,
        allTools,
        byGroup: new Map<string, string>(),
      };
      helpGroupCache.set(server, cacheEntry);
    }
    cacheEntry.byGroup.set(group, cachedText);
  }

  return {
    contents: [
      {
        uri: uri.href,
        mimeType: "application/json",
        text: cachedText,
      },
    ],
    ttlMs: 3600000,
    cacheScope: "public" as const,
  };
}

/**
 * Register mysql://help resources for on-demand reference documentation.
 */
export function registerHelpResources(
  server: McpServer,
  targetSdkServer?: SdkMcpServer,
): void {
  const sdkServer = targetSdkServer ?? server.getSdkServer();

  sdkServer.registerResource(
    "mysql_help",
    "mysql://help",
    {
      title: "MySQL Help Directory",
      description: "Directory of all available tool groups and tools",
      mimeType: "application/json",
      annotations: {
        audience: ["assistant"],
        priority: 0.9,
      },
    },
    () => {
      const authCtx = getAuthContext();
      if (authCtx !== undefined) {
        const authResult = authorizeResourceScope(authCtx.scopes, "mysql://help");
        if (!authResult.allowed) {
          throw new ProtocolError(
            ProtocolErrorCode.InvalidRequest,
            authResult.reason ?? "Insufficient scope for help resource",
          );
        }
      }
      metrics.recordResourceRead("mysql://help");
      const toolFilter = server.getToolFilter();
      const allTools = getCachedAllTools(server);
      return buildHelpDirectory(
        toolFilter.enabledTools,
        allTools,
        Array.isArray(toolFilter.rules)
          ? getExplicitlyExcludedTools(toolFilter)
          : undefined,
      );
    },
  );

  const template = new ResourceTemplate("mysql://help/{group}", {
    list: undefined,
  });
  sdkServer.registerResource(
    "mysql_help_group",
    template,
    {
      title: "MySQL Tool Group Help",
      description: "Specific documentation for a tool group",
      mimeType: "application/json",
      annotations: {
        audience: ["assistant"],
        priority: 0.8,
      },
    },
    (uri: URL, variables: Variables) => {
      const authCtx = getAuthContext();
      if (authCtx !== undefined) {
        const authResult = authorizeResourceScope(authCtx.scopes, uri.href);
        if (!authResult.allowed) {
          throw new ProtocolError(
            ProtocolErrorCode.InvalidRequest,
            authResult.reason ?? "Insufficient scope for help group resource",
          );
        }
      }
      return buildHelpGroupResponse(server, uri, variables);
    },
  );

  if (targetSdkServer === undefined) {
    logger.info("Help resources: mysql://help, mysql://help/{group}");
  }
}

export {
  registerDynamicTableResource,
  registerAuditResource,
  registerObservabilityResource,
} from "./system-resources.js";
