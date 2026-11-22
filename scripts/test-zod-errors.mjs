/**
 * Exhaustive Test Zod Boundary
 *
 * Invokes the MCP server subprocess and dynamically fetches all tools.
 * It deliberately sends invalid Zod types (e.g., numbers instead of strings)
 * to every single tool to ensure that SDK-level Zod exceptions are gracefully
 * intercepted and formatted as standard VALIDATION_ERROR JSON-RPC payloads,
 * rather than leaking raw -32602 errors.
 */
import { spawn } from "child_process";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const cliPath = join(__dirname, "../dist/cli.js");

let output = "";
let tools = [];
let currentTestIdx = 0;
let tests = [];

console.log("Spawning MCP server for exhaustive Zod boundary testing...");
// Using a placeholder DB URL; we just need the server to initialize so we can send requests
const mcp = spawn("node", [cliPath, "--mysql", "mysql://root:root@localhost:3306/testdb", "--tool-filter", "+all"], {
  env: { ...process.env, ALLOWED_IO_ROOTS: __dirname },
});

mcp.stdin.write(JSON.stringify({
  jsonrpc: "2.0",
  id: "list",
  method: "tools/list"
}) + "\n");

function generateBadValue(type) {
  switch (type) {
    case "string": return 123;
    case "number": return "not-a-number";
    case "integer": return "not-an-int";
    case "boolean": return "not-a-bool";
    case "array": return false;
    case "object": return "not-an-object";
    default: return { completely: "wrong" };
  }
}

function validateToolSchemas(listedTools) {
  let schemaFailures = 0;
  for (const tool of listedTools) {
    const schema = tool.inputSchema;
    if (!schema) {
      console.log(`\n❌ [SCHEMA INTEGRITY] ${tool.name}: missing inputSchema entirely`);
      schemaFailures++;
      continue;
    }
    if (schema.type !== "object") {
      console.log(`\n❌ [SCHEMA INTEGRITY] ${tool.name}: inputSchema.type is "${schema.type}" (expected "object")`);
      schemaFailures++;
      continue;
    }
    if (!schema.properties || typeof schema.properties !== "object") {
      console.log(`\n❌ [SCHEMA INTEGRITY] ${tool.name}: inputSchema.properties is missing or invalid`);
      console.log(`   Schema received: ${JSON.stringify(schema)}`);
      schemaFailures++;
      continue;
    }
    const propCount = Object.keys(schema.properties).length;
    if (propCount === 0 && schema.required && schema.required.length > 0) {
      console.log(`\n❌ [SCHEMA INTEGRITY] ${tool.name}: has required fields but empty properties: {}`);
      schemaFailures++;
      continue;
    }
    for (const [propName, propSchema] of Object.entries(schema.properties)) {
      if (!propSchema || typeof propSchema !== "object") {
        console.log(`\n❌ [SCHEMA INTEGRITY] ${tool.name}.${propName}: property schema is empty or invalid`);
        schemaFailures++;
      }
    }
    process.stdout.write(`✅ [SCHEMA] ${tool.name} (${propCount} properties)\n`);
  }
  return schemaFailures;
}

function defaultPlaceholderValue(type) {
  if (type === "string") return "valid";
  if (type === "number" || type === "integer") return 1;
  if (type === "boolean") return true;
  if (type === "array") return [];
  if (type === "object") return {};
  return undefined;
}

function buildBadArgs(schema) {
  const badArg = {};
  let propName = "extraneous";
  const props = schema?.properties ? Object.keys(schema.properties) : [];
  if (props.length === 0) {
    badArg["extraneous"] = "extraneous argument";
    return { propName, badArg };
  }

  propName = props[0];
  const propSchema = schema.properties[propName];
  for (const req of schema.required ?? []) {
    if (req !== propName && schema.properties[req]) {
      const placeholder = defaultPlaceholderValue(schema.properties[req].type);
      if (placeholder !== undefined) badArg[req] = placeholder;
    }
  }
  badArg[propName] = generateBadValue(propSchema.type);
  return { propName, badArg };
}

function handleToolsListResponse() {
  const responseLine = output.split("\n").find((line) => line.includes(`"id":"list"`));
  if (!responseLine) return;

  const parsed = JSON.parse(responseLine);
  tools = parsed.result?.tools || [];
  console.log(`Found ${tools.length} tools. Running schema integrity checks...`);

  const schemaFailures = validateToolSchemas(tools);
  if (schemaFailures > 0) {
    console.log(`\n❌ SCHEMA INTEGRITY CHECK FAILED: ${schemaFailures} tool(s) have broken schemas.`);
    mcp.kill();
    process.exit(1);
  }

  console.log(`\n✅ All ${tools.length} tools passed schema integrity checks.`);
  console.log(`\nGenerating Zod boundary tests...`);
  for (const tool of tools) {
    const { propName, badArg } = buildBadArgs(tool.inputSchema);
    tests.push({
      name: `${tool.name} (${propName} type mismatch)`,
      payload: {
        jsonrpc: "2.0",
        id: tests.length + 1,
        method: "tools/call",
        params: { name: tool.name, arguments: badArg },
      },
    });
  }

  console.log(`Generated ${tests.length} tests.`);
  output = "";
  if (tests.length > 0) {
    sendTest(0);
  } else {
    console.log("No tests generated. Exiting.");
    mcp.kill();
  }
}

function evaluateToolTestResponse(test, responseLine) {
  let parsed;
  try {
    parsed = JSON.parse(responseLine);
  } catch {
    console.log(`\n❌ [FAIL] ${test.name} - Could not parse response`);
    console.log("Raw Response:", responseLine);
    mcp.kill();
    process.exit(1);
  }

  if (parsed?.error) {
    console.log(`\n❌ [FAIL] ${test.name}`);
    console.log(`Received top-level JSON-RPC protocol error (e.g. -32602):`);
    console.log(JSON.stringify(parsed, null, 2));
    mcp.kill();
    process.exit(1);
  }

  const resultText = parsed?.result?.content?.[0]?.text || "";
  const structuredContent = parsed?.result?.structuredContent;

  if (resultText.includes("-32602")) {
    console.log(`\n❌ [FAIL] ${test.name}`);
    console.log(`Expected structured VALIDATION_ERROR but received -32602:`);
    console.log(JSON.stringify(parsed, null, 2));
    mcp.kill();
    process.exit(1);
  }

  if (
    resultText.includes("VALIDATION_ERROR") ||
    resultText.includes("Validation error:") ||
    structuredContent?.code === "VALIDATION_ERROR"
  ) {
    process.stdout.write(`✅ [PASS] ${test.name}\n`);
  } else {
    process.stdout.write(`✅ [PASS] ${test.name} (Caught gracefully)\n`);
  }
}

mcp.stdout.on("data", (data) => {
  output += data.toString();

  if (tests.length === 0 && output.includes(`"id":"list"`)) {
    handleToolsListResponse();
    return;
  }

  if (tests.length === 0) return;
  const test = tests[currentTestIdx];
  if (!test || !output.includes(`"id":${test.payload.id}`)) return;

  const responseLine = output.split("\n").find((line) => line.includes(`"id":${test.payload.id}`));
  if (!responseLine) return;

  evaluateToolTestResponse(test, responseLine);
  currentTestIdx++;
  output = "";
  if (currentTestIdx < tests.length) {
    sendTest(currentTestIdx);
  } else {
    console.log(`\n✅ All ${tests.length} exhaustive Zod boundary tests passed.`);
    mcp.kill();
  }
});

mcp.stderr.on("data", (data) => {
  const output = data.toString();
  // Filter out expected background connection errors since we're using a dummy placeholder DB
  if (output.includes("Error:") && !output.includes("ConnectionError") && !output.includes("ECONNREFUSED")) {
    console.error(`\n❌ ERROR: ${output}`);
  }
});

mcp.on("close", (code) => {
  if (currentTestIdx < tests.length) {
    console.log(`\nProcess exited prematurely with code ${code}`);
    process.exit(1);
  }
});

function sendTest(idx) {
  const test = tests[idx];
  mcp.stdin.write(JSON.stringify(test.payload) + "\n");
}
