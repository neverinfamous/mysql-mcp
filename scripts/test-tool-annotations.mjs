/**
 * Integration Test: Tool Annotations
 *
 * Comprehensive validation of MCP tool annotations across all db-mcp tools.
 * Validates annotation presence, field coverage, logical consistency,
 * and correctness of behavioral hints.
 *
 * Checks:
 *   1. Tool count matches expected total
 *   2. All tools have an annotations object
 *   3. All tools have explicit openWorldHint
 *   4. openWorldHint=true matches an exact allowlist (FS/code tools only)
 *   5. All tools have explicit readOnlyHint
 *   6. All tools have explicit destructiveHint
 *   7. No tools have readOnlyHint=true AND destructiveHint=true (contradiction)
 *   8. All tools have explicit sensitiveHint or are audit/built-in
 *   9. All tools have a title string
 *  10. Read-only tools ideally have idempotentHint=true (advisory)
 *
 * Usage:
 *   npm run build
 *   node test-server/scripts/test-tool-annotations.mjs
 */

import { spawn } from "child_process";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";
import {
  EXPECTED_TOOL_COUNT,
  SDK_REGISTERED_TOOLS,
  OPEN_WORLD_ALLOWLIST,
  createAnnotationStats,
  collectToolAnnotationStat,
  pct,
} from "./lib/annotation-rules.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectDir = resolve(__dirname, "..");

const results = [];
const warnings = [];

function pass(label, detail) {
  results.push({ status: "pass", label, detail });
}

function fail(label, detail) {
  results.push({ status: "fail", label, detail });
}

function warn(label, detail) {
  warnings.push({ label, detail });
}

function recordAnnotationChecks(tools, stats) {
  if (tools.length === EXPECTED_TOOL_COUNT) {
    pass("Tool count", `${tools.length} (expected ${EXPECTED_TOOL_COUNT})`);
  } else {
    fail("Tool count", `${tools.length} (expected ${EXPECTED_TOOL_COUNT})`);
  }

  if (stats.hasAnnotations === tools.length) {
    pass("All tools have annotations", `${stats.hasAnnotations}/${tools.length}`);
  } else {
    fail("All tools have annotations", `${stats.hasAnnotations}/${tools.length} — missing: ${stats.missingAnnotations.join(", ")}`);
  }

  if (stats.missingOpenWorld.length === 0) {
    pass("openWorldHint coverage", `${stats.hasOpenWorldHint}/${tools.length}`);
  } else {
    fail("openWorldHint coverage", `missing on: ${stats.missingOpenWorld.join(", ")}`);
  }

  const actualSet = new Set(stats.openWorldTrue);
  const unexpected = stats.openWorldTrue.filter((n) => !OPEN_WORLD_ALLOWLIST.has(n));
  const missing = [...OPEN_WORLD_ALLOWLIST].filter((n) => !actualSet.has(n));
  if (unexpected.length === 0 && missing.length === 0) {
    pass("openWorldHint allowlist", `${stats.openWorldTrue.length} tools match (${stats.openWorldFalse} local)`);
  } else {
    const parts = [];
    if (unexpected.length > 0) parts.push(`unexpected true: ${unexpected.join(", ")}`);
    if (missing.length > 0) parts.push(`expected true but false/missing: ${missing.join(", ")}`);
    fail("openWorldHint allowlist", parts.join(" | "));
  }

  if (stats.missingReadOnly.length === 0) pass("readOnlyHint coverage", `${stats.hasReadOnlyHint}/${tools.length}`);
  else fail("readOnlyHint coverage", `missing on: ${stats.missingReadOnly.join(", ")}`);

  if (stats.missingDestructive.length === 0) pass("destructiveHint coverage", `${stats.hasDestructiveHint}/${tools.length}`);
  else fail("destructiveHint coverage", `missing on: ${stats.missingDestructive.join(", ")}`);

  if (stats.contradictions.length === 0) pass("No readOnly+destructive contradictions", "0 violations");
  else fail("No readOnly+destructive contradictions", `contradictions: ${stats.contradictions.join(", ")}`);

  const sensitiveMissingNonSdk = stats.missingSensitive.filter((n) => !SDK_REGISTERED_TOOLS.has(n));
  if (sensitiveMissingNonSdk.length === 0) {
    pass("sensitiveHint coverage", `${stats.hasSensitiveHint}/${tools.length} (${stats.missingSensitive.length} SDK-registered excluded)`);
  } else {
    fail("sensitiveHint coverage", `missing on non-SDK tools: ${sensitiveMissingNonSdk.join(", ")}`);
  }
  if (stats.missingSensitive.length > 0) {
    warn("sensitiveHint missing on SDK-registered tools", `${stats.missingSensitive.join(", ")} (SDK ToolAnnotations type lacks sensitiveHint)`);
  }

  if (stats.missingTitle.length === 0) pass("title coverage", `${stats.hasTitle}/${tools.length}`);
  else fail("title coverage", `missing on: ${stats.missingTitle.join(", ")}`);

  if (stats.readOnlyMissingIdempotent.length > 0) {
    warn("Read-only tools missing idempotentHint=true", stats.readOnlyMissingIdempotent.join(", "));
  }
}

function printAnnotationReport(tools, stats) {
  console.log("+----------------------------------------------------------+");
  console.log("|                  ANNOTATION AUDIT RESULTS               |");
  console.log("+----------------------------------------------------------+");

  const hasFailure = results.some((r) => r.status === "fail");
  for (const r of results) {
    const icon = r.status === "pass" ? "[PASS]" : "[FAIL]";
    console.log(`| ${icon} ${r.label}`);
    console.log(`|    ${r.detail}`);
  }
  if (warnings.length > 0) {
    console.log("+----------------------------------------------------------+");
    console.log("| [WARN]   ADVISORY WARNINGS (non-blocking)                    |");
    for (const w of warnings) {
      console.log(`| [WARN]   ${w.label}`);
      console.log(`|    ${w.detail}`);
    }
  }
  console.log("+----------------------------------------------------------+");
  console.log("| FIELD COVERAGE SUMMARY                                  |");
  console.log(`|   openWorldHint:   ${pct(stats.hasOpenWorldHint, tools.length)}`);
  console.log(`|   readOnlyHint:    ${pct(stats.hasReadOnlyHint, tools.length)}`);
  console.log(`|   destructiveHint: ${pct(stats.hasDestructiveHint, tools.length)}`);
  console.log(`|   sensitiveHint:   ${pct(stats.hasSensitiveHint, tools.length)}`);
  console.log(`|   idempotentHint:  ${pct(stats.hasIdempotentHint, tools.length)} (optional)`);
  console.log(`|   title:           ${pct(stats.hasTitle, tools.length)}`);
  console.log("+----------------------------------------------------------+");
  console.log(`| BREAKDOWN: readOnlyHint=true: ${stats.readOnlyTrue.length} | destructiveHint=true: ${stats.destructiveTrue.length} | sensitiveHint=true: ${stats.sensitiveTrue.length}`);
  console.log(`| BREAKDOWN: openWorldHint=true: ${stats.openWorldTrue.length} (${stats.openWorldTrue.join(", ")})`);
  console.log("+----------------------------------------------------------+");
  console.log(`| VERDICT: ${hasFailure ? "[FAIL] FAIL" : "[PASS] PASS"}`);
  console.log("+----------------------------------------------------------+");
  return hasFailure ? 1 : 0;
}

function validateAnnotations(tools) {
  console.log(`Total tools: ${tools.length}\n`);
  const stats = createAnnotationStats();
  for (const tool of tools) {
    collectToolAnnotationStat(stats, tool);
  }
  recordAnnotationChecks(tools, stats);
  return printAnnotationReport(tools, stats);
}

// =============================================================================
// Server Communication (JSON-RPC over stdio)
// =============================================================================

const cleanEnv = { ...process.env };
if (!cleanEnv.MYSQL_HOST) cleanEnv.MYSQL_HOST = "127.0.0.1";
if (!cleanEnv.MYSQL_USER) cleanEnv.MYSQL_USER = "root";
if (!cleanEnv.MYSQL_PASSWORD) cleanEnv.MYSQL_PASSWORD = "root";
if (!cleanEnv.MYSQL_DATABASE) cleanEnv.MYSQL_DATABASE = "testdb";
cleanEnv.AGENT_BYPASS = "1";

const proc = spawn(
  process.execPath,
  [
    "dist/cli.js",
    "--log-level",
    "error",
    "--tool-filter=-nonexistent",
  ],
  {
    cwd: projectDir,
    stdio: ["pipe", "pipe", "pipe"],
    env: cleanEnv,
  },
);

let buffer = "";
let finished = false;

proc.stdout.on("data", (chunk) => {
  // console.log("STDOUT:", chunk.toString()); // Uncomment to debug raw stdout
  buffer += chunk.toString();

  const lines = buffer.split("\n");
  buffer = lines.pop(); // Keep the incomplete last line in the buffer!
  
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const msg = JSON.parse(trimmed);
      if (msg.id === 1) {
        // Initialize response — skip
      } else if (msg.id === 2) {
        // tools/list response
        const tools = msg.result?.tools || [];
        const exitCode = validateAnnotations(tools);

        finished = true;
        proc.kill();
        setTimeout(() => process.exit(exitCode), 100);
      }
    } catch {
      // Not complete JSON yet
    }
  }
});

proc.stderr.on("data", (chunk) => {
  console.error("STDERR:", chunk.toString());
});

// Send initialize
proc.stdin.write(
  JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0" },
    },
  }) + "\n",
);

// Wait, then send initialized + tools/list
setTimeout(() => {
  proc.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    }) + "\n",
  );

  setTimeout(() => {
    proc.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      }) + "\n",
    );
  }, 500);
}, 1500);

setTimeout(() => {
  if (!finished) {
    console.log("Timeout â€” killing process");
    proc.kill();
    process.exit(1);
  }
}, 15000);
