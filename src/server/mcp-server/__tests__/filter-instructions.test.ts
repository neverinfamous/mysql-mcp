import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { TOOL_GROUPS } from "../../../filtering/tool-constants.js";
import { parseToolFilter } from "../../../filtering/tool-filter.js";
import { HELP_CONTENT } from "../../../constants/server-instructions.js";
import { INSTRUCTIONS } from "../../../constants/instructions/base.js";
import { buildServerInstructions } from "../mcp-server.js";
import { buildHelpDirectory, buildHelpGroupResponse, GROUP_DESCRIPTIONS } from "../resources.js";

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

  it("keeps HELP_CONTENT, GROUP_DESCRIPTIONS, and compiled instructions synchronized with markdown SSoT", () => {
    const expectedKeys = [...Object.keys(TOOL_GROUPS), "gotchas"];
    for (const key of expectedKeys) {
      expect(HELP_CONTENT.has(key), `HELP_CONTENT missing '${key}'`).toBe(true);
      expect(
        typeof GROUP_DESCRIPTIONS[key] === "string" &&
          GROUP_DESCRIPTIONS[key].trim().length > 0,
        `GROUP_DESCRIPTIONS missing '${key}'`,
      ).toBe(true);
    }

    const mdDir = path.resolve("src/constants/instructions/markdown");
    const mdFiles = fs
      .readdirSync(mdDir)
      .filter((f) => f.endsWith(".md") && f !== "README.md");

    for (const file of mdFiles) {
      const stem = file.replace(/\.md$/, "");
      const raw = fs
        .readFileSync(path.join(mdDir, file), "utf8")
        .replace(/\r\n/g, "\n")
        .trim();
      const compiled =
        stem === "overview" ? INSTRUCTIONS : HELP_CONTENT.get(stem);
      expect(
        compiled?.replace(/\r\n/g, "\n").trim(),
        `Compiled instruction drift for ${file} — run pnpm run generate:instructions`,
      ).toBe(raw);
    }
  });

  it("rejects disabled or excluded groups on mysql://help/{group}", () => {
    const createMockServer = (filterStr: string) => {
      const parsed = parseToolFilter(filterStr);
      return {
        getToolFilter: () => parsed,
        getAdapters: () => [{ getToolDefinitions: () => allTools }],
      } as never;
    };

    const coreOnlyServer = createMockServer("core,-codemode");
    expect(() =>
      buildHelpGroupResponse(coreOnlyServer, new URL("mysql://help/router"), {
        group: "router",
      }),
    ).toThrow(/not enabled/i);
    expect(() =>
      buildHelpGroupResponse(coreOnlyServer, new URL("mysql://help/codemode"), {
        group: "codemode",
      }),
    ).toThrow(/not enabled/i);
    expect(
      buildHelpGroupResponse(coreOnlyServer, new URL("mysql://help/core"), {
        group: "core",
      }).contents[0]?.text,
    ).toContain('"group": "core"');
    expect(
      buildHelpGroupResponse(coreOnlyServer, new URL("mysql://help/gotchas"), {
        group: "gotchas",
      }).contents[0]?.text,
    ).toContain('"group": "gotchas"');

    const noAdminServer = createMockServer("codemode,-admin");
    expect(() =>
      buildHelpGroupResponse(noAdminServer, new URL("mysql://help/admin"), {
        group: "admin",
      }),
    ).toThrow(/not enabled/i);
  });
});
