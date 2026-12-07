/**
 * E2E Tests: Tool Filter Runtime Behavior
 *
 * Spawns servers with different --tool-filter values and verifies
 * that tools/list returns the correct subset of tools.
 *
 * Each test connects to its own pre-started server on a unique port.
 */

import { test, expect } from "@playwright/test";
import { startServer, stopServers, createClient } from "./helpers.js";

// Force sequential execution to prevent parallel workers from colliding on manual ports/files
test.describe.configure({ mode: "serial" });

// Start at 3111 to avoid Windows netsh portproxy on 127.0.0.1:3110 (Loki)
const FILTER_PORT_BASE = 3111;

test.describe("Tool Filter Runtime Behavior", () => {
  const CORE_PORT = FILTER_PORT_BASE;
  const NO_CODEMODE_PORT = FILTER_PORT_BASE + 1;
  const WHITELIST_PORT = FILTER_PORT_BASE + 2;

  test.beforeAll(async () => {
    await Promise.all([
      startServer(CORE_PORT, ["--tool-filter", "core"], "filter-core"),
      startServer(
        NO_CODEMODE_PORT,
        ["--tool-filter", "core,-codemode"],
        "filter-no-codemode",
      ),
      startServer(
        WHITELIST_PORT,
        ["--tool-filter", "mysql_read_query,mysql_list_tables"],
        "filter-whitelist",
      ),
    ]);
  });

  test.afterAll(async () => {
    await stopServers([CORE_PORT, NO_CODEMODE_PORT, WHITELIST_PORT]);
  });

  test("--tool-filter core exposes only core + codemode tools", async () => {
    const client = await createClient(`http://127.0.0.1:${CORE_PORT}`);
    try {
      const list = await client.listTools();
      const names = list.tools.map((t) => t.name);

      // Core group has 21 tools + codemode has 1 = 22
      expect(list.tools.length).toBeLessThanOrEqual(25);
      expect(names).toContain("mysql_read_query");
      expect(names).toContain("mysql_list_tables");
      expect(names).toContain("mysql_execute_code");

      // Should NOT contain tools from other groups
      expect(names).not.toContain("mysql_jsonb_extract");
      expect(names).not.toContain("mysql_vector_search");
      expect(names).not.toContain("mysql_text_search");
      expect(names).not.toContain("mysql_transaction_begin");
    } finally {
      await client.close();
    }
  });

  test("--tool-filter core,-codemode excludes mysql_execute_code", async () => {
    const client = await createClient(`http://127.0.0.1:${NO_CODEMODE_PORT}`);
    try {
      const list = await client.listTools();
      const names = list.tools.map((t) => t.name);

      expect(names).toContain("mysql_read_query");
      expect(names).not.toContain("mysql_execute_code");
    } finally {
      await client.close();
    }
  });

  test("--tool-filter with individual tools exposes exact whitelist", async () => {
    const client = await createClient(`http://127.0.0.1:${WHITELIST_PORT}`);
    try {
      const list = await client.listTools();
      const names = list.tools.map((t) => t.name);

      expect(names).toContain("mysql_read_query");
      expect(names).toContain("mysql_list_tables");
      // codemode is always included alongside explicit tools
      expect(list.tools.length).toBeLessThanOrEqual(3);
    } finally {
      await client.close();
    }
  });
});
