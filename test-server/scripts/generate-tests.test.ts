import { test, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { TEST_FILES } from './test-manifest.js';
import { renderManifestEntry } from './generate-tests.js';
import { META_GROUPS, TOOL_GROUPS } from '../../src/filtering/tool-constants.js';
import {
  ProxySQLLimitInputSchema,
  ProxySQLVariableFilterSchema,
} from '../../src/adapters/mysql/schemas/proxysql/queries-stats.js';
import { LimitSchema as ClusterLimitSchema } from '../../src/adapters/mysql/tools/cluster/innodb-cluster/schemas.js';
import { MySQLAdapter } from '../../src/adapters/mysql/index.js';

const TEST_DIR = path.resolve('./test-server');
const QUEUE_LINE_RE = /^\s*(?:-|\d+\.)\s+(?:\[)?`?(test-[a-z0-9-]+\.md)\b/;

function extractQueuedFiles(dir: string): string[] {
  const fullDir = path.join(TEST_DIR, dir);
  const workflowFiles = fs
    .readdirSync(fullDir)
    .filter((f) => f.startsWith('coordinator-workflow') && f.endsWith('.md'));

  const queued: string[] = [];
  const phaseFiles = workflowFiles.filter((f) => f.includes('-phase'));
  const targetFiles = phaseFiles.length > 0 ? phaseFiles : workflowFiles;

  for (const wf of targetFiles) {
    const content = fs.readFileSync(path.join(fullDir, wf), 'utf8');
    const queueSection =
      content.split(/^## Test Sequence Queue.*$/m)[1] ?? content;
    for (const line of queueSection.split(/\r?\n/)) {
      const match = QUEUE_LINE_RE.exec(line);
      if (match?.[1]) {
        queued.push(match[1]);
      }
    }
  }
  return queued;
}

test('test-manifest is fully synchronized with TOOL_GROUPS SSoT per directory', () => {
  const allValidTools = new Set(Object.values(TOOL_GROUPS).flat());
  const groupToolSets = new Map<string, ReadonlySet<string>>(
    Object.entries(TOOL_GROUPS).map(([g, list]) => [g, new Set(list)]),
  );
  const nonCodemodeTools = [...allValidTools].filter(
    (t) => t !== 'mysql_execute_code',
  );
  const toolsByDir = new Map<string, Set<string>>();
  const ecosystemGroups = new Set(['cluster', 'proxysql', 'router', 'shell']);

  for (const entry of TEST_FILES) {
    expect(
      entry.tools.length,
      `Manifest entry '${entry.directory}/${entry.filename}' has no tools`,
    ).toBeGreaterThan(0);

    if (entry.directory === 'test-advanced') {
      expect(
        entry.tools,
        `test-advanced entry '${entry.filename}' must contain only ['mysql_execute_code']`,
      ).toEqual(['mysql_execute_code']);
      expect(
        entry.contentPartial,
        `test-advanced entry '${entry.filename}' must declare a contentPartial`,
      ).toBeTruthy();
    }

    if (entry.directory === 'test-tool-groups') {
      const expectedPartial = ecosystemGroups.has(entry.group)
        ? 'test-tool-groups-ecosystem.content.md'
        : 'test-tool-groups.content.md';
      expect(
        entry.contentPartial,
        `test-tool-groups entry '${entry.filename}' (${entry.group}) must use '${expectedPartial}'`,
      ).toBe(expectedPartial);
    }

    const mdPath = path.resolve(
      'src/constants/instructions/markdown',
      `${entry.group}.md`,
    );
    expect(
      fs.existsSync(mdPath),
      `Missing instruction markdown for group '${entry.group}' (${entry.filename})`,
    ).toBe(true);
    const groupSet = groupToolSets.get(entry.group);
    expect(
      groupSet,
      `Unknown group '${entry.group}' in '${entry.filename}'`,
    ).toBeDefined();

    let dirSet = toolsByDir.get(entry.directory);
    if (!dirSet) {
      dirSet = new Set<string>();
      toolsByDir.set(entry.directory, dirSet);
    }
    for (const tool of entry.tools) {
      expect(
        allValidTools.has(tool),
        `Tool '${tool}' in '${entry.filename}' does not exist in TOOL_GROUPS`,
      ).toBe(true);
      expect(
        groupSet?.has(tool),
        `Tool '${tool}' in '${entry.filename}' does not belong to TOOL_GROUPS['${entry.group}']`,
      ).toBe(true);
      if (entry.directory !== 'test-advanced') {
        expect(
          dirSet.has(tool),
          `Duplicate tool '${tool}' in '${entry.directory}' (${entry.filename})`,
        ).toBe(false);
      }
      dirSet.add(tool);
    }
  }

  for (const dir of [
    'test-tool-groups',
    'test-usability',
    'test-usability-direct',
  ]) {
    const dirSet = toolsByDir.get(dir) ?? new Set<string>();
    const missing = nonCodemodeTools.filter((t) => !dirSet.has(t));
    expect(missing, `${dir} is missing tools from TOOL_GROUPS`).toEqual([]);
  }

  const advSet = toolsByDir.get('test-advanced') ?? new Set<string>();
  expect(advSet.has('mysql_execute_code')).toBe(true);
});

test('test-manifest files exist on disk with zero orphans and 1:1 coordinator queue parity', () => {
  const manifestByDir = new Map<string, string[]>();

  for (const entry of TEST_FILES) {
    const fullPath = path.join(TEST_DIR, entry.directory, entry.filename);
    expect(
      fs.existsSync(fullPath),
      `File '${entry.filename}' does not exist at ${fullPath}`,
    ).toBe(true);
    const list = manifestByDir.get(entry.directory) ?? [];
    list.push(entry.filename);
    manifestByDir.set(entry.directory, list);
  }

  for (const [dir, expected] of manifestByDir.entries()) {
    const onDisk = fs
      .readdirSync(path.join(TEST_DIR, dir))
      .filter((f) => f.startsWith('test-') && f.endsWith('.md'))
      .sort();
    expect(onDisk, `Orphan/missing files in ${dir}`).toEqual(
      [...expected].sort(),
    );

    const queued = extractQueuedFiles(dir);
    expect(queued.length, `Duplicate or missing queued files in ${dir}`).toBe(
      expected.length,
    );
    expect([...queued].sort(), `Queue drift in ${dir}`).toEqual(
      [...expected].sort(),
    );
  }
});

test('deterministic coordinators and READMEs do not contain usability-fuzzing or legacy contamination', () => {
  const forbiddenPatterns = [
    /usability test:/i,
    /resolve a hallucination/i,
    /fuzzed payloads/i,
    /bun run (?:lint|typecheck|build)/i,
    /graceful fails/i,
  ];

  for (const dir of ['test-advanced', 'test-tool-groups']) {
    const fullDir = path.join(TEST_DIR, dir);
    const docs = fs
      .readdirSync(fullDir)
      .filter(
        (f) =>
          (f.startsWith('coordinator-workflow') && f.endsWith('.md')) ||
          f === 'README.md',
      );
    for (const doc of docs) {
      const content = fs.readFileSync(path.join(fullDir, doc), 'utf8');
      for (const re of forbiddenPatterns) {
        expect(
          re.test(content),
          `${dir}/${doc} contains forbidden usability/legacy/wrong-runner pattern: ${re.source}`,
        ).toBe(false);
      }
    }
  }
});

test('ecosystem stress prompt negative boundary literals fail their target Zod schemas', () => {
  const ecoPath = path.join(
    TEST_DIR,
    'scripts',
    'content',
    'test-codemode-advanced-ecosystem.content.md',
  );
  const content = fs.readFileSync(ecoPath, 'utf8');

  expect(content).toContain('limit: -1');
  expect(content).not.toMatch(/ProxySQL[^\n]*limit:\s*0\b/);

  expect(ProxySQLLimitInputSchema.safeParse({ limit: -1 }).success).toBe(false);
  expect(ProxySQLVariableFilterSchema.safeParse({ limit: -1 }).success).toBe(
    false,
  );
  expect(ClusterLimitSchema.safeParse({ limit: 0 }).success).toBe(false);
  expect(ClusterLimitSchema.safeParse({ limit: -1 }).success).toBe(false);
});

test('generated test files match renderManifestEntry byte-for-byte with zero drift', () => {
  const drifted: string[] = [];
  for (const entry of TEST_FILES) {
    const fullPath = path.join(TEST_DIR, entry.directory, entry.filename);
    const onDisk = fs.readFileSync(fullPath, 'utf8').replace(/\r\n/g, '\n');
    const expected = renderManifestEntry(entry).replace(/\r\n/g, '\n');
    if (onDisk !== expected) {
      drifted.push(`${entry.directory}/${entry.filename}`);
    }
  }
  expect(
    drifted,
    `Stale generated test files (run pnpm run generate:tests): ${drifted.join(', ')}`,
  ).toEqual([]);
});

test('test-tool-groups phase shortcuts cover 100% of queued tools and match claimed counts', () => {
  const toolGroupsMap = new Map<string, readonly string[]>(
    Object.entries(TOOL_GROUPS),
  );
  const metaGroupsMap = new Map<string, readonly string[]>(
    Object.entries(META_GROUPS),
  );
  const manifestToolsByFile = new Map<string, readonly string[]>(
    TEST_FILES.filter((e) => e.directory === 'test-tool-groups').map((e) => [
      e.filename,
      e.tools,
    ]),
  );
  const fullDir = path.join(TEST_DIR, 'test-tool-groups');
  const phaseFiles = fs
    .readdirSync(fullDir)
    .filter((f) => /^coordinator-workflow-phase\d+-.+\.md$/.test(f));

  expect(phaseFiles.length).toBeGreaterThan(0);

  for (const wf of phaseFiles) {
    const match = /^coordinator-workflow-phase\d+-([a-z0-9-]+)\.md$/.exec(wf);
    const shortcut = match?.[1] ?? '';
    const groups = metaGroupsMap.get(shortcut);
    expect(
      groups,
      `Phase file ${wf} references unknown META_GROUPS shortcut '${shortcut}'`,
    ).toBeDefined();

    const allowedTools = new Set<string>();
    for (const g of groups ?? []) {
      for (const t of toolGroupsMap.get(g) ?? []) {
        allowedTools.add(t);
      }
    }

    const content = fs.readFileSync(path.join(fullDir, wf), 'utf8');
    const queueSection =
      content.split(/^## Test Sequence Queue.*$/m)[1] ?? content;
    const queued: string[] = [];
    for (const line of queueSection.split(/\r?\n/)) {
      const m = QUEUE_LINE_RE.exec(line);
      if (m?.[1]) queued.push(m[1]);
    }

    const countMatches = [...content.matchAll(/\b(?:with the|out of)\s+(\d+)\b/gi)];
    for (const countMatch of countMatches) {
      if (countMatch[1]) {
        expect(
          Number(countMatch[1]),
          `Claimed test count in ${wf} does not match queue length`,
        ).toBe(queued.length);
      }
    }

    for (const file of queued) {
      const tools = manifestToolsByFile.get(file) ?? [];
      for (const t of tools) {
        expect(
          allowedTools.has(t),
          `Queued file ${file} in ${wf} tests '${t}', which is not in META_GROUPS['${shortcut}']`,
        ).toBe(true);
      }
    }
  }

  const masterContent = fs.readFileSync(
    path.join(fullDir, 'coordinator-workflow.md'),
    'utf8',
  );
  for (const wf of phaseFiles) {
    expect(
      masterContent.includes(wf),
      `test-tool-groups/coordinator-workflow.md must index phase file ${wf}`,
    ).toBe(true);
  }
});

test('all content partials in test-server/scripts/content are referenced by TEST_FILES', () => {
  const contentDir = path.join(TEST_DIR, 'scripts', 'content');
  const referenced = new Set(
    TEST_FILES.map((e) => e.contentPartial).filter(
      (p): p is string => typeof p === 'string' && p.length > 0,
    ),
  );
  const onDisk = fs
    .readdirSync(contentDir)
    .filter((f) => f.endsWith('.content.md'));
  const orphans = onDisk.filter((f) => !referenced.has(f));
  expect(
    orphans,
    `Orphan content partials in test-server/scripts/content/: ${orphans.join(', ')}`,
  ).toEqual([]);
});

test('all suite coordinators and READMEs leave super_read_only OFF after DDL tests', () => {
  const forbiddenReLock =
    /(?:toggle-super-read\.mjs\s+OFF[^\n]*\band\s+`?ON`?\s+after|toggle-super-read\.mjs\s+ON)/i;
  for (const dir of [
    'test-advanced',
    'test-tool-groups',
    'test-usability',
    'test-usability-direct',
  ]) {
    const fullDir = path.join(TEST_DIR, dir);
    const docs = fs
      .readdirSync(fullDir)
      .filter(
        (f) =>
          (f.startsWith('coordinator-workflow') && f.endsWith('.md')) ||
          f === 'README.md',
      );
    for (const doc of docs) {
      const content = fs.readFileSync(path.join(fullDir, doc), 'utf8');
      expect(
        forbiddenReLock.test(content),
        `${dir}/${doc} must not instruct toggling super_read_only back ON`,
      ).toBe(false);
    }
  }
});

test('TOOL_GROUPS matches live MySQLAdapter.getToolDefinitions()', () => {
  const adapter = new MySQLAdapter();
  const adapterTools = adapter.getToolDefinitions().map((t) => t.name).sort();
  const ssotTools = Object.values(TOOL_GROUPS).flat().sort();
  expect(adapterTools).toEqual(ssotTools);
});
