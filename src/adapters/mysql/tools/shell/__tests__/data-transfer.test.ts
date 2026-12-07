import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as child_process from "child_process";
import {
  createMockRequestContext,
  createMockMySQLAdapter,
} from "../../../../../__tests__/mocks/index.js";
import type { MockMySQLAdapter } from "../../../../../__tests__/mocks/index.js";
import {
  createShellExportTableTool,
  createShellImportTableTool,
  createShellImportJSONTool,
} from "../data-transfer.js";

vi.mock("child_process", () => ({
  spawn: vi.fn(),
  execFile: vi.fn(),
}));

vi.mock("fs", () => ({
  existsSync: vi.fn().mockReturnValue(true),
}));

vi.mock("node:fs/promises", () => ({
  access: vi.fn().mockResolvedValue(undefined),
}));

describe("Shell Data Transfer Tools", () => {
  let mockContext: ReturnType<typeof createMockRequestContext>;
  let mockSpawn: ReturnType<typeof vi.fn>;
  let mockAdapter: MockMySQLAdapter;

  beforeEach(() => {
    vi.clearAllMocks();
    mockContext = createMockRequestContext();
    mockSpawn = child_process.spawn;
    mockAdapter = createMockMySQLAdapter();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function setupMockSpawn(stdout = "", stderr = "", exitCode = 0) {
    const mockChild = {
      stdout: {
        on: vi.fn().mockImplementation((event, cb) => {
          if (event === "data") cb(Buffer.from(stdout));
        }),
      },
      stderr: {
        on: vi.fn().mockImplementation((event, cb) => {
          if (event === "data") cb(Buffer.from(stderr));
        }),
      },
      stdin: {
        write: vi.fn(),
        end: vi.fn(),
      },
      on: vi.fn().mockImplementation((event, cb) => {
        if (event === "close") cb(exitCode);
      }),
      kill: vi.fn(),
    };
    mockSpawn.mockReturnValue(mockChild);
    return mockChild;
  }

  describe("mysqlsh_export_table", () => {
    it("should export table with CSV format and options", async () => {
      const successJson = JSON.stringify({
        success: true,
        result: { rows: 100 },
      });
      setupMockSpawn(successJson);

      const tool = createShellExportTableTool(mockAdapter);
      const result = await tool.handler(
        {
          schema: "test",
          table: "users",
          outputPath: "/tmp/dump.csv",
          format: "csv",
        },
        mockContext,
      );

      expect(result.success).toBe(true);
      expect(result.data.result).toEqual({ rows: 100 });

      const spawnArgs = mockSpawn.mock.calls[0][1]; const jsArg = Array.isArray(spawnArgs) && spawnArgs.includes("/dev/stdin") ? mockSpawn.mock.results[0].value.stdin.write.mock.calls[0][0] : Array.isArray(spawnArgs) ? spawnArgs[spawnArgs.indexOf("-e") + 1] : undefined;
      expect(jsArg).toContain('util.exportTable("test.users"');
      expect(jsArg).toContain('fieldsTerminatedBy: ","');
      expect(jsArg).toContain('fieldsEnclosedBy: \'"\'');
    });

    it("should export table with TSV format (default behavior)", async () => {
      setupMockSpawn(JSON.stringify({ success: true }));

      const tool = createShellExportTableTool(mockAdapter);
      await tool.handler(
        {
          schema: "test",
          table: "users",
          outputPath: "/tmp/dump.tsv",
          format: "tsv",
        },
        mockContext,
      );

      const spawnArgs = mockSpawn.mock.calls[0][1]; const jsArg = Array.isArray(spawnArgs) && spawnArgs.includes("/dev/stdin") ? mockSpawn.mock.results[0].value.stdin.write.mock.calls[0][0] : Array.isArray(spawnArgs) ? spawnArgs[spawnArgs.indexOf("-e") + 1] : undefined;
      // TSV is the default for util.exportTable(), no fieldsTerminatedBy option should be set
      expect(jsArg).not.toContain("fieldsTerminatedBy");
    });

    it("should export table with WHERE clause", async () => {
      setupMockSpawn(JSON.stringify({ success: true }));

      const tool = createShellExportTableTool(mockAdapter);
      await tool.handler(
        {
          schema: "test",
          table: "users",
          outputPath: "/tmp/users_filtered.csv",
          format: "csv",
          where: "age > 18",
        },
        mockContext,
      );

      const spawnArgs = mockSpawn.mock.calls[0][1]; const jsArg = Array.isArray(spawnArgs) && spawnArgs.includes("/dev/stdin") ? mockSpawn.mock.results[0].value.stdin.write.mock.calls[0][0] : Array.isArray(spawnArgs) ? spawnArgs[spawnArgs.indexOf("-e") + 1] : undefined;
      expect(jsArg).toContain('where: "age > 18"');
    });

    it("should escape backslashes in path", async () => {
      setupMockSpawn(JSON.stringify({ success: true }));

      const tool = createShellExportTableTool(mockAdapter);
      await tool.handler(
        {
          schema: "test",
          table: "users",
          outputPath: "/tmp/dump\\with\\backslashes.csv",
          format: "csv",
        },
        mockContext,
      );

      const spawnArgs = mockSpawn.mock.calls[0][1]; const jsArg = Array.isArray(spawnArgs) && spawnArgs.includes("/dev/stdin") ? mockSpawn.mock.results[0].value.stdin.write.mock.calls[0][0] : Array.isArray(spawnArgs) ? spawnArgs[spawnArgs.indexOf("-e") + 1] : undefined;
      expect(jsArg).toContain("/tmp/dump/with/backslashes.csv");
    });
    it("should return structured error for privilege errors", async () => {
      setupMockSpawn("", "Access denied for user", 1);

      const tool = createShellExportTableTool(mockAdapter);
      const result = await tool.handler(
        {
          schema: "test",
          table: "users",
          outputPath: "/tmp/dump.csv",
          format: "csv",
        },
        mockContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("privilege");
      expect(result.suggestion).toContain("SELECT privilege");
    });

    it("should return structured error for non-privilege errors", async () => {
      setupMockSpawn("", "Connection timeout", 1);

      const tool = createShellExportTableTool(mockAdapter);
      const result = await tool.handler(
        {
          schema: "test",
          table: "users",
          outputPath: "/tmp/dump.csv",
          format: "csv",
        },
        mockContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("Connection timeout");
    });
  });

  describe("mysqlsh_import_table", () => {
    it("should import table with options", async () => {
      const successJson = JSON.stringify({
        success: true,
        result: { status: "Done" },
      });
      setupMockSpawn(successJson);

      const tool = createShellImportTableTool(mockAdapter);
      const result = await tool.handler(
        {
          schema: "test",
          table: "users",
          inputPath: "/tmp/data.csv",
          threads: 4,
          skipRows: 1,
          fieldsTerminatedBy: ",",
          linesTerminatedBy: "\n",
          columns: ["id", "name"],
        },
        mockContext,
      );

      expect(result.success).toBe(true);
      const spawnArgs = mockSpawn.mock.calls[0][1]; const jsArg = Array.isArray(spawnArgs) && spawnArgs.includes("/dev/stdin") ? mockSpawn.mock.results[0].value.stdin.write.mock.calls[0][0] : Array.isArray(spawnArgs) ? spawnArgs[spawnArgs.indexOf("-e") + 1] : undefined;
      expect(jsArg).toContain(`util.importTable("/tmp/data.csv"`);
      expect(jsArg).toContain("threads: 4");
      expect(jsArg).toContain("skipRows: 1");
      expect(jsArg).toContain('fieldsTerminatedBy: ","');
      expect(jsArg).toContain('linesTerminatedBy: "\\n"');
      expect(jsArg).toContain('columns: ["id","name"]');
    });

    it("should enable local_infile when updateServerSettings is true", async () => {
      const successJson = JSON.stringify({
        success: true,
        result: { status: "Done" },
      });
      setupMockSpawn(successJson);

      const tool = createShellImportTableTool(mockAdapter);
      const result = await tool.handler(
        {
          schema: "test",
          table: "users",
          inputPath: "/tmp/data.csv",
          updateServerSettings: true,
        },
        mockContext,
      );

      expect(result.success).toBe(true);
      expect(result.data.localInfileEnabled).toBe(true);

      const spawnArgs = mockSpawn.mock.calls[0][1]; const jsArg = Array.isArray(spawnArgs) && spawnArgs.includes("/dev/stdin") ? mockSpawn.mock.results[0].value.stdin.write.mock.calls[0][0] : Array.isArray(spawnArgs) ? spawnArgs[spawnArgs.indexOf("-e") + 1] : undefined;
      expect(jsArg).toContain("SET GLOBAL local_infile = ON");
    });

    it("should reject updateServerSettings when OAuth token lacks admin scope", async () => {
      const { runWithAuthContext } = await import("../../../../../auth/auth-context.js");
      const tool = createShellImportTableTool(mockAdapter);

      const result = await runWithAuthContext(
        {
          authenticated: true,
          scopes: ["write"],
          claims: { sub: "writer", scopes: ["write"], raw: {} },
        },
        () =>
          tool.handler(
            {
              schema: "test",
              table: "users",
              inputPath: "/tmp/data.csv",
              updateServerSettings: true,
            },
            mockContext,
          ),
      );

      expect(result.success).toBe(false);
      expect(result.code).toBe("AUTHORIZATION_ERROR");
      expect(result.error).toContain("admin");
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it("should return structured error when local_infile is disabled", async () => {
      setupMockSpawn("", "ERROR: local_infile is disabled", 1);

      const tool = createShellImportTableTool(mockAdapter);
      const result = await tool.handler(
        {
          schema: "test",
          table: "users",
          inputPath: "/tmp/data.csv",
        },
        mockContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("local_infile");
      expect(result.suggestion).toContain("updateServerSettings");
    });

    it("should return structured error when Loading local data is disabled", async () => {
      setupMockSpawn("", "Loading local data is disabled", 1);

      const tool = createShellImportTableTool(mockAdapter);
      const result = await tool.handler(
        {
          schema: "test",
          table: "users",
          inputPath: "/tmp/data.csv",
        },
        mockContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("local_infile");
      expect(result.suggestion).toContain("updateServerSettings");
    });

    it("should return structured error for non-local_infile errors", async () => {
      setupMockSpawn("", "Some other error", 1);

      const tool = createShellImportTableTool(mockAdapter);
      const result = await tool.handler(
        {
          schema: "test",
          table: "users",
          inputPath: "/tmp/data.csv",
        },
        mockContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("Some other error");
    });
  });

  describe("mysqlsh_import_json", () => {
    it("should import JSON to collection", async () => {
      const successJson = JSON.stringify({
        success: true,
        result: { imported: 50 },
      });
      setupMockSpawn(successJson);

      const tool = createShellImportJSONTool(mockAdapter);
      const result = await tool.handler(
        {
          inputPath: "/tmp/docs.json",
          schema: "test",
          collection: "docs",
        },
        mockContext,
      );

      expect(result.success).toBe(true);
      expect(result.data.protocol).toBe("X Protocol");

      const spawnArgs = mockSpawn.mock.calls[0][1]; const jsArg = Array.isArray(spawnArgs) && spawnArgs.includes("/dev/stdin") ? mockSpawn.mock.results[0].value.stdin.write.mock.calls[0][0] : Array.isArray(spawnArgs) ? spawnArgs[spawnArgs.indexOf("-e") + 1] : undefined;
      expect(jsArg).toContain('collection: "docs"');
    });

    it("should import JSON to table column with BSON types conversion", async () => {
      const successJson = JSON.stringify({
        success: true,
        result: { imported: 50 },
      });
      setupMockSpawn(successJson);

      const tool = createShellImportJSONTool(mockAdapter);
      await tool.handler(
        {
          inputPath: "/tmp/data.json",
          schema: "test",
          collection: "my_table", // 'collection' param is used as table name when tableColumn is present logic-wise?
          // Wait, let's check source code logic.
          // if (tableColumn) { options.push(`table: "${collection}"`); options.push(`tableColumn: "${tableColumn}"`); }
          // So yes, schema.collection maps to inputSchema 'collection' field which seems to be used as table name here.
          tableColumn: "data_col",
          convertBsonTypes: true,
        },
        mockContext,
      );

      const spawnArgs = mockSpawn.mock.calls[0][1]; const jsArg = Array.isArray(spawnArgs) && spawnArgs.includes("/dev/stdin") ? mockSpawn.mock.results[0].value.stdin.write.mock.calls[0][0] : Array.isArray(spawnArgs) ? spawnArgs[spawnArgs.indexOf("-e") + 1] : undefined;
      expect(jsArg).toContain('table: "my_table"');
      expect(jsArg).toContain('tableColumn: "data_col"');
      expect(jsArg).toContain("convertBsonTypes: true");
    });

    it("should return raw output when no JSON found but exit code 0", async () => {
      setupMockSpawn("Some non-JSON success output", "", 0);

      const tool = createShellImportJSONTool(mockAdapter);
      const result = await tool.handler(
        {
          inputPath: "/tmp/docs.json",
          schema: "test",
          collection: "docs",
        },
        mockContext,
      );

      expect(result.success).toBe(true);
      expect(result.data.result.raw).toBe("Some non-JSON success output");
    });

    it("should return structured error for import failure", async () => {
      setupMockSpawn("Import failed", "", 1);

      const tool = createShellImportJSONTool(mockAdapter);
      const result = await tool.handler(
        {
          inputPath: "/tmp/bad.json",
          schema: "test",
          collection: "docs",
        },
        mockContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("Import failed");
    });

    it("should return structured error for X Protocol access denied in stderr", async () => {
      setupMockSpawn("", "Access denied for user", 0);

      const tool = createShellImportJSONTool(mockAdapter);
      const result = await tool.handler(
        {
          inputPath: "/tmp/docs.json",
          schema: "test",
          collection: "docs",
        },
        mockContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("X Protocol authentication failed");
      expect(result.suggestion).toContain("X Plugin");
    });

    it("should return structured error for X Protocol 1045 error in stderr", async () => {
      setupMockSpawn("", "MySQL Error 1045: Access denied", 0);

      const tool = createShellImportJSONTool(mockAdapter);
      const result = await tool.handler(
        {
          inputPath: "/tmp/docs.json",
          schema: "test",
          collection: "docs",
        },
        mockContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("X Protocol authentication failed");
      expect(result.suggestion).toContain("X Plugin");
    });

    it("should return structured error when JSON result has success: false", async () => {
      setupMockSpawn(
        JSON.stringify({ success: false, error: "Collection not found" }),
        "",
        0,
      );

      const tool = createShellImportJSONTool(mockAdapter);
      const result = await tool.handler(
        {
          inputPath: "/tmp/docs.json",
          schema: "test",
          collection: "nonexistent",
        },
        mockContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("Collection not found");
    });

    it("should return structured error when success: false without error message", async () => {
      setupMockSpawn(JSON.stringify({ success: false }), "", 0);

      const tool = createShellImportJSONTool(mockAdapter);
      const result = await tool.handler(
        {
          inputPath: "/tmp/docs.json",
          schema: "test",
          collection: "docs",
        },
        mockContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("Unknown MySQL Shell error");
    });

    it("should skip lines that parse to invalid JSON and continue looking", async () => {
      // First line is invalid JSON, second line is valid
      setupMockSpawn(
        "{ invalid }\n" + JSON.stringify({ success: true, result: "ok" }),
        "",
        0,
      );

      const tool = createShellImportJSONTool(mockAdapter);
      const result = await tool.handler(
        {
          inputPath: "/tmp/docs.json",
          schema: "test",
          collection: "docs",
        },
        mockContext,
      );

      expect(result.success).toBe(true);
      expect(result.data.result).toBe("ok");
    });

    it("should skip empty lines when parsing JSON", async () => {
      setupMockSpawn(
        "\n\n" + JSON.stringify({ success: true, result: "data" }) + "\n\n",
        "",
        0,
      );

      const tool = createShellImportJSONTool(mockAdapter);
      const result = await tool.handler(
        {
          inputPath: "/tmp/docs.json",
          schema: "test",
          collection: "docs",
        },
        mockContext,
      );

      expect(result.success).toBe(true);
      expect(result.data.result).toBe("data");
    });

    it("should return structured error with stderr on non-zero exit code", async () => {
      setupMockSpawn("", "Fatal shell error", 1);

      const tool = createShellImportJSONTool(mockAdapter);
      const result = await tool.handler(
        {
          inputPath: "/tmp/bad.json",
          schema: "test",
          collection: "docs",
        },
        mockContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("Fatal shell error");
    });

    it("should return structured error with stdout when no stderr on failure", async () => {
      setupMockSpawn("stdout error message only", "", 1);

      const tool = createShellImportJSONTool(mockAdapter);
      const result = await tool.handler(
        {
          inputPath: "/tmp/bad.json",
          schema: "test",
          collection: "docs",
        },
        mockContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("stdout error message only");
    });

    it("A10-L1: forwards adapter.getDefaultDatabase() as schema when schema arg is omitted", async () => {
      setupMockSpawn(
        JSON.stringify({ success: true, result: { imported: 1 } }),
        "",
        0,
      );
      mockAdapter.getDefaultDatabase = vi.fn().mockReturnValue("appdb");

      const importTable = createShellImportTableTool(mockAdapter);
      await importTable.handler(
        { inputPath: "/tmp/users.csv", table: "users" },
        mockContext,
      );
      const tableArgs = mockSpawn.mock.calls[0]?.[1] as string[] | undefined;
      const tableStdinCalls = (mockSpawn.mock.results[0]?.value?.stdin?.write?.mock?.calls ?? []) as Array<[string]>;
      const tableStdin = tableStdinCalls.map((c) => c[0]).join("\n");
      expect(`${tableArgs?.join(" ") ?? ""} ${tableStdin}`).toContain('schema: "appdb"');

      setupMockSpawn(
        JSON.stringify({ success: true, result: { imported: 1 } }),
        "",
        0,
      );
      const importJson = createShellImportJSONTool(mockAdapter);
      await importJson.handler(
        { inputPath: "/tmp/docs.json", collection: "docs" },
        mockContext,
      );
      const jsonStdinCalls = (mockSpawn.mock.results[1]?.value?.stdin?.write?.mock?.calls ?? []) as Array<[string]>;
      const jsonStdin = jsonStdinCalls.map((c) => c[0]).join("\n");
      const jsonArgs = mockSpawn.mock.calls[1]?.[1] as string[] | undefined;
      expect(`${jsonArgs?.join(" ") ?? ""} ${jsonStdin}`).toContain('schema: "appdb"');
    });
  });
});
