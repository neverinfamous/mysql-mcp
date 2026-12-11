import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { TOOL_GROUPS } from '../../src/filtering/tool-constants.js';
import { TEST_FILES } from './test-manifest.js';
import type { DirectoryConfig, TestDirectory, TestFileEntry } from './lib/types.js';
import { toCodeModeName } from './lib/namespace-transform.js';
import { renderTestPrompt } from './lib/render-template.js';

const TEST_DIR = path.resolve('./test-server');

const DIRECTORY_CONFIGS: Record<TestDirectory, DirectoryConfig> = {
  "test-tool-groups": {
    titleType: "Tool Group Testing",
    executionMode: "Please conduct an exhaustive, deterministic test of the tool group specified in the checklist below using live direct MCP tool calls — not scripts/terminal or usability fuzzing.",
    coverageMatrixHeaders: ["Tool", "Direct Call (Happy Path)", "Domain Error", "Zod Empty Param", "Alias Acceptance"],
    commitScope: "tool-groups",
    useCodeModeNamespace: false,
  },
  "test-advanced": {
    titleType: "Advanced Stress Testing",
    executionMode: "Execute ALL tests below using ONLY code mode (`mysql_execute_code`). These are second-pass stress tests — basic checklists must pass first. Do not skip tests. Return an aggregated `failures` array.",
    coverageMatrixHeaders: ["Tool", "Code Mode (Happy Path)", "Code Mode (Domain Error/Zod Error)"],
    commitScope: "advanced",
    useCodeModeNamespace: true,
  },
  "test-usability": {
    titleType: "Usability & Hallucination Test",
    executionMode: "Organically test the tool group using ONLY code mode (`mysql_execute_code`), intentionally fuzzing the inputs to discover agent hallucinations, and permanently hardening the codebase against them.",
    coverageMatrixHeaders: ["Tool", "Fuzz Call", "Hallucination Found", "Fix Applied"],
    commitScope: "usability",
    useCodeModeNamespace: true,
  },
  "test-usability-direct": {
    titleType: "Direct Usability & Hallucination Test",
    executionMode: "Organically test the tool group using ONLY direct MCP tool calls, intentionally fuzzing the inputs to discover agent hallucinations, and permanently hardening the codebase against them.",
    coverageMatrixHeaders: ["Tool", "Fuzz Call", "Hallucination Found", "Fix Applied"],
    commitScope: "usability",
    useCodeModeNamespace: false,
  }
};

function validateSSoT() {
  const allValidTools = new Set(Object.values(TOOL_GROUPS).flat());
  const groupToolSets = new Map<string, ReadonlySet<string>>(
    Object.entries(TOOL_GROUPS).map(([g, list]) => [g, new Set(list)]),
  );
  const nonCodemodeTools = [...allValidTools].filter((t) => t !== 'mysql_execute_code');
  const toolsByDir = new Map<TestDirectory, Set<string>>();

  const seenFiles = new Set<string>();
  const ecosystemGroups = new Set(['cluster', 'proxysql', 'router', 'shell']);

  for (const entry of TEST_FILES) {
    const fileKey = `${entry.directory}/${entry.filename}`;
    if (seenFiles.has(fileKey)) {
      throw new Error(`SSoT Validation Failed: Duplicate manifest entry '${fileKey}'.`);
    }
    seenFiles.add(fileKey);

    if (entry.tools.length === 0) {
      throw new Error(`SSoT Validation Failed: Manifest entry '${fileKey}' has no tools.`);
    }

    if (entry.directory === 'test-tool-groups') {
      const expectedPartial = ecosystemGroups.has(entry.group)
        ? 'test-tool-groups-ecosystem.content.md'
        : 'test-tool-groups.content.md';
      if (entry.contentPartial !== expectedPartial) {
        throw new Error(
          `SSoT Validation Failed: Group '${entry.group}' in '${fileKey}' must use '${expectedPartial}'.`,
        );
      }
    }

    const groupSet = groupToolSets.get(entry.group);
    if (!groupSet) {
      throw new Error(`SSoT Validation Failed: Unknown group '${entry.group}' in '${entry.filename}'.`);
    }
    let dirSet = toolsByDir.get(entry.directory);
    if (!dirSet) {
      dirSet = new Set<string>();
      toolsByDir.set(entry.directory, dirSet);
    }
    for (const tool of entry.tools) {
      if (!allValidTools.has(tool)) {
        throw new Error(`SSoT Validation Failed: Tool '${tool}' in file '${entry.filename}' does not exist in TOOL_GROUPS.`);
      }
      if (!groupSet.has(tool)) {
        throw new Error(`SSoT Validation Failed: Tool '${tool}' in '${entry.filename}' does not belong to TOOL_GROUPS['${entry.group}'].`);
      }
      if (entry.directory !== 'test-advanced' && dirSet.has(tool)) {
        throw new Error(`SSoT Validation Failed: Duplicate tool '${tool}' in '${entry.directory}' (${entry.filename}).`);
      }
      dirSet.add(tool);
    }
  }

  for (const dir of ['test-tool-groups', 'test-usability', 'test-usability-direct'] as const) {
    const dirTools = toolsByDir.get(dir) ?? new Set<string>();
    const missing = nonCodemodeTools.filter((t) => !dirTools.has(t));
    if (missing.length > 0) {
      throw new Error(`SSoT Validation Failed: ${dir} is missing TOOL_GROUPS tools: ${missing.join(', ')}`);
    }
  }

  const advancedTools = toolsByDir.get('test-advanced') ?? new Set<string>();
  if (!advancedTools.has('mysql_execute_code')) {
    throw new Error(`SSoT Validation Failed: test-advanced must cover mysql_execute_code.`);
  }
}



export function renderManifestEntry(entry: TestFileEntry): string {
  const dirConfig = DIRECTORY_CONFIGS[entry.directory];

  const toolNames = dirConfig.useCodeModeNamespace
    ? entry.tools.map((t) => toCodeModeName(t, entry.group))
    : entry.tools;

  const totalToolCount = Object.values(TOOL_GROUPS).flat().length;
  const schemaRef = `> See \`test-seed.sql\` in the \`test-server/\` directory for the complete test database schema, and \`code-map.md\` for the categorized ${totalToolCount}-tool inventory. For strict tool input schemas, rely on the native MCP tool definitions, \`mysql://help/{group}\`, or \`src/adapters/mysql/schemas/\`.`;

  let testContent;
  if (entry.contentPartial) {
    const partialPath = path.join(TEST_DIR, 'scripts', 'content', entry.contentPartial);
    if (fs.existsSync(partialPath)) {
      testContent = fs.readFileSync(partialPath, 'utf-8').trim();
    } else {
      throw new Error(`Missing content partial: ${partialPath}`);
    }
  } else {
    testContent = ``;
  }

  const tasks = toolNames.map((t) => `- [ ] Ensure full coverage for ${t}`).join('\n');
  if (testContent) {
    if (/^## Tasks\b/m.test(testContent)) {
      testContent += `\n\n### Verification Checklist\n\n${tasks}\n`;
    } else {
      testContent += `\n\n## Tasks\n\n${tasks}\n`;
    }
  } else {
    testContent = `## Tasks\n\n${tasks}\n`;
  }

  let explicitToolsList = "";
  if (toolNames.length > 0) {
    explicitToolsList = `### Explicit Tool Coverage Requirements\n\n**CRITICAL**: You MUST rigorously test every single tool listed below in this test pass. Ensure that realistic data scenarios, edge cases, and all error paths are validated for each tool:\n\n` + toolNames.map((t) => `- \`${t}\``).join("\n") + "\n";
  }

  const executionMode = dirConfig.executionMode;
  const coverageMatrixHeaders = dirConfig.coverageMatrixHeaders;

  const emptyCols = Array(coverageMatrixHeaders.length - 1).fill("   ").join("|");
  const divider = "|" + Array(coverageMatrixHeaders.length).fill("---").join("|") + "|";
  const headerRow = "| " + coverageMatrixHeaders.join(" | ") + " |";
  const rows = toolNames.map((t) => `| \`${t}\` |${emptyCols}|`);

  let coverageMatrix;
  if (toolNames.length > 0) {
    coverageMatrix = headerRow + "\n" + divider + "\n" + rows.join("\n");
  } else {
    coverageMatrix = headerRow + "\n" + divider;
  }

  return renderTestPrompt({
    titleType: dirConfig.titleType,
    groupName: entry.group,
    executionMode,
    schemaRef,
    coverageMatrix,
    explicitToolsList,
    testContent,
    commitScope: dirConfig.commitScope,
    executionRulesLabel: dirConfig.useCodeModeNamespace
      ? 'Code Mode execution'
      : 'Direct MCP execution',
  });
}

function generateFiles() {
  for (const entry of TEST_FILES) {
    const rendered = renderManifestEntry(entry);
    const outPath = path.join(TEST_DIR, entry.directory, entry.filename);
    fs.writeFileSync(outPath, rendered);
  }
}

async function main() {
  validateSSoT();
  generateFiles();
  console.log("Tests generated successfully.");
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
