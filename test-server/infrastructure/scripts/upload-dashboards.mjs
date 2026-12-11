import { execFileSync } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';
import { resolveScriptPaths } from './utils.mjs';

const { ecosystemRoot } = resolveScriptPaths(import.meta.url);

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

const configDir = join(ecosystemRoot, 'config');

for (const dashboard of dashboards) {
    console.log(`Uploading dashboard ${dashboard.file} (${dashboard.id})...`);
    const sourceFile = join(configDir, dashboard.file);

    if (existsSync(sourceFile)) {
        try {
            execFileSync('pup', ['dashboards', 'update', dashboard.id, '--file', sourceFile, '-y'], { stdio: 'inherit' });
            console.log(`  -> Successfully uploaded.`);
        } catch (error) {
            console.error(`  -> Error uploading ${dashboard.file}: ${error.message}`);
            process.exit(1);
        }
    } else {
        console.warn(`  -> Warning: File ${sourceFile} not found. Skipping.`);
    }
}

console.log("Dashboards upload complete.");
