import { describe, it, expect, vi, afterEach } from "vitest";
import { buildSandboxBindings } from "../bindings.js";
import type { MysqlApi } from "../mysql-api.js";
import { progressFactory } from "../../../../progress/index.js";

describe("bindings", () => {
  it("should hoist specific methods to the root bindings object", () => {
    const mockApiBase = {
      docstore: { docRemove: vi.fn() },
      performance: { explain: vi.fn() },
      admin: { optimizeTable: vi.fn() },
      monitoring: { showStatus: vi.fn() },
      backup: { createDump: vi.fn() },
      stats: { descriptive: vi.fn() },
    } as Record<string, unknown>;

    const mockApi = new Proxy(mockApiBase, {
      get(target, prop) {
        if (prop in target) return target[prop];
        return {}; // Return empty object for all other groups
      }
    }) as MysqlApi;

    const bindings = buildSandboxBindings(mockApi, false);

    // Verify groups exist
    expect(bindings).toHaveProperty("docstore");
    expect(bindings).toHaveProperty("performance");
    expect(bindings).toHaveProperty("admin");
    expect(bindings).toHaveProperty("monitoring");
    expect(bindings).toHaveProperty("backup");
    expect(bindings).toHaveProperty("stats");

    // Verify aliases are hoisted to root
    expect(bindings).toHaveProperty("explain"); // from performance
    expect(bindings).toHaveProperty("optimizeTable"); // from admin
    expect(bindings).toHaveProperty("showStatus"); // from monitoring
    expect(bindings).toHaveProperty("createDump"); // from backup
    expect(bindings).toHaveProperty("descriptive"); // from stats
    
    // docstore does not hoist its methods to root
    expect(bindings).not.toHaveProperty("docRemove");
  });

  it("should gracefully handle missing groups when hoisting aliases", () => {
    const mockApi = new Proxy({}, {
      get() { return {}; }
    }) as MysqlApi;

    const bindings = buildSandboxBindings(mockApi, false);
    
    // Nothing should throw, and no hoisted methods should exist
    expect(bindings).not.toHaveProperty("explain");
    expect(bindings).not.toHaveProperty("optimizeTable");
    expect(bindings).not.toHaveProperty("showStatus");
    expect(bindings).not.toHaveProperty("createDump");
  });

  it("should hoist core methods and filter write methods when readonly is true", () => {
    const mockApiBase = {
      core: { 
        readQuery: vi.fn(),
        writeQuery: vi.fn(),
        listTables: vi.fn(),
        describeTable: vi.fn(),
        createTable: vi.fn(),
        dropTable: vi.fn(),
        createIndex: vi.fn(),
        getIndexes: vi.fn(),
        enableVersioning: vi.fn(),
        disableVersioning: vi.fn(),
        checkVersion: vi.fn(),
        conditionalUpdate: vi.fn()
      },
    } as Record<string, unknown>;

    const mockApi = new Proxy(mockApiBase, {
      get(target, prop) {
        if (prop in target) return target[prop];
        return {}; 
      }
    }) as MysqlApi;

    // Test with readonly = false
    const rwBindings = buildSandboxBindings(mockApi, false);
    expect(rwBindings).toHaveProperty("readQuery");
    expect(rwBindings).toHaveProperty("writeQuery");
    expect(rwBindings).toHaveProperty("listTables");
    expect(rwBindings).toHaveProperty("describeTable");
    expect(rwBindings).toHaveProperty("createTable");
    expect(rwBindings).toHaveProperty("dropTable");
    expect(rwBindings).toHaveProperty("createIndex");
    expect(rwBindings).toHaveProperty("getIndexes");
    expect(rwBindings).toHaveProperty("enableVersioning");
    expect(rwBindings).toHaveProperty("disableVersioning");
    expect(rwBindings).toHaveProperty("checkVersion");
    expect(rwBindings).toHaveProperty("conditionalUpdate");

    // Test with readonly = true
    const roBindings = buildSandboxBindings(mockApi, true);
    expect(roBindings).toHaveProperty("readQuery");
    
    // Write methods should still exist but return an error
    expect(roBindings).toHaveProperty("writeQuery");
    expect((roBindings.writeQuery as (...args: unknown[]) => unknown)()).toEqual({
      success: false,
      error: expect.stringContaining("Readonly mode")
    });

    expect(roBindings).toHaveProperty("createTable");
    expect((roBindings.createTable as (...args: unknown[]) => unknown)()).toEqual({
      success: false,
      error: expect.stringContaining("Readonly mode")
    });
    
    expect(roBindings).toHaveProperty("disableVersioning");
    expect((roBindings.disableVersioning as (...args: unknown[]) => unknown)()).toEqual({
      success: false,
      error: expect.stringContaining("Readonly mode")
    });
    
    expect(roBindings).toHaveProperty("checkVersion"); // checkVersion is read-only
    expect(roBindings).toHaveProperty("conditionalUpdate"); // write method
    expect((roBindings.conditionalUpdate as (...args: unknown[]) => unknown)()).toEqual({
      success: false,
      error: expect.stringContaining("Readonly mode")
    });
  });

  it("should hoist aliases for transactions, json, and vector groups", () => {
    const mockApiBase = {
      transactions: {
        transactionBegin: vi.fn(),
      },
      json: {
        extract: vi.fn(),
      },
      vector: {
        search: vi.fn(),
      },
    } as Record<string, unknown>;

    const mockApi = new Proxy(mockApiBase, {
      get(target, prop) {
        if (prop in target) return target[prop];
        return {}; 
      }
    }) as MysqlApi;

    const bindings = buildSandboxBindings(mockApi, false);

    expect(bindings).toHaveProperty("transactionBegin");
    expect(bindings).toHaveProperty("jsonExtract");
    expect(bindings).toHaveProperty("vectorSearch");
  });

  describe("help and aliasing", () => {
    it("should add a help property to each group", () => {
      const mockApiBase = {
        core: { readQuery: vi.fn() }
      } as Record<string, unknown>;
      const mockApi = new Proxy(mockApiBase, { get(t, p) { return (t as Record<string, unknown>)[p as string] || {}; } }) as unknown as MysqlApi;
      const bindings = buildSandboxBindings(mockApi, false);
      
      const coreGroup = bindings["core"] as (...args: unknown[]) => unknown;
      expect(coreGroup).toHaveProperty("help");
      expect(typeof coreGroup.help).toBe("function");
      
      const helpResult = coreGroup.help();
      expect(helpResult).toHaveProperty("success", true);
      expect(helpResult).toHaveProperty("data");
      expect(helpResult.data).toHaveProperty("methods");
    });

    it("should add a top-level help function that delegates to api.help()", () => {
      const mockHelp = vi.fn().mockReturnValue({ success: true, data: "test" });
      const mockApiBase = {
        help: mockHelp
      } as Record<string, unknown>;
      const mockApi = new Proxy(mockApiBase, { get(t, p) { return (t as Record<string, unknown>)[p as string] || {}; } }) as unknown as MysqlApi;
      const bindings = buildSandboxBindings(mockApi, false);
      
      expect(bindings).toHaveProperty("help");
      const helpFn = bindings["help"] as (...args: unknown[]) => unknown;
      const result = helpFn();
      
      expect(mockHelp).toHaveBeenCalled();
      expect(result.data).toBe("test");
    });
  });

  describe("reportProgress", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("should return error if no progress token in context", async () => {
      const mockApi = new Proxy({}, { get() { return {}; } }) as MysqlApi;
      const bindings = buildSandboxBindings(mockApi, false);
      
      const result = await (bindings as (...args: unknown[]) => unknown).reportProgress(50);
      expect(result).toEqual({ success: false, error: "No progress token available in context" });
    });

    it("should report progress if token and reporter are available", async () => {
      const reportMock = vi.fn();
      vi.spyOn(progressFactory, "create").mockReturnValueOnce({
        report: reportMock,
      } as never);
      const mockApiBase = {
        baseContext: { progressToken: "test-token" }
      } as Record<string, unknown>;
      const mockApi = new Proxy(mockApiBase, { get(t, p) { return (t as Record<string, unknown>)[p as string] || {}; } }) as unknown as MysqlApi;
      const bindings = buildSandboxBindings(mockApi, false);
      
      const result = await (bindings as (...args: unknown[]) => unknown).reportProgress(50);
      expect(reportMock).toHaveBeenCalledWith(50, undefined, undefined);
      expect(result).toEqual({ success: true });
    });

    it("should return error if progress reporter is unavailable", async () => {
      vi.spyOn(progressFactory, "create").mockReturnValueOnce(null);
      const mockApiBase = {
        baseContext: { progressToken: "test-token" }
      } as Record<string, unknown>;
      const mockApi = new Proxy(mockApiBase, { get(t, p) { return (t as Record<string, unknown>)[p as string] || {}; } }) as unknown as MysqlApi;
      const bindings = buildSandboxBindings(mockApi, false);

      const result = await (bindings as (...args: unknown[]) => unknown).reportProgress(50);
      expect(result).toEqual({ success: false, error: "Progress reporter is not available" });
    });
  });
});
