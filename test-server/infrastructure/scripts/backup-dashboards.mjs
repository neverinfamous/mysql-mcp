import { exec, execFileSync } from 'child_process';
import { promisify } from 'util';
import { existsSync, readdirSync, writeFileSync, readFileSync } from 'fs';
import { dirname, join, relative } from 'path';
import { resolveScriptPaths } from './utils.mjs';

const execAsync = promisify(exec);

const { ecosystemRoot, repoRoot } = resolveScriptPaths(import.meta.url);
const standaloneRepoRoot = existsSync(join(repoRoot, 'examples', 'dashboards')) ? repoRoot : null;
const siblingMysqlMcpRoot = standaloneRepoRoot === null ? join(repoRoot, '..', 'mysql-mcp') : null;

const dashboards = [
    { id: "qwe-2un-us8", file: "datadog-tool-performance.json" },
    { id: "q48-mq9-3i7", file: "datadog-ai-efficiency.json" },
    { id: "hb6-7ex-vq7", file: "datadog-infrastructure.json" },
    { id: "h3a-dp2-4re", file: "datadog-logs.json" },
    { id: "4w2-tdx-wf7", file: "datadog-mysql.json" },
    { id: "khx-zry-d49", file: "datadog-redis.json" },
    { id: "zi7-trq-jia", file: "lib-agent-exec.json" },
    { id: "xij-4r3-br8", file: "datadog-dashboard.json" }
];

const targetDirs = standaloneRepoRoot !== null
    ? [
        join(ecosystemRoot, 'config'),
        join(standaloneRepoRoot, 'examples', 'dashboards'),
        join(standaloneRepoRoot, 'examples', 'full-observability-ecosystem', 'config')
    ]
    : [
        join(ecosystemRoot, 'config'),
        join(siblingMysqlMcpRoot, 'test-server', 'infrastructure', 'config'),
        join(siblingMysqlMcpRoot, 'examples', 'dashboards'),
        join(siblingMysqlMcpRoot, 'examples', 'full-observability-ecosystem', 'config')
    ];

const primaryRepoChanged = [];
const siblingMysqlChanged = [];

for (const dashboard of dashboards) {
    console.log(`Downloading dashboard ${dashboard.file} (${dashboard.id})...`);
    
    // Download and parse JSON using pup
    const pupCommand = `pup dashboards get ${dashboard.id} -o json --jq "{title, description, widgets, template_variables, layout_type, notify_list, pause_auto_refresh, reflow_type}"`;
    
    try {
        const { stdout: dashboardJson } = await execAsync(pupCommand, { encoding: 'utf-8' });
        
        for (const dir of targetDirs) {
            if (existsSync(dir)) {
                const dest = join(dir, dashboard.file);
                let changed = true;
                
                try {
                    const existing = readFileSync(dest, 'utf-8');
                    if (existing === dashboardJson) {
                        changed = false;
                    }
                } catch (e) {
                    if (e.code !== 'ENOENT') throw e;
                }
                
                if (changed) {
                    writeFileSync(dest, dashboardJson, 'utf-8');
                    console.log(`  -> Saved to ${dest}`);
                    
                    if (siblingMysqlMcpRoot !== null && dest.startsWith(siblingMysqlMcpRoot)) {
                        siblingMysqlChanged.push(relative(siblingMysqlMcpRoot, dest).replace(/\\/g, '/'));
                    } else {
                        primaryRepoChanged.push(relative(repoRoot, dest).replace(/\\/g, '/'));
                    }
                }
            }
        }
    } catch (error) {
        console.error(`Failed to download ${dashboard.id}:`, error.message);
        process.exit(1);
    }
}

/**
 * Resolve commit wrapper path-neutrally across local `scripts/commit.ts`,
 * local `.agents/scripts/commit.ts`, or sibling `.agents/scripts/commit.ts`.
 *
 * @param {string} repoRoot
 * @returns {{ kind: 'tsx', cli: string, script: string } | { kind: 'bun', script: string } | null}
 */
function resolveCommitRunner(repoRoot) {
    const localScriptsCommit = join(repoRoot, 'scripts', 'commit.ts');
    const tsxCli = join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    if (existsSync(localScriptsCommit) && existsSync(tsxCli)) {
        return { kind: 'tsx', cli: tsxCli, script: localScriptsCommit };
    }

    const localAgentsCommit = join(repoRoot, '.agents', 'scripts', 'commit.ts');
    if (existsSync(localAgentsCommit)) {
        return { kind: 'bun', script: localAgentsCommit };
    }

    const parentDir = dirname(repoRoot);
    try {
        const siblings = readdirSync(parentDir, { withFileTypes: true })
            .filter(entry => entry.isDirectory())
            .map(entry => entry.name)
            .sort();
        for (const sibling of siblings) {
            const candidate = join(parentDir, sibling, '.agents', 'scripts', 'commit.ts');
            if (existsSync(candidate)) {
                return { kind: 'bun', script: candidate };
            }
        }
    } catch {
        // Ignore unreadable parent directory and fall back to standard git commit
    }

    return null;
}

/**
 * Commit updated dashboard files using resolved commit wrapper or standard git commit.
 *
 * @param {string} repoRoot
 * @param {string} label
 * @param {string} msg
 * @param {string[]} changedFiles
 */
function commitRepoChanges(repoRoot, label, msg, changedFiles) {
    if (changedFiles.length === 0) return;

    console.log(`\nAuto-committing dashboard updates for ${label}: ${changedFiles.join(', ')}`);
    const runner = resolveCommitRunner(repoRoot);
    const sharedCommitArgs = [
        '--cwd',
        repoRoot,
        '--msg',
        msg,
        '--impact',
        '0.1',
        '--confidence',
        '1.0',
        '--validation',
        'passed',
        '--journal',
        ...changedFiles.flatMap(f => ['--add', f])
    ];

    try {
        if (runner?.kind === 'tsx') {
            execFileSync(
                process.execPath,
                [runner.cli, runner.script, ...sharedCommitArgs],
                { stdio: 'inherit', cwd: repoRoot }
            );
        } else if (runner?.kind === 'bun') {
            execFileSync('bun', [runner.script, ...sharedCommitArgs], {
                stdio: 'inherit',
                cwd: repoRoot
            });
        } else {
            execFileSync('git', ['commit', '-m', msg, '--', ...changedFiles], {
                stdio: 'inherit',
                cwd: repoRoot
            });
        }
    } catch (err) {
        console.error(`Failed to auto-commit in ${label}:`, err instanceof Error ? err.message : String(err));
        process.exit(1);
    }
}

commitRepoChanges(
    repoRoot,
    standaloneRepoRoot !== null ? 'mysql-mcp' : 'primary',
    'chore(observability): backup datadog dashboards',
    primaryRepoChanged
);
if (siblingMysqlMcpRoot !== null) {
    commitRepoChanges(
        siblingMysqlMcpRoot,
        'mysql-mcp',
        'chore(observability): sync datadog dashboards',
        siblingMysqlChanged
    );
}

console.log("\nDashboards backup complete.");
