/**
 * Security Regression Tests: mysql-mcp Code Mode Readonly, Comment-Lexer & Closure Hardening
 *
 * Covers:
 * 1. Exhaustive `readOnlyHint !== true` invariant across all 242 MySQLAdapter tools,
 *    all METHOD_ALIASES, `versioning`, and top-level `bindings` (including the 10 previously
 *    unguarded tools: vector.vector*, schema.dropView/createTrigger/dropTrigger, proxysql.commands, stats.histogram)
 * 2. Fail-closed function-reference sweep for unlisted aliases
 * 3. AsyncLocalStorage adapter readonly barrier in QueryExecutor & TransactionManager
 * 4. Dual-Schema `readOnly` / `read_only` fail-safe OR semantics and non-boolean rejection
 * 5. Single-line `"http://x"; eval("1")` comment-desynchronization fix, `/*bypass* /constructor`
 *    stripping, AST `.constructor`/`["constructor"]` blocking, and private `evalClosureSync` isolation
 */

import { describe, it, expect, afterEach } from "vitest";
import { MySQLAdapter } from "../../adapters/mysql/mysql-adapter/index.js";
import { createMysqlApi, isMysqlWriteTool } from "../api/mysql-api/mysql-api.js";
import { buildSandboxBindings } from "../api/mysql-api/bindings.js";
import { CodeModeSecurityManager } from "../security.js";
import { CodeModeSandbox } from "../sandbox.js";
import { runInReadonlyContext } from "../readonly-context.js";
import {
  createExecuteCodeTool,
  cleanupCodeMode,
} from "../../adapters/mysql/tools/codemode/index.js";

describe("mysql-mcp Code Mode Security: Readonly, Comment-Lexer & Isolate Closures", () => {
  afterEach(() => {
    cleanupCodeMode();
  });

  it("blocks every canonical write method, METHOD_ALIASES entry, and top-level binding across all 242 MySQLAdapter tools in readonly mode", () => {
    const adapter = new MySQLAdapter();
    const allTools = adapter.getToolDefinitions();
    const writeTools = allTools.filter(
      (t) => t.group !== "codemode" && isMysqlWriteTool(t),
    );
    expect(writeTools.length).toBeGreaterThanOrEqual(72);

    const roApi = createMysqlApi(adapter, true);
    const roBindings = roApi.createSandboxBindings();
    const unguardedWriteFnSet = roApi.getWriteFnRegistry();
    expect(unguardedWriteFnSet.size).toBeGreaterThanOrEqual(72);

    // Explicitly verify the 10 previously unguarded canonical methods + aliases
    const vectorGroup = roBindings["vector"] as Record<string, (...args: unknown[]) => unknown>;
    for (const m of [
      "vectorStore",
      "vectorBatchStore",
      "vectorDelete",
      "vectorCreateIndex",
      "vectorOptimize",
      "store",
      "insert",
      "delete",
      "remove",
    ]) {
      expect(typeof vectorGroup[m], `vector.${m}`).toBe("function");
      expect(vectorGroup[m]()).toEqual({
        success: false,
        error: expect.stringContaining("Readonly mode"),
      });
    }

    const schemaGroup = roBindings["schema"] as Record<string, (...args: unknown[]) => unknown>;
    for (const m of ["dropView", "createTrigger", "dropTrigger"]) {
      expect(schemaGroup[m]()).toEqual({
        success: false,
        error: expect.stringContaining("Readonly mode"),
      });
    }

    const proxysqlGroup = roBindings["proxysql"] as Record<string, (...args: unknown[]) => unknown>;
    expect(proxysqlGroup["commands"]()).toEqual({
      success: false,
      error: expect.stringContaining("Readonly mode"),
    });

    const statsGroup = roBindings["stats"] as Record<string, (...args: unknown[]) => unknown>;
    expect(statsGroup["histogram"]()).toEqual({
      success: false,
      error: expect.stringContaining("Readonly mode"),
    });
    expect((roBindings["histogram"] as (...args: unknown[]) => unknown)()).toEqual({
      success: false,
      error: expect.stringContaining("Readonly mode"),
    });

    // Exhaustive reference-identity check: ZERO unguarded write functions anywhere on roBindings
    for (const [key, val] of Object.entries(roBindings)) {
      if (typeof val === "function") {
        expect(
          unguardedWriteFnSet.has(val as (...args: unknown[]) => Promise<unknown>),
          `top-level mysql.${key} must not be unguarded write fn`,
        ).toBe(false);
      } else if (typeof val === "object" && val !== null) {
        for (const [subKey, subVal] of Object.entries(val as Record<string, unknown>)) {
          if (typeof subVal === "function") {
            expect(
              unguardedWriteFnSet.has(subVal as (...args: unknown[]) => Promise<unknown>),
              `mysql.${key}.${subKey} must not be unguarded write fn`,
            ).toBe(false);
          }
        }
      }
    }
  });

  it("sweeps unlisted ad-hoc write function references fail-closed", () => {
    const adapter = new MySQLAdapter();
    const roApi = createMysqlApi(adapter, true);
    const rawWriteFn = roApi.core["writeQuery"];
    expect(typeof rawWriteFn).toBe("function");
    roApi.core["unlistedWriteAlias"] = rawWriteFn!;

    const roBindings = buildSandboxBindings(roApi, true);
    const coreGroup = roBindings["core"] as Record<string, (...args: unknown[]) => unknown>;
    expect(coreGroup["unlistedWriteAlias"]()).toEqual({
      success: false,
      error: expect.stringContaining("Readonly mode"),
    });
  });

  it("enforces AsyncLocalStorage adapter readonly barrier on QueryExecutor and TransactionManager", async () => {
    const adapter = new MySQLAdapter();

    await expect(
      runInReadonlyContext(true, () =>
        adapter.executeQuery("DELETE FROM users WHERE id = 1"),
      ),
    ).rejects.toThrow(/Readonly mode/);

    await expect(
      runInReadonlyContext(true, () =>
        adapter.executeQuery("/*!50000 DROP TABLE users */"),
      ),
    ).rejects.toThrow(/Readonly mode/);

    await expect(
      runInReadonlyContext(true, () =>
        adapter.executeQuery("EXPLAIN ANALYZE DELETE FROM users"),
      ),
    ).rejects.toThrow(/Readonly mode/);

    await expect(
      runInReadonlyContext(true, () => adapter.beginTransaction()),
    ).rejects.toThrow(/Readonly mode/);
  });

  it("resolves readOnly and read_only aliases fail-safe on mysql_execute_code and rejects non-booleans", async () => {
    const adapter = new MySQLAdapter();
    const tool = createExecuteCodeTool(adapter);
    const ctx = { timestamp: new Date(), requestId: "req-ro" };

    const camelRes = (await tool.handler(
      {
        code: "return await mysql.core.writeQuery('DELETE FROM users');",
        readOnly: true,
      },
      ctx,
    )) as Record<string, unknown>;
    expect(camelRes["success"]).toBe(true);
    expect(camelRes["result"]).toEqual({
      success: false,
      error: expect.stringContaining("Readonly mode"),
    });

    const conflictRes = (await tool.handler(
      {
        code: "return await mysql.vector.vectorStore({ table: 't', column: 'v', vector: [1] });",
        readonly: false,
        read_only: true,
      },
      ctx,
    )) as Record<string, unknown>;
    expect(conflictRes["success"]).toBe(true);
    expect(conflictRes["result"]).toEqual({
      success: false,
      error: expect.stringContaining("Readonly mode"),
    });

    const badBoolRes = (await tool.handler(
      { code: "return 1;", readOnly: "false" },
      ctx,
    )) as Record<string, unknown>;
    expect(badBoolRes["success"]).toBe(false);
  });

  it("prevents single-line 'http://' comment-stripper desynchronization, strips comments safely, blocks AST .constructor, and hides ivm refs from globalThis", async () => {
    const sec = new CodeModeSecurityManager();

    // Previously `"http://x"; eval("1")` erased `; eval("1")` and returned valid: true!
    expect(sec.validateCode(`const u = "http://example.com"; eval("1")`).valid).toBe(
      false,
    );
    expect(
      sec.validateCode(`const u = 'https://example.com'; require('fs')`).valid,
    ).toBe(false);
    expect(
      sec.validateCode("([])./*comment*/constructor('return this')()").valid,
    ).toBe(false);

    // Safe URL strings without blocked patterns must still pass
    expect(
      sec.validateCode(`const u = "https://example.com/api/*v1*/test"; return u;`)
        .valid,
    ).toBe(true);

    const sb = CodeModeSandbox.create();
    try {
      const dotCtor = await sb.execute("return ({}).constructor;", {});
      expect(dotCtor.success).toBe(false);
      expect(dotCtor.error).toContain("Property access to 'constructor' is forbidden");

      const bracketCtor = await sb.execute(`return ({})["constructor"];`, {});
      expect(bracketCtor.success).toBe(false);
      expect(bracketCtor.error).toContain("Property access to 'constructor' is forbidden");

      const leaked = await sb.execute(
        `return Object.getOwnPropertyNames(this).filter((k) => k.startsWith("fnRef") || k === "logRef");`,
        { core: { ping: async () => ({ ok: true }) } },
      );
      expect(leaked.success).toBe(true);
      expect(leaked.result).toEqual([]);

      // Throwing __SANDBOX_EXIT__ must NEVER kill the host process
      const fakeExit = await sb.execute(
        `throw new Error("__SANDBOX_EXIT__:1");`,
        {},
      );
      expect(fakeExit.success).toBe(false);
      expect(fakeExit.error).toContain("__SANDBOX_EXIT__:1");
    } finally {
      sb.dispose();
    }
  });
});
