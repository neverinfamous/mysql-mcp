import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as child_process from "child_process";
import * as fsModule from "fs";
import {
  createMockRequestContext,
  createMockMySQLAdapter,
} from "../../../../../__tests__/mocks/index.js";
import {
  createShellLoadDumpTool,
  createShellRunScriptTool,
} from "../restore.js";

vi.mock("child_process", () => ({
  spawn: vi.fn(),
  execFile: vi.fn(),
}));

vi.mock("fs", async () => {
  const actual = await vi.importActual<typeof import("fs")>("fs");
  return {
    ...actual,
    promises: {
      ...actual.promises,
      access: vi.fn().mockResolvedValue(undefined),
      stat: vi.fn().mockResolvedValue({ isDirectory: () => true, isFile: () => true }),
      mkdtemp: vi.fn().mockResolvedValue("/tmp/mysqlsh_script_abc123"),
      writeFile: vi.fn().mockResolvedValue(undefined),
      unlink: vi.fn().mockResolvedValue(undefined),
      rm: vi.fn().mockResolvedValue(undefined),
    },
  };
});

describe("Shell Restore Tools", () => {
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

  describe("mysqlsh_load_dump", () => {
    it("should load dump with options", async () => {
      const successJson = JSON.stringify({
        success: true,
        result: { status: "Completed" },
      });
      setupMockSpawn(successJson);

      const tool = createShellLoadDumpTool(mockAdapter);
      const result = await tool.handler(
        {
          inputDir: "/backup/full",
          ignoreVersion: true,
          resetProgress: true,
        },
        mockContext,
      );

      expect(result.success).toBe(true);
      expect(mockAdapter.clearSchemaCache).toHaveBeenCalledTimes(1);

      const callArgs = mockSpawn.mock.calls[0][1] as string[];
      const eIdx = callArgs.indexOf("-e");
      const jsArg = eIdx !== -1 ? callArgs[eIdx + 1] : mockSpawn.mock.results[0].value.stdin.write.mock.calls.at(-1)?.[0];
      expect(jsArg).toContain(`util.loadDump("/backup/full"`);
      expect(jsArg).toContain("ignoreVersion: true");
      expect(jsArg).toContain("resetProgress: true");
    });

    it("should support all optional parameters", async () => {
      setupMockSpawn(JSON.stringify({ success: true }));
      const tool = createShellLoadDumpTool(mockAdapter);
      const result = (await tool.handler(
        {
          inputDir: "/in",
          threads: 4,
          dryRun: true,
          updateServerSettings: true,
          includeSchemas: ["s1"],
          excludeSchemas: ["s2"],
          includeTables: ["t1"],
          excludeTables: ["t2"],
          ignoreExistingObjects: true,
        },
        mockContext,
      )) as { success: boolean; data: { localInfileEnabled: boolean } };

      expect(result.success).toBe(true);
      expect(result.data.localInfileEnabled).toBe(false);

      const callArgs = mockSpawn.mock.calls[0][1] as string[];
      const eIdx = callArgs.indexOf("-e");
      const jsArg = eIdx !== -1 ? callArgs[eIdx + 1] : mockSpawn.mock.results[0].value.stdin.write.mock.calls.at(-1)?.[0];
      expect(jsArg).toContain("threads: 4");
      expect(jsArg).toContain("dryRun: true");
      expect(jsArg).toContain('includeSchemas: ["s1"]');
      expect(jsArg).toContain('excludeSchemas: ["s2"]');
      expect(jsArg).toContain('includeTables: ["t1"]');
      expect(jsArg).toContain('excludeTables: ["t2"]');
      expect(jsArg).toContain("ignoreExistingObjects: true");
    });

    it("should enable local_infile when updateServerSettings is true", async () => {
      setupMockSpawn(JSON.stringify({ success: true }));
      const tool = createShellLoadDumpTool(mockAdapter);
      const result = await tool.handler(
        {
          inputDir: "/backup",
          updateServerSettings: true,
        },
        mockContext,
      );

      expect(result.success).toBe(true);
      expect(result.data.localInfileEnabled).toBe(true);

      const callArgs = mockSpawn.mock.calls[0][1] as string[];
      const eIdx = callArgs.indexOf("-e");
      const jsArg = eIdx !== -1 ? callArgs[eIdx + 1] : mockSpawn.mock.results[0].value.stdin.write.mock.calls.at(-1)?.[0];
      expect(jsArg).toContain("SET GLOBAL local_infile = ON");
    });

    it("should return structured error when local_infile is disabled", async () => {
      setupMockSpawn("", "ERROR: local_infile is disabled", 1);

      const tool = createShellLoadDumpTool(mockAdapter);
      const result = await tool.handler(
        {
          inputDir: "/backup",
        },
        mockContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("local_infile");
      expect(result.suggestion).toContain("updateServerSettings");
    });

    it("should return structured error when Loading local data is disabled", async () => {
      setupMockSpawn("", "Loading local data is disabled on the server", 1);

      const tool = createShellLoadDumpTool(mockAdapter);
      const result = await tool.handler(
        {
          inputDir: "/backup",
        },
        mockContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("local_infile");
      expect(result.suggestion).toContain("updateServerSettings");
    });

    it("should return structured error for non-local_infile errors", async () => {
      setupMockSpawn("", "Schema already exists", 1);

      const tool = createShellLoadDumpTool(mockAdapter);
      const result = await tool.handler(
        {
          inputDir: "/backup",
        },
        mockContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("Schema already exists");
    });

    it("should return structured error with hint for duplicate objects", async () => {
      setupMockSpawn("", "Duplicate objects found in destination", 1);

      const tool = createShellLoadDumpTool(mockAdapter);
      const result = await tool.handler(
        {
          inputDir: "/backup",
        },
        mockContext,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain("Duplicate objects");
      expect(result.suggestion).toContain("ignoreExistingObjects");
    });
  });

  describe("mysqlsh_run_script", () => {
    it("should run javascript script", async () => {
      setupMockSpawn("Script output");

      const tool = createShellRunScriptTool(mockAdapter);
      const result = (await tool.handler(
        {
          script: 'print("hello")',
          language: "js",
        },
        mockContext,
      ));

      expect(result.success).toBe(true);
      expect(result.data.stdout).toBe("Script output");
      expect(mockAdapter.clearSchemaCache).toHaveBeenCalledTimes(1);

      const args = mockSpawn.mock.calls[0][1];
      expect(args).toContain("--js");
    });

    it("should run python script", async () => {
      setupMockSpawn("Python output");

      const tool = createShellRunScriptTool(mockAdapter);
      const result = (await tool.handler(
        {
          script: 'print("hello")',
          language: "py",
        },
        mockContext,
      ));

      expect(result.success).toBe(true);
      const args = mockSpawn.mock.calls[0][1];
      expect(args).toContain("--py");
    });

    it("should run sql script safely via temp file in os.tmpdir or stdin", async () => {
      setupMockSpawn("SQL output");

      const tool = createShellRunScriptTool(mockAdapter);
      const result = await tool.handler(
        {
          script: "SELECT 1",
          language: "sql",
        },
        mockContext,
      );

      expect(result.success).toBe(true);
      const args = mockSpawn.mock.calls[0][1];
      expect(args).toContain("--sql");
      expect(args).toContain("--file");

      if (process.platform === "win32") {
        const fsp = fsModule.promises;
        expect(fsp.writeFile).toHaveBeenCalledWith(
          expect.stringMatching(/mysqlsh-.*\.sql$/),
          "SELECT 1",
          { encoding: "utf8", mode: 0o600 },
        );
        expect(fsp.unlink).toHaveBeenCalledWith(
          expect.stringMatching(/mysqlsh-.*\.sql$/),
        );
      }
    });
  });
});
