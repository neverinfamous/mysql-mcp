/**
 * mysql-mcp - Exhaustive Zod Boundary Contract Tests
 *
 * Migrated from scripts/test-zod-errors.mjs.
 * Validates inputSchema integrity and ensures sending invalid Zod types to
 * every registered tool returns a structured error rather than leaking a
 * raw JSON-RPC -32602 protocol error.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { createServer, type McpServer } from "../server/mcp-server/index.js";
import { MySQLAdapter } from "../adapters/mysql/mysql-adapter/index.js";
import { formatErrorToolResult } from "../adapters/database-adapter/tool-formatting.js";
import { RoleCreateSchema, RoleCreateSchemaBase } from "../adapters/mysql/tools/roles/create.js";
import { RoleDropSchema, RoleDropSchemaBase } from "../adapters/mysql/tools/roles/drop.js";

type ListedTool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];

interface JsonSchemaProp {
  type?: string;
}

function generateBadValue(type: string | undefined): unknown {
  switch (type) {
    case "string":
      return 123;
    case "number":
      return "not-a-number";
    case "integer":
      return "not-an-int";
    case "boolean":
      return "not-a-bool";
    case "array":
      return false;
    case "object":
      return "not-an-object";
    default:
      return { completely: "wrong" };
  }
}

function defaultPlaceholderValue(type: string | undefined): unknown {
  if (type === "string") return "valid";
  if (type === "number" || type === "integer") return 1;
  if (type === "boolean") return true;
  if (type === "array") return [];
  if (type === "object") return {};
  return undefined;
}

function buildBadArgs(
  schema: ListedTool["inputSchema"] | undefined,
): Record<string, unknown> {
  const badArg: Record<string, unknown> = {};
  const properties = schema?.properties as
    | Record<string, JsonSchemaProp>
    | undefined;
  const props = properties ? Object.keys(properties) : [];
  if (props.length === 0) {
    badArg["extraneous"] = "extraneous argument";
    return badArg;
  }

  const propName = props[0]!;
  const propSchema = properties![propName];
  for (const req of schema?.required ?? []) {
    if (req !== propName && properties?.[req]) {
      const placeholder = defaultPlaceholderValue(properties[req]?.type);
      if (placeholder !== undefined) {
        badArg[req] = placeholder;
      }
    }
  }
  badArg[propName] = generateBadValue(propSchema?.type);
  return badArg;
}

describe("Exhaustive Zod Boundary Contracts", () => {
  let mcpServer: McpServer;
  let client: Client;
  let tools: ListedTool[] = [];

  beforeAll(async () => {
    mcpServer = createServer({
      name: "mysql-mcp",
      version: "1.0.0",
      transport: "stdio",
      toolFilter: "+all",
      databases: [],
    });
    const adapter = new MySQLAdapter();
    mcpServer.registerAdapter(adapter, "mysql:default");

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    client = new Client(
      { name: "zod-boundary-test", version: "1.0.0" },
      { capabilities: {} },
    );

    await Promise.all([
      mcpServer.getSdkServer().connect(serverTransport),
      client.connect(clientTransport),
    ]);

    let cursor: string | undefined;
    do {
      const res = await client.listTools(cursor ? { cursor } : undefined);
      tools = tools.concat(res.tools);
      cursor = res.nextCursor;
    } while (cursor);
  });

  afterAll(async () => {
    await client.close();
    await mcpServer.getSdkServer().close();
    await mcpServer.stop();
  });

  it("ensures every tool has a valid object inputSchema and property definitions", () => {
    expect(tools.length).toBeGreaterThan(0);

    const schemaFailures: string[] = [];
    for (const tool of tools) {
      const schema = tool.inputSchema;
      if (!schema) {
        schemaFailures.push(`${tool.name}: missing inputSchema`);
        continue;
      }
      if (schema.type !== "object") {
        schemaFailures.push(
          `${tool.name}: inputSchema.type is "${String(schema.type)}"`,
        );
        continue;
      }
      if (!schema.properties || typeof schema.properties !== "object") {
        schemaFailures.push(
          `${tool.name}: inputSchema.properties is missing or invalid`,
        );
        continue;
      }
      const propCount = Object.keys(schema.properties).length;
      if (propCount === 0 && schema.required && schema.required.length > 0) {
        schemaFailures.push(
          `${tool.name}: has required fields with empty properties`,
        );
        continue;
      }
      for (const [propName, propSchema] of Object.entries(schema.properties)) {
        if (!propSchema || typeof propSchema !== "object") {
          schemaFailures.push(
            `${tool.name}.${propName}: property schema is empty or invalid`,
          );
        }
      }
    }

    expect(schemaFailures).toEqual([]);
  });

  it(
    "catches invalid Zod types gracefully without raw -32602 JSON-RPC errors across all tools",
    async () => {
      const failures: string[] = [];

      for (const tool of tools) {
        const badArg = buildBadArgs(tool.inputSchema);
        try {
          const result = await client.callTool({
            name: tool.name,
            arguments: badArg,
          });
          const firstContent = Array.isArray(result.content)
            ? result.content[0]
            : undefined;
          const resultText =
            firstContent &&
            typeof firstContent === "object" &&
            "text" in firstContent &&
            typeof firstContent.text === "string"
              ? firstContent.text
              : "";

          if (resultText.includes("-32602")) {
            failures.push(
              `${tool.name}: response text leaked -32602 (${resultText})`,
            );
          }
        } catch (err) {
          failures.push(
            `${tool.name}: threw JSON-RPC error (${err instanceof Error ? err.message : String(err)})`,
          );
        }
      }

      expect(failures).toEqual([]);
    },
    30_000,
  );

  it(
    "rejects hallucinated unknown keys structurally without raw -32602 leaks across all tools",
    async () => {
      const failures: string[] = [];

      for (const tool of tools) {
        const payload: Record<string, unknown> = {
          __hallucinated_unknown_key__: "unexpected",
        };
        const properties = tool.inputSchema?.properties as
          | Record<string, JsonSchemaProp>
          | undefined;
        for (const req of tool.inputSchema?.required ?? []) {
          const placeholder = defaultPlaceholderValue(properties?.[req]?.type);
          if (placeholder !== undefined) {
            payload[req] = placeholder;
          }
        }
        try {
          const result = await client.callTool({
            name: tool.name,
            arguments: payload,
          });
          const firstContent = Array.isArray(result.content)
            ? result.content[0]
            : undefined;
          const resultText =
            firstContent &&
            typeof firstContent === "object" &&
            "text" in firstContent &&
            typeof firstContent.text === "string"
              ? firstContent.text
              : "";

          if (resultText.includes("-32602")) {
            failures.push(
              `${tool.name}: unknown-key response leaked -32602 (${resultText})`,
            );
          }
          const parsed = resultText ? (JSON.parse(resultText) as Record<string, unknown>) : null;
          if (parsed?.["success"] === true) {
            failures.push(
              `${tool.name}: unexpectedly succeeded despite __hallucinated_unknown_key__`,
            );
          }
        } catch (err) {
          failures.push(
            `${tool.name}: threw JSON-RPC error on unknown key (${err instanceof Error ? err.message : String(err)})`,
          );
        }
      }

      expect(failures).toEqual([]);
    },
    30_000,
  );

  it("emits boolean JSON Schema for role flags and coerces string booleans in handler schemas", () => {
    const createTool = tools.find((t) => t.name === "mysql_role_create");
    const dropTool = tools.find((t) => t.name === "mysql_role_drop");
    const createProps = createTool?.inputSchema?.properties as
      | Record<string, JsonSchemaProp>
      | undefined;
    const dropProps = dropTool?.inputSchema?.properties as
      | Record<string, JsonSchemaProp>
      | undefined;
    expect(createProps?.["ifNotExists"]?.type).toBe("boolean");
    expect(dropProps?.["ifExists"]?.type).toBe("boolean");

    expect(RoleCreateSchemaBase.safeParse({ name: "r1", ifNotExists: true }).success).toBe(true);
    expect(RoleDropSchemaBase.safeParse({ name: "r1", ifExists: false }).success).toBe(true);
    expect(RoleCreateSchema.parse({ name: "r1", ifNotExists: "true" }).ifNotExists).toBe(true);
    expect(RoleDropSchema.parse({ name: "r1", ifExists: "false" }).ifExists).toBe(false);
  });

  it("accepts boolean and string-boolean includeOriginal on mysql_security_mask_data", async () => {
    const resTrue = await client.callTool({
      name: "mysql_security_mask_data",
      arguments: { value: "4111222233334444", type: "credit_card", includeOriginal: "true" },
    });
    const textTrue =
      Array.isArray(resTrue.content) &&
      resTrue.content[0] &&
      typeof resTrue.content[0] === "object" &&
      "text" in resTrue.content[0] &&
      typeof resTrue.content[0].text === "string"
        ? resTrue.content[0].text
        : "";
    expect(JSON.parse(textTrue)).toMatchObject({
      success: true,
      data: { original: "4111222233334444" },
    });

    const resInvalid = await client.callTool({
      name: "mysql_security_mask_data",
      arguments: { value: "4111222233334444", type: "credit_card", includeOriginal: "maybe" },
    });
    expect(resInvalid.isError).toBe(true);
  });

  it("returns structured JSON with optional suggestion from formatErrorToolResult even without outputSchema", () => {
    const res = formatErrorToolResult(
      "Insufficient scope",
      false,
      "INSUFFICIENT_SCOPE",
      "auth",
      "Request an OAuth token with the 'write' scope.",
    );
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toBeUndefined();
    const first = Array.isArray(res.content) ? res.content[0] : undefined;
    const text =
      first && typeof first === "object" && "text" in first && typeof first.text === "string"
        ? first.text
        : "";
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      success: false,
      error: "Insufficient scope",
      code: "INSUFFICIENT_SCOPE",
      category: "auth",
      suggestion: "Request an OAuth token with the 'write' scope.",
      recoverable: false,
    });
  });
});
