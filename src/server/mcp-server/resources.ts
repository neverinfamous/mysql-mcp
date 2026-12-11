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
import {
  getEnabledGroups,
  getExplicitlyExcludedTools,
} from "../../filtering/tool-filter.js";
import { metrics } from "../../observability/metrics/index.js";
import { logger } from "../../utils/logger.js";
import { sanitizeLogText } from "../../utils/log-sanitizer.js";
import type { ToolDefinition } from "../../types/index.js";
import { getAuthContext } from "../../auth/auth-context.js";
import { authorizeResourceScope } from "../../auth/scope-enforcement.js";
import {
  GROUP_DESCRIPTIONS,
  stringifyWithTokenEstimate,
  collectHelpDirectoryGroups,
  formatGroupToolsForHelp,
  type HelpToolSummary,
  type CachedHelpDirectory,
} from "./help-formatters.js";

export { GROUP_DESCRIPTIONS };

const helpDirectoryCache = new WeakMap<
  Set<string>,
  WeakMap<readonly HelpToolSummary[], CachedHelpDirectory>
>();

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

function resolveHelpGroupText(
  server: McpServer,
  group: string,
  content: string,
): string {
  const toolFilter = server.getToolFilter();
  const codemodeEnabled = toolFilter.enabledTools.has("mysql_execute_code");
  if (group === "codemode" && !codemodeEnabled) {
    throw new ProtocolError(
      ProtocolErrorCode.ResourceNotFound,
      `Help group '${sanitizeLogText(group)}' is not enabled under the active tool filter`,
    );
  }

  const allTools = getCachedAllTools(server);
  let cacheEntry = helpGroupCache.get(server);
  if (
    cacheEntry?.enabledTools === toolFilter.enabledTools &&
    cacheEntry.rules === toolFilter.rules &&
    cacheEntry.allTools === allTools
  ) {
    const cached = cacheEntry.byGroup.get(group);
    if (cached !== undefined) return cached;
  }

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

  if (group !== "gotchas" && group !== "codemode" && formattedTools.length === 0) {
    throw new ProtocolError(
      ProtocolErrorCode.ResourceNotFound,
      `Help group '${sanitizeLogText(group)}' is not enabled under the active tool filter`,
    );
  }

  const text = stringifyWithTokenEstimate({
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
  cacheEntry.byGroup.set(group, text);
  return text;
}

export function buildHelpGroupResponse(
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
      `Help group '${sanitizeLogText(group)}' not found`,
    );
  }

  const text = resolveHelpGroupText(server, group, content);
  metrics.recordResourceRead(`mysql://help/${group}`);

  return {
    contents: [
      {
        uri: uri.href,
        mimeType: "application/json",
        text,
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
