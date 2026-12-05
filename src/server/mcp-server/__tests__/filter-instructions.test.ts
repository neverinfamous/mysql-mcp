import { describe, expect, it } from "vitest";
import { z } from "zod";
import { TOOL_GROUPS } from "../../../filtering/tool-constants.js";
import { parseToolFilter } from "../../../filtering/tool-filter.js";
import { buildServerInstructions } from "../mcp-server.js";
import { buildHelpDirectory } from "../resources.js";

const SECTIONS = {
  CORE: "## Quick Access",
  CODE_MODE: "# Code Mode",
  HELP_POINTERS: "## Help Resources",
} as const;

const ALL_GROUPS = [
  "core",
  "json",
  "transactions",
  "text",
  "fulltext",
  "stats",
  "spatial",
  "admin",
  "monitoring",
  "performance",
  "optimization",
  "backup",
  "replication",
  "partitioning",
  "schema",
  "introspection",
  "migration",
  "events",
  "sysschema",
  "security",
  "roles",
  "docstore",
  "cluster",
  "proxysql",
  "router",
  "shell",
  "vector",
  "gotchas",
] as const;

const HelpDirectorySchema = z.object({
  groups: z.array(z.object({ name: z.string() })),
});

const allTools = Object.values(TOOL_GROUPS).flatMap((names) => names.map((name) => ({ name })));

const configs: {
  label: string;
  filter: string | undefined;
  expect: { CORE: boolean; CODE_MODE: boolean; HELP_POINTERS: boolean };
  expectedGroups: readonly string[];
}[] = [
  {
    label: "Slim Instructions (No Filters)",
    filter: undefined,
    expect: { CORE: true, CODE_MODE: true, HELP_POINTERS: true },
    expectedGroups: ALL_GROUPS,
  },
  {
    label: "Core-only Filter (--tool-filter core,-codemode)",
    filter: "core,-codemode",
    expect: { CORE: true, CODE_MODE: false, HELP_POINTERS: true },
    expectedGroups: ["core", "gotchas"],
  },
  {
    label: "Stats Filter (--tool-filter stats,-codemode)",
    filter: "stats,-codemode",
    expect: { CORE: true, CODE_MODE: false, HELP_POINTERS: true },
    expectedGroups: ["stats", "gotchas"],
  },
  {
    label: "Multi-group Filter (--tool-filter core,json,text,stats,-codemode)",
    filter: "core,json,text,stats,-codemode",
    expect: { CORE: true, CODE_MODE: false, HELP_POINTERS: true },
    expectedGroups: ["core", "json", "text", "stats", "gotchas"],
  },
  {
    label: "Full Filter (--tool-filter full)",
    filter: "full",
    expect: { CORE: true, CODE_MODE: true, HELP_POINTERS: true },
    expectedGroups: ALL_GROUPS,
  },
  {
    label: "Codemode with Admin Excluded (--tool-filter codemode,-admin)",
    filter: "codemode,-admin",
    expect: { CORE: true, CODE_MODE: true, HELP_POINTERS: true },
    expectedGroups: ALL_GROUPS.filter((g) => g !== "admin"),
  },
];

describe("filter-aware instructions", () => {
  it.each(configs)("$label", (config) => {
    const parsed = parseToolFilter(config.filter);
    const instructions = buildServerInstructions(parsed.enabledTools);

    expect(instructions.includes(SECTIONS.CORE)).toBe(config.expect.CORE);
    expect(instructions.includes(SECTIONS.CODE_MODE)).toBe(config.expect.CODE_MODE);
    expect(instructions.includes(SECTIONS.HELP_POINTERS)).toBe(config.expect.HELP_POINTERS);
    expect(Math.round(instructions.length / 4)).toBeGreaterThan(0);

    const directory = buildHelpDirectory(parsed.enabledTools, allTools);
    const text = directory.contents[0]?.text;
    expect(text).toBeDefined();
    const payload = HelpDirectorySchema.parse(JSON.parse(text ?? ""));
    const names = payload.groups.map((group) => group.name).sort();
    if (config.filter === "codemode,-admin") {
      // Without explicit excludedTools, codemode exposes all groups; with excludedTools, admin is omitted
      expect(names).toEqual([...ALL_GROUPS].sort());
      const excluded = new Set(TOOL_GROUPS.admin);
      const filteredDir = buildHelpDirectory(parsed.enabledTools, allTools, excluded);
      const filteredPayload = HelpDirectorySchema.parse(JSON.parse(filteredDir.contents[0]?.text ?? ""));
      expect(filteredPayload.groups.map((g) => g.name).sort()).toEqual([...config.expectedGroups].sort());
    } else {
      expect(names).toEqual([...config.expectedGroups].sort());
    }
  });
});
