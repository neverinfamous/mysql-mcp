import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TEST_FILES } from './test-manifest.js';
import { renderManifestEntry } from './generate-tests.js';
import { TOOL_GROUPS } from '../../src/filtering/tool-constants.js';

const rawOutArg = process.argv[2];
if (rawOutArg !== undefined && rawOutArg.trim() === '') {
  console.error('Output path argument must not be blank.');
  process.exit(1);
}
const outPath = rawOutArg ?? path.join(os.tmpdir(), 'mysql-mcp-ssot-mapping.md');

const allToolsInGroups = new Set<string>();
for (const tools of Object.values(TOOL_GROUPS)) {
  for (const tool of tools) {
    allToolsInGroups.add(tool);
  }
}

const groupToolSets = new Map<string, ReadonlySet<string>>(
  Object.entries(TOOL_GROUPS).map(([g, list]) => [g, new Set(list)]),
);

const toolsInManifest = new Set<string>();
const toolsByDir: Record<string, Set<string>> = {};
const testFileMapping: Record<string, string[]> = {};
const invalidGroupTools: string[] = [];
const duplicateToolsByDir: Record<string, string[]> = {};
const duplicateFiles: string[] = [];
const invalidEcosystemPartials: string[] = [];
const missingInstructionMarkdown: string[] = [];
const invalidAdvancedEntries: string[] = [];
const driftedGeneratedFiles: string[] = [];
const seenManifestFiles = new Set<string>();
const ECOSYSTEM_GROUPS = new Set(['cluster', 'proxysql', 'router', 'shell']);
const INSTRUCTIONS_MD_DIR = path.resolve('./src/constants/instructions/markdown');
const TEST_DIR = path.resolve('./test-server');

for (const entry of TEST_FILES) {
  const fileKey = `${entry.directory}/${entry.filename}`;
  if (seenManifestFiles.has(fileKey)) {
    duplicateFiles.push(fileKey);
  }
  seenManifestFiles.add(fileKey);
  const instructionMdPath = path.join(INSTRUCTIONS_MD_DIR, `${entry.group}.md`);
  if (!fs.existsSync(instructionMdPath)) {
    missingInstructionMarkdown.push(`${fileKey} (${entry.group}.md)`);
  }
  if (entry.directory === 'test-advanced') {
    const hasOnlyCodemode =
      entry.tools.length === 1 && entry.tools[0] === 'mysql_execute_code';
    if (!hasOnlyCodemode || !entry.contentPartial) {
      invalidAdvancedEntries.push(fileKey);
    }
  }
  if (entry.tools.length === 0) {
    invalidGroupTools.push(`${fileKey}:${entry.group}:<empty-tools>`);
  }
  if (entry.directory === 'test-tool-groups') {
    const expectedPartial = ECOSYSTEM_GROUPS.has(entry.group)
      ? 'test-tool-groups-ecosystem.content.md'
      : 'test-tool-groups.content.md';
    if (entry.contentPartial !== expectedPartial) {
      invalidEcosystemPartials.push(`${fileKey} (${entry.contentPartial ?? 'none'})`);
    }
  }
  if (!testFileMapping[entry.directory]) {
    testFileMapping[entry.directory] = [];
  }
  testFileMapping[entry.directory].push(entry.filename);
  const dirSet = (toolsByDir[entry.directory] ??= new Set<string>());
  const groupSet = groupToolSets.get(entry.group);

  for (const tool of entry.tools) {
    toolsInManifest.add(tool);
    if (!groupSet || !groupSet.has(tool)) {
      invalidGroupTools.push(`${entry.directory}/${entry.filename}:${entry.group}:${tool}`);
    }
    if (entry.directory !== 'test-advanced' && dirSet.has(tool)) {
      const dups = (duplicateToolsByDir[entry.directory] ??= []);
      dups.push(`${tool} (${entry.filename})`);
    }
    dirSet.add(tool);
  }
}

const missingTools = [...allToolsInGroups].filter(t => !toolsInManifest.has(t));
const extraTools = [...toolsInManifest].filter(t => !allToolsInGroups.has(t));
const nonCodemodeTools = [...allToolsInGroups].filter(t => t !== 'mysql_execute_code');

const perDirMissing: Record<string, string[]> = {};
for (const dir of ['test-tool-groups', 'test-usability', 'test-usability-direct']) {
  const dirSet = toolsByDir[dir] ?? new Set<string>();
  const missing = nonCodemodeTools.filter(t => !dirSet.has(t));
  if (missing.length > 0) {
    perDirMissing[dir] = missing;
  }
}
const advancedSet = toolsByDir['test-advanced'] ?? new Set<string>();
if (!advancedSet.has('mysql_execute_code')) {
  perDirMissing['test-advanced'] = ['mysql_execute_code'];
}

const orphanFiles: string[] = [];
const orphanContentPartials: string[] = [];
const missingFilesOnDisk: string[] = [];
const missingContentPartials: string[] = [];
const referencedContentPartials = new Set<string>();
for (const entry of TEST_FILES) {
  if (entry.contentPartial) {
    referencedContentPartials.add(entry.contentPartial);
    const partialPath = path.join(TEST_DIR, 'scripts', 'content', entry.contentPartial);
    if (!fs.existsSync(partialPath)) {
      missingContentPartials.push(`${entry.directory}/${entry.filename}:${entry.contentPartial}`);
    }
  }
}
const contentDir = path.join(TEST_DIR, 'scripts', 'content');
if (fs.existsSync(contentDir)) {
  for (const file of fs.readdirSync(contentDir)) {
    if (file.endsWith('.content.md') && !referencedContentPartials.has(file)) {
      orphanContentPartials.push(file);
    }
  }
}
for (const [dir, expectedFiles] of Object.entries(testFileMapping)) {
  const expectedSet = new Set(expectedFiles);
  const fullDir = path.join(TEST_DIR, dir);
  for (const file of expectedFiles) {
    if (!fs.existsSync(path.join(fullDir, file))) {
      missingFilesOnDisk.push(`${dir}/${file}`);
    }
  }
  if (fs.existsSync(fullDir)) {
    for (const file of fs.readdirSync(fullDir)) {
      if (file.startsWith('test-') && file.endsWith('.md') && !expectedSet.has(file)) {
        orphanFiles.push(`${dir}/${file}`);
      }
    }
  }
}
for (const entry of TEST_FILES) {
  const fullPath = path.join(TEST_DIR, entry.directory, entry.filename);
  if (fs.existsSync(fullPath)) {
    const onDisk = fs.readFileSync(fullPath, 'utf8').replace(/\r\n/g, '\n');
    const expected = renderManifestEntry(entry).replace(/\r\n/g, '\n');
    if (onDisk !== expected) {
      driftedGeneratedFiles.push(`${entry.directory}/${entry.filename}`);
    }
  }
}

console.log("--- PARITY CHECK ---");
console.log(`Tools in TOOL_GROUPS: ${allToolsInGroups.size}`);
console.log(`Tools tested in TEST_FILES: ${toolsInManifest.size}`);
console.log(`Missing Tools (in constants, not in manifest):`, missingTools);
console.log(`Extra Tools (in manifest, not in constants):`, extraTools);
console.log(`Invalid Group Memberships:`, invalidGroupTools);
console.log(`Duplicate Tools by Directory:`, duplicateToolsByDir);
console.log(`Per-Dir Missing Non-Codemode Tools:`, perDirMissing);
console.log(`Missing Manifest Files on Disk:`, missingFilesOnDisk);
console.log(`Missing Content Partials on Disk:`, missingContentPartials);
console.log(`Orphan Content Partials on Disk:`, orphanContentPartials);
console.log(`Orphan Test Files on Disk:`, orphanFiles);
console.log(`Duplicate Manifest Files:`, duplicateFiles);
console.log(`Invalid Ecosystem Partials:`, invalidEcosystemPartials);
console.log(`Missing Instruction Markdown:`, missingInstructionMarkdown);
console.log(`Invalid test-advanced Entries:`, invalidAdvancedEntries);
console.log(`Drifted Generated Files:`, driftedGeneratedFiles);

if (
  missingTools.length > 0 ||
  extraTools.length > 0 ||
  invalidGroupTools.length > 0 ||
  Object.keys(duplicateToolsByDir).length > 0 ||
  Object.keys(perDirMissing).length > 0 ||
  missingFilesOnDisk.length > 0 ||
  missingContentPartials.length > 0 ||
  orphanContentPartials.length > 0 ||
  orphanFiles.length > 0 ||
  duplicateFiles.length > 0 ||
  invalidEcosystemPartials.length > 0 ||
  missingInstructionMarkdown.length > 0 ||
  invalidAdvancedEntries.length > 0 ||
  driftedGeneratedFiles.length > 0
) {
  process.exitCode = 1;
}

let ssotContent = `# SSoT Master Mapping\n\n`;
ssotContent += `## TOOL_GROUPS (from src/filtering/tool-constants.ts)\n\n`;
for (const [group, tools] of Object.entries(TOOL_GROUPS)) {
  ssotContent += `### ${group}\n`;
  for (const tool of tools) {
    ssotContent += `- \`${tool}\`\n`;
  }
  ssotContent += `\n`;
}

ssotContent += `## TEST_FILES Manifest Alignment\n\n`;
for (const [directory, files] of Object.entries(testFileMapping)) {
  ssotContent += `### ${directory}\n`;
  for (const file of files) {
    ssotContent += `- \`${file}\`\n`;
  }
  ssotContent += `\n`;
}

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, ssotContent, 'utf8');

console.log(`\nSSoT mapping written to ${outPath}`);
