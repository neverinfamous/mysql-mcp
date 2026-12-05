/**
 * mysql-mcp - Tool Annotations & Protocol Schema Contract Tests
 *
 * Migrated from scripts/test-tool-annotations.mjs and scripts/verify-schemas.mjs.
 * Validates annotation coverage, allowlist parity, logical consistency,
 * and protocol-level outputSchema across all 242 tools over InMemoryTransport.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { createServer, type McpServer } from "../server/mcp-server/index.js";
import { MySQLAdapter } from "../adapters/mysql/mysql-adapter/index.js";

const EXPECTED_TOOL_COUNT = 242;
const SDK_REGISTERED_TOOLS = new Set(["mysql_server_config"]);
const OPEN_WORLD_ALLOWLIST = new Set([
  "mysql_execute_code",
  "mysql_router_status",
  "mysql_router_routes",
  "mysql_router_route_status",
  "mysql_router_route_health",
  "mysql_router_route_connections",
  "mysql_router_route_destinations",
  "mysql_router_route_blocked_hosts",
  "mysql_router_metadata_status",
  "mysql_router_pool_status",
  "proxysql_status",
  "proxysql_servers",
  "proxysql_query_rules",
  "proxysql_query_digest",
  "proxysql_connection_pool",
  "proxysql_users",
  "proxysql_global_variables",
  "proxysql_runtime_status",
  "proxysql_memory_stats",
  "proxysql_commands",
  "proxysql_process_list",
  "mysqlsh_version",
  "mysqlsh_check_upgrade",
  "mysqlsh_export_table",
  "mysqlsh_import_table",
  "mysqlsh_import_json",
  "mysqlsh_dump_instance",
  "mysqlsh_dump_schemas",
  "mysqlsh_dump_tables",
  "mysqlsh_load_dump",
  "mysqlsh_run_script",
]);

type ListedTool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];

interface ToolAnnotationsExtended {
  openWorldHint?: unknown;
  readOnlyHint?: unknown;
  destructiveHint?: unknown;
  sensitiveHint?: unknown;
  idempotentHint?: unknown;
  title?: unknown;
}

describe("Tool Annotations & Protocol Schema Contracts", () => {
  let mcpServer: McpServer;
  let adapter: MySQLAdapter;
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
    adapter = new MySQLAdapter();
    mcpServer.registerAdapter(adapter, "mysql:default");

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    client = new Client(
      { name: "tool-annotations-test", version: "1.0.0" },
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

  it(`exposes all ${EXPECTED_TOOL_COUNT} tools`, () => {
    expect(tools.length).toBe(EXPECTED_TOOL_COUNT);
  });

  it("ensures every tool defines annotations, title, and explicit behavioral hints", () => {
    const missingAnnotations: string[] = [];
    const missingOpenWorld: string[] = [];
    const missingReadOnly: string[] = [];
    const missingDestructive: string[] = [];
    const missingSensitive: string[] = [];
    const missingTitle: string[] = [];
    const contradictions: string[] = [];

    for (const tool of tools) {
      const a = tool.annotations as ToolAnnotationsExtended | undefined;
      if (!a) {
        missingAnnotations.push(tool.name);
        continue;
      }

      if (typeof a.openWorldHint !== "boolean") {
        missingOpenWorld.push(tool.name);
      }
      if (typeof a.readOnlyHint !== "boolean") {
        missingReadOnly.push(tool.name);
      }
      if (typeof a.destructiveHint !== "boolean") {
        missingDestructive.push(tool.name);
      }

      const hasTitle =
        (typeof tool.title === "string" && tool.title.length > 0) ||
        (typeof a.title === "string" && a.title.length > 0);
      if (!hasTitle) {
        missingTitle.push(tool.name);
      }

      if (a.readOnlyHint === true && a.destructiveHint === true) {
        contradictions.push(tool.name);
      }
    }

    // Verify sensitiveHint on adapter ToolDefinitions (SDK strips non-standard annotation keys on the wire)
    for (const def of adapter.getToolDefinitions()) {
      const a = def.annotations as ToolAnnotationsExtended | undefined;
      if (
        typeof a?.sensitiveHint !== "boolean" &&
        !SDK_REGISTERED_TOOLS.has(def.name)
      ) {
        missingSensitive.push(def.name);
      }
    }

    expect(missingAnnotations).toEqual([]);
    expect(missingOpenWorld).toEqual([]);
    expect(missingReadOnly).toEqual([]);
    expect(missingDestructive).toEqual([]);
    expect(missingSensitive).toEqual([]);
    expect(missingTitle).toEqual([]);
    expect(contradictions).toEqual([]);
  });

  it("matches openWorldHint=true strictly to OPEN_WORLD_ALLOWLIST", () => {
    const openWorldTrue = tools
      .filter((t) => {
        const a = t.annotations as ToolAnnotationsExtended | undefined;
        return a?.openWorldHint === true;
      })
      .map((t) => t.name);

    const actualSet = new Set(openWorldTrue);
    const unexpected = openWorldTrue.filter(
      (name) => !OPEN_WORLD_ALLOWLIST.has(name),
    );
    const missing = [...OPEN_WORLD_ALLOWLIST].filter(
      (name) => !actualSet.has(name),
    );

    expect(unexpected).toEqual([]);
    expect(missing).toEqual([]);
  });

  it("defines outputSchema on the protocol level for all tools", () => {
    const missingOutputSchema = tools
      .filter((t) => !("outputSchema" in t))
      .map((t) => t.name);

    expect(missingOutputSchema).toEqual([]);
  });
});
