/**
 * mysql-mcp - Tool Filtering System
 *
 * Parses and applies tool filter rules from environment variables.
 * Compatible with db-mcp filtering syntax.
 *
 * Syntax:
 *   -group    → Disable all tools in a group
 *   +group    → Enable all tools in a group
 *   -tool     → Disable a specific tool
 *   +tool     → Enable a specific tool (after group disable)
 */

import type {
  ToolGroup,
  MetaGroup,
  ToolFilterConfig,
  ToolDefinition,
} from "../types/index.js";

/**
 * Cached list of all tool names
 * Lazy-initialized since TOOL_GROUPS is immutable
 */
let cachedAllToolNames: string[] | null = null;

/**
 * Reverse lookup map: tool name -> group
 * Lazy-initialized for O(1) tool group lookups
 */
let toolToGroupMap: Map<string, ToolGroup> | null = null;

/**
 * Cached meta-group tool expansions
 * Lazy-initialized to prevent array re-allocations
 */
let cachedMetaGroupTools: Map<MetaGroup, string[]> | null = null;

export { TOOL_GROUPS, META_GROUPS } from "./tool-constants.js";
import {
  TOOL_GROUPS as TOOL_GROUPS_IMPORTED,
  META_GROUPS as META_GROUPS_IMPORTED,
} from "./tool-constants.js";

const localToolGroups = TOOL_GROUPS_IMPORTED;
const localMetaGroups = META_GROUPS_IMPORTED;

/**
 * Get all tool names from all groups (cached)
 */
export function getAllToolNames(): string[] {
  if (cachedAllToolNames) {
    return cachedAllToolNames;
  }
  const groups = getToolGroupNames();
  cachedAllToolNames = groups.flatMap((group) => localToolGroups[group]);
  return cachedAllToolNames;
}

/**
 * Get or initialize the tool-to-group reverse lookup map
 */
function getToolToGroupMap(): Map<string, ToolGroup> {
  if (toolToGroupMap) {
    return toolToGroupMap;
  }

  toolToGroupMap = new Map<string, ToolGroup>();
  const groups = getToolGroupNames();
  for (const group of groups) {
    for (const tool of localToolGroups[group]) {
      toolToGroupMap.set(tool, group);
    }
  }
  return toolToGroupMap;
}

/**
 * Get the group for a specific tool (O(1) lookup)
 */
export function getToolGroup(toolName: string): ToolGroup | undefined {
  return getToolToGroupMap().get(toolName);
}

/**
 * Clear all caches - useful for testing
 */
export function clearToolFilterCaches(): void {
  cachedAllToolNames = null;
  toolToGroupMap = null;
  cachedMetaGroupTools = null;
}

function getToolGroupNames(): ToolGroup[] {
  return Object.keys(localToolGroups).filter(isToolGroup);
}

/**
 * Check if a name is a valid tool group
 */
function isToolGroup(name: string): name is ToolGroup {
  return Object.hasOwn(localToolGroups, name);
}

/**
 * Check if a name is a valid meta-group
 */
function isMetaGroup(name: string): name is MetaGroup {
  return Object.hasOwn(localMetaGroups, name);
}

/**
 * Get all tool names from a meta-group
 */
export function getMetaGroupTools(metaGroup: MetaGroup): string[] {
  cachedMetaGroupTools ??= new Map<MetaGroup, string[]>();

  let tools = cachedMetaGroupTools.get(metaGroup);
  if (tools) {
    return tools;
  }

  tools = [];
  for (const group of localMetaGroups[metaGroup]) {
    tools.push(...localToolGroups[group]);
  }
  
  cachedMetaGroupTools.set(metaGroup, tools);
  return tools;
}

function updateToolSet(
  enabledTools: Set<string>,
  items: readonly string[],
  isExclude: boolean,
): void {
  for (const item of items) {
    if (isExclude) enabledTools.delete(item);
    else enabledTools.add(item);
  }
}

function applyToolFilterPart(
  part: string,
  allTools: string[],
  enabledTools: Set<string>,
  rules: ToolFilterConfig["rules"],
): void {
  let isInclude = true;
  let isExclude = false;
  let target = part;

  if (part.startsWith("+")) {
    target = part.substring(1);
  } else if (part.startsWith("-")) {
    isInclude = false;
    isExclude = true;
    target = part.substring(1);
  }

  if (target === "all") {
    rules.push({
      type: isInclude ? "include" : "exclude",
      target: "all",
      isGroup: true,
    });
    if (isExclude) enabledTools.clear();
    else updateToolSet(enabledTools, allTools, false);
    return;
  }

  const targetIsMetaGroup = isMetaGroup(target);
  const targetIsGroup = isToolGroup(target);

  rules.push({
    type: isInclude ? "include" : "exclude",
    target,
    isGroup: targetIsGroup || targetIsMetaGroup,
  });

  if (targetIsMetaGroup && isMetaGroup(target)) {
    updateToolSet(enabledTools, getMetaGroupTools(target), isExclude);
  } else if (isToolGroup(target)) {
    updateToolSet(enabledTools, localToolGroups[target], isExclude);
  } else if (isExclude) {
    enabledTools.delete(target);
  } else {
    enabledTools.add(target);
  }
}

/**
 * Parse a tool filter string into structured rules
 *
 * @param filterString - The filter string (e.g., "-base-nosql,-ecosystem,+starter")
 * @returns Parsed filter configuration
 */
export function parseToolFilter(
  filterString: string | undefined,
): ToolFilterConfig {
  if (!filterString || filterString.trim() === "") {
    return { raw: "", rules: [], enabledTools: new Set(getMetaGroupTools("starter")) };
  }

  const rules: ToolFilterConfig["rules"] = [];
  const parts = filterString.split(",").map((p) => p.trim()).filter((p) => p);
  const firstPart = parts[0];
  if (!firstPart) {
    return { raw: filterString, rules: [], enabledTools: new Set<string>(getMetaGroupTools("starter")) };
  }

  const startsWithExclude = firstPart.startsWith("-");
  const needsAllTools =
    startsWithExclude || parts.some((p) => p === "all" || p === "+all" || p === "-all");
  const allTools = needsAllTools ? getAllToolNames() : [];
  const enabledTools = startsWithExclude
    ? new Set<string>(allTools)
    : new Set<string>();

  let hasExcludeRule = false;
  for (const part of parts) {
    if (part) {
      if (part.startsWith("-")) hasExcludeRule = true;
      applyToolFilterPart(part, allTools, enabledTools, rules);
    }
  }

  // Auto-inject codemode tools (mysql_execute_code) in whitelist mode unless explicitly excluded.
  if (!startsWithExclude && enabledTools.size > 0) {
    const excludedSet = hasExcludeRule
      ? getExplicitlyExcludedTools({ raw: filterString, rules, enabledTools })
      : null;
    const toInject = excludedSet
      ? localToolGroups.codemode.filter((t) => !excludedSet.has(t))
      : localToolGroups.codemode;
    if (toInject.length > 0) {
      updateToolSet(enabledTools, toInject, false);
    }
  }

  return { raw: filterString, rules, enabledTools };
}

const excludedToolsCache = new WeakMap<
  readonly ToolFilterConfig["rules"][number][],
  Set<string>
>();

/**
 * Compute the set of tools explicitly excluded by `-group`/`-tool` filter rules.
 * Used to enforce explicit exclusions across Code Mode `mysql.*` bindings.
 */
export function getExplicitlyExcludedTools(
  config: ToolFilterConfig,
): Set<string> {
  const cached = excludedToolsCache.get(config.rules);
  if (cached !== undefined) {
    return cached;
  }
  const excluded = new Set<string>();
  const allTools = getAllToolNames();
  for (const rule of config.rules) {
    if (rule.target === "all") {
      if (rule.type === "exclude") {
        for (const tool of allTools) excluded.add(tool);
      } else {
        excluded.clear();
      }
      continue;
    }
    const targets = isMetaGroup(rule.target)
      ? getMetaGroupTools(rule.target)
      : isToolGroup(rule.target)
        ? localToolGroups[rule.target]
        : [rule.target];
    if (rule.type === "exclude") {
      for (const tool of targets) {
        excluded.add(tool);
      }
    } else {
      for (const tool of targets) {
        excluded.delete(tool);
      }
    }
  }
  excludedToolsCache.set(config.rules, excluded);
  return excluded;
}

/**
 * Check if a tool is enabled based on filter configuration
 */
export function isToolEnabled(
  toolName: string,
  config: ToolFilterConfig,
): boolean {
  return config.enabledTools.has(toolName);
}

/**
 * Get all active tool groups based on the enabled tools set
 */
export function getEnabledGroups(enabledTools: Set<string>): Set<ToolGroup> {
  const groups = new Set<ToolGroup>();
  for (const tool of enabledTools) {
    const group = getToolGroup(tool);
    if (group) {
      groups.add(group);
    }
  }
  return groups;
}

/**
 * Filter a list of tool definitions based on filter configuration
 */
export function filterTools(
  tools: ToolDefinition[],
  config: ToolFilterConfig,
): ToolDefinition[] {
  return tools.filter((tool) => config.enabledTools.has(tool.name));
}

/**
 * Get the tool filter from environment variable
 */
export function getToolFilterFromEnv(): ToolFilterConfig {
  const filterString =
    process.env["TOOL_FILTER"] ?? "";
  return parseToolFilter(filterString);
}

/**
 * Calculate token savings from tool filtering
 * Assumes ~200 tokens per tool definition (description + parameters)
 */
export function calculateTokenSavings(
  totalTools: number,
  enabledTools: number,
  tokensPerTool = 200,
): { tokensSaved: number; percentSaved: number } {
  const disabledTools = totalTools - enabledTools;
  const tokensSaved = disabledTools * tokensPerTool;
  const percentSaved =
    totalTools > 0 ? Math.round((disabledTools / totalTools) * 100) : 0;

  return { tokensSaved, percentSaved };
}

/**
 * Generate a summary of the current filter configuration
 */
export function getFilterSummary(config: ToolFilterConfig): string {
  const allTools = getAllToolNames();
  const enabledCount = config.enabledTools.size;
  const totalCount = allTools.length;

  const lines: string[] = [
    `Tool Filter Summary:`,
    `  Enabled: ${enabledCount}/${totalCount} tools`,
  ];

  if (config.rules.length > 0) {
    lines.push(`  Rules applied:`);
    for (const rule of config.rules) {
      const prefix = rule.type === "include" ? "+" : "-";
      // Determine type: meta-group, group, or tool
      let type: string;
      if (isMetaGroup(rule.target)) {
        type = "meta-group";
      } else if (rule.isGroup) {
        type = "group";
      } else {
        type = "tool";
      }
      lines.push(`    ${prefix}${rule.target} (${type})`);
    }
  }

  // Show disabled groups
  const disabledGroups: string[] = [];
  const partialGroups: string[] = [];

  const groups = getToolGroupNames();
  for (const group of groups) {
    const groupTools = localToolGroups[group];
    const enabledInGroup = groupTools.filter((t) =>
      config.enabledTools.has(t),
    ).length;

    if (enabledInGroup === 0) {
      disabledGroups.push(group);
    } else if (enabledInGroup < groupTools.length) {
      partialGroups.push(`${group} (${enabledInGroup}/${groupTools.length})`);
    }
  }

  if (disabledGroups.length > 0) {
    lines.push(`  Disabled groups: ${disabledGroups.join(", ")}`);
  }

  if (partialGroups.length > 0) {
    lines.push(`  Partial groups: ${partialGroups.join(", ")}`);
  }

  const { tokensSaved, percentSaved } = calculateTokenSavings(
    totalCount,
    enabledCount,
  );
  if (tokensSaved > 0) {
    lines.push(`  Token savings: ~${tokensSaved} tokens (${percentSaved}%)`);
  }

  return lines.join("\n");
}

/**
 * Get a list of all tool groups with their tool counts
 */
export function getToolGroupInfo(): {
  group: ToolGroup;
  count: number;
  tools: string[];
}[] {
  const groups = getToolGroupNames();
  return groups.map((group) => ({
    group,
    count: localToolGroups[group].length,
    tools: [...localToolGroups[group]],
  }));
}

/**
 * Get a list of all meta-groups with their expanded tool counts
 */
export function getMetaGroupInfo(): {
  metaGroup: MetaGroup;
  groups: ToolGroup[];
  count: number;
}[] {
  return Object.entries(localMetaGroups).flatMap(([metaGroup, groups]) =>
    isMetaGroup(metaGroup)
      ? [{ metaGroup, groups, count: getMetaGroupTools(metaGroup).length }]
      : [],
  );
}
