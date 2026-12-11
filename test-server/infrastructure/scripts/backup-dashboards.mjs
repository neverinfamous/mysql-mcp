import { execFile, execFileSync } from 'child_process';
import { promisify } from 'util';
import { existsSync, readdirSync, writeFileSync, readFileSync } from 'fs';
import { dirname, join, relative } from 'path';
import { resolveScriptPaths } from './utils.mjs';

const execFileAsync = promisify(execFile);

const { ecosystemRoot, repoRoot } = resolveScriptPaths(import.meta.url);
const standaloneRepoRoot = existsSync(join(repoRoot, 'examples', 'dashboards')) ? repoRoot : null;
const siblingMysqlMcpRoot = standaloneRepoRoot === null ? join(repoRoot, '..', 'mysql-mcp') : null;

const dashboards = [
    { id: process.env.DD_DASHBOARD_ID_TOOL_PERFORMANCE?.trim() ?? "", file: "datadog-tool-performance.json" },
    { id: process.env.DD_DASHBOARD_ID_AI_EFFICIENCY?.trim() ?? "", file: "datadog-ai-efficiency.json" },
    { id: process.env.DD_DASHBOARD_ID_INFRASTRUCTURE?.trim() ?? "", file: "datadog-infrastructure.json" },
    { id: process.env.DD_DASHBOARD_ID_LOGS?.trim() ?? "", file: "datadog-logs.json" },
    { id: process.env.DD_DASHBOARD_ID_MYSQL?.trim() ?? "", file: "datadog-mysql.json" },
    { id: process.env.DD_DASHBOARD_ID_REDIS?.trim() ?? "", file: "datadog-redis.json" },
    { id: process.env.DD_DASHBOARD_ID_AGENT_EXEC?.trim() ?? "", file: "lib-agent-exec.json" },
    { id: process.env.DD_DASHBOARD_ID_PROXYSQL?.trim() ?? "", file: "datadog-dashboard.json" }
];

const missingDashboards = dashboards.filter((d) => !d.id).map((d) => d.file);
if (missingDashboards.length > 0) {
    console.error(`Error: Set DD_DASHBOARD_ID_* environment variables for: ${missingDashboards.join(', ')}`);
    process.exit(1);
}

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
    const pupArgs = [
        'dashboards', 'get', dashboard.id, '-o', 'json',
        '--jq', '{title, description, widgets, template_variables, layout_type, notify_list, pause_auto_refresh, reflow_type}'
    ];
    
    try {
        const { stdout: dashboardJson } = await execFileAsync('pup', pupArgs, { encoding: 'utf-8' });
        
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
