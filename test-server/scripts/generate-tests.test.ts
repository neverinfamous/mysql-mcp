import { test, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { TEST_FILES } from './test-manifest.js';
import { TOOL_GROUPS } from '../../src/filtering/tool-constants.js';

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
  const nonCodemodeTools = [...allValidTools].filter(
    (t) => t !== 'mysql_execute_code',
  );
  const toolsByDir = new Map<string, Set<string>>();

  for (const entry of TEST_FILES) {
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

test('deterministic coordinators do not contain usability-fuzzing contamination', () => {
  const forbiddenPatterns = [
    /usability test:/i,
    /resolve a hallucination/i,
    /fuzzed payloads/i,
    /bun run (?:lint|typecheck|build)/i,
  ];

  for (const dir of ['test-advanced', 'test-tool-groups']) {
    const fullDir = path.join(TEST_DIR, dir);
    const workflows = fs
      .readdirSync(fullDir)
      .filter((f) => f.startsWith('coordinator-workflow') && f.endsWith('.md'));
    for (const wf of workflows) {
      const content = fs.readFileSync(path.join(fullDir, wf), 'utf8');
      for (const re of forbiddenPatterns) {
        expect(
          re.test(content),
          `${dir}/${wf} contains forbidden usability/wrong-runner pattern: ${re.source}`,
        ).toBe(false);
      }
    }
  }
});
