/**
 * mysql-mcp - JSON Core Tools Unit Tests
 *
 * Comprehensive tests for core.ts module functions.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  createJsonExtractTool,
  createJsonSetTool,
  createJsonInsertTool,
  createJsonReplaceTool,
  createJsonRemoveTool,
  createJsonContainsTool,
  createJsonKeysTool,
  createJsonArrayAppendTool,
} from "../core.js";
import type {} from "../../../mysql-adapter/index.js";
import {
  createMockMySQLAdapter,
  createMockRequestContext,
  createMockQueryResult,
} from "../../../../../__tests__/mocks/index.js";

describe("JSON Core Tools", () => {
  let mockAdapter: ReturnType<typeof createMockMySQLAdapter>;
  let mockContext: ReturnType<typeof createMockRequestContext>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter = createMockMySQLAdapter();
    mockContext = createMockRequestContext();
  });

  describe("createJsonExtractTool", () => {
    it("should extract JSON value", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([{ extracted_value: "value" }]),
      );

      const tool = createJsonExtractTool(
        mockAdapter,
      );
      const result = (await tool.handler(
        {
          table: "data",
          column: "json_col",
          path: "$.key",
        },
        mockContext,
      )) as { data: { rows: unknown[] } };

      expect(mockAdapter.executeReadQuery).toHaveBeenCalled();
      const call = mockAdapter.executeReadQuery.mock.calls[0][0];
      expect(call).toContain("JSON_EXTRACT(`json_col`, '$.key')");
      expect(result.data.rows).toHaveLength(1);
    });
  });

  describe("createJsonSetTool", () => {
    it("should set JSON value", async () => {
      mockAdapter.executeWriteQuery.mockResolvedValue({
        rowsAffected: 1,
        insertId: 0,
      });

      const tool = createJsonSetTool(mockAdapter);
      const result = (await tool.handler(
        {
          table: "data",
          column: "json_col",
          path: "$.key",
          value: '"new_value"',
          where: "id = 1",
        },
        mockContext,
      )) as { data: { rowsAffected: number } };

      expect(mockAdapter.executeWriteQuery).toHaveBeenCalled();
      const call = mockAdapter.executeWriteQuery.mock.calls[0][0];
      expect(call).toContain("JSON_SET");
      expect(result.data.rowsAffected).toBe(1);
    });

    it("should stringify object value", async () => {
      const tool = createJsonSetTool(mockAdapter);
      await tool.handler(
        {
          table: "data",
          column: "json_col",
          path: "$.key",
          value: { foo: "bar" },
          where: "id = 1",
        },
        mockContext,
      );

      const call = mockAdapter.executeWriteQuery.mock.calls[0][0];
      expect(call).toContain('{\\"foo\\":\\"bar\\"}');
    });
  });

  describe("createJsonInsertTool", () => {
    it("should insert JSON value", async () => {
      // Mock path existence check (path does not exist)
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([{ existing_paths: 0, total_rows: 1 }]),
      );
      mockAdapter.executeWriteQuery.mockResolvedValue({
        rowsAffected: 1,
        insertId: 0,
      });

      const tool = createJsonInsertTool(mockAdapter);
      await tool.handler(
        {
          table: "data",
          column: "json_col",
          path: "$.key",
          value: '"new_value"',
          where: "id = 1",
        },
        mockContext,
      );

      const call = mockAdapter.executeWriteQuery.mock.calls[0][0];
      expect(call).toContain("JSON_INSERT");
    });

    it("should return changed: true when path is new", async () => {
      // Path does not exist (existing_paths is 0)
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([{ existing_paths: 0, total_rows: 1 }]),
      );
      mockAdapter.executeWriteQuery.mockResolvedValue({
        rowsAffected: 1,
        insertId: 0,
      });

      const tool = createJsonInsertTool(mockAdapter);
      const result = (await tool.handler(
        {
          table: "data",
          column: "json_col",
          path: "$.new_key",
          value: '"new_value"',
          where: "id = 1",
        },
        mockContext,
      )) as { data: { rowsAffected: number; changed: boolean } };

      expect(result.data.changed).toBe(true);
      expect(result.data.rowsAffected).toBe(1);
    });

    it("should return changed: false when path already exists", async () => {
      // Path already exists (existing_paths is 1)
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([{ existing_paths: 1, total_rows: 1 }]),
      );
      mockAdapter.executeWriteQuery.mockResolvedValue({
        rowsAffected: 0,
        insertId: 0,
      });

      const tool = createJsonInsertTool(mockAdapter);
      const result = (await tool.handler(
        {
          table: "data",
          column: "json_col",
          path: "$.key",
          value: '"new_value"',
          where: "id = 1",
        },
        mockContext,
      )) as {
        data: { rowsAffected: number; changed: boolean; suggestion: string };
      };

      expect(result.data.changed).toBe(false);
      expect(result.data.suggestion).toContain("Path already exists");
      expect(result.data.rowsAffected).toBe(1);
    });
  });

  describe("createJsonReplaceTool", () => {
    it("should replace JSON value", async () => {
      // Mock path existence check (path exists)
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([{ existing_paths: 1, total_rows: 1 }]),
      );
      mockAdapter.executeWriteQuery.mockResolvedValue({
        rowsAffected: 1,
        insertId: 0,
      });

      const tool = createJsonReplaceTool(
        mockAdapter,
      );
      await tool.handler(
        {
          table: "data",
          column: "json_col",
          path: "$.key",
          value: '"new_value"',
          where: "id = 1",
        },
        mockContext,
      );

      const call = mockAdapter.executeWriteQuery.mock.calls[0][0];
      expect(call).toContain("JSON_REPLACE");
    });
  });

  describe("createJsonRemoveTool", () => {
    it("should remove JSON paths", async () => {
      mockAdapter.executeWriteQuery.mockResolvedValue({
        rowsAffected: 1,
        insertId: 0,
      });

      const tool = createJsonRemoveTool(mockAdapter);
      await tool.handler(
        {
          table: "data",
          column: "json_col",
          paths: ["$.k1", "$.k2"],
          where: "id = 1",
        },
        mockContext,
      );

      const call = mockAdapter.executeWriteQuery.mock.calls[0][0];
      expect(call).toContain("JSON_REMOVE");
      // Should contain multiple ? based on paths length
      // Implementation: JSON_REMOVE(\`json_col\`, ?, ?)
    });
  });

  describe("createJsonContainsTool", () => {
    it("should check if JSON contains value", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([{ id: 1 }]),
      );

      const tool = createJsonContainsTool(
        mockAdapter,
      );
      await tool.handler(
        {
          table: "data",
          column: "json_col",
          value: '"search_term"',
        },
        mockContext,
      );

      // Should use executeReadQuery twice: once for the actual query
      const call = mockAdapter.executeReadQuery.mock.calls[0][0];
      expect(call).toContain("JSON_CONTAINS");
      expect(call).toContain("SELECT * FROM");
      expect(call).not.toContain("SELECT id, `json_col`");
    });

    it("should include path if provided", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(createMockQueryResult([]));

      const tool = createJsonContainsTool(
        mockAdapter,
      );
      await tool.handler(
        {
          table: "data",
          column: "json_col",
          value: '"search_term"',
          path: "$.key",
        },
        mockContext,
      );

      // Expect JSON_CONTAINS(col, val, path)
      const call = mockAdapter.executeReadQuery.mock.calls[0][0];
      expect(call).toContain("JSON_CONTAINS");
      expect(call).toContain("'$.key'");
    });
  });

  describe("createJsonKeysTool", () => {
    it("should get JSON keys", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([{ json_keys: '["a", "b"]' }]),
      );

      const tool = createJsonKeysTool(mockAdapter);
      await tool.handler(
        {
          table: "data",
          column: "json_col",
        },
        mockContext,
      );

      const call = mockAdapter.executeReadQuery.mock.calls[0][0];
      expect(call).toContain("JSON_KEYS");
    });

    it("should parse keys into an array", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([
          { json_keys: '["a", "b"]' },
          { json_keys: '["c"]' },
        ]),
      );

      const tool = createJsonKeysTool(mockAdapter);
      const result = (await tool.handler(
        {
          table: "data",
          column: "json_col",
        },
        mockContext,
      )) as { data: { keys: string[] } };

      expect(result.data.keys).toEqual(["a", "b"]);
    });
  });

  describe("createJsonArrayAppendTool", () => {
    it("should append to JSON array", async () => {
      mockAdapter.executeWriteQuery.mockResolvedValue({
        rowsAffected: 1,
        insertId: 0,
      });

      const tool = createJsonArrayAppendTool(
        mockAdapter,
      );
      await tool.handler(
        {
          table: "data",
          column: "json_col",
          path: "$",
          value: '"item"',
          where: "id = 1",
        },
        mockContext,
      );

      const call = mockAdapter.executeWriteQuery.mock.calls[0][0];
      expect(call).toContain("JSON_ARRAY_APPEND");
    });
  });

  describe("P154 Graceful Error Handling", () => {
    const tableError = new Error("Table 'testdb.nonexistent' does not exist");

    const errorTests = [
      { name: "json_extract", toolFn: createJsonExtractTool, readQuery: true, args: { table: "nonexistent", column: "doc", path: "$.x" } },
      { name: "json_set", toolFn: createJsonSetTool, readQuery: false, args: { table: "nonexistent", column: "doc", path: "$.x", value: "1", where: "id = 1" } },
      { name: "json_insert", toolFn: createJsonInsertTool, readQuery: false, args: { table: "nonexistent", column: "doc", path: "$.x", value: "1", where: "id = 1" } },
      { name: "json_replace", toolFn: createJsonReplaceTool, readQuery: false, args: { table: "nonexistent", column: "doc", path: "$.x", value: "1", where: "id = 1" } },
      { name: "json_remove", toolFn: createJsonRemoveTool, readQuery: false, args: { table: "nonexistent", column: "doc", paths: ["$.x"], where: "id = 1" } },
      { name: "json_contains", toolFn: createJsonContainsTool, readQuery: true, args: { table: "nonexistent", column: "doc", value: "1" } },
      { name: "json_keys", toolFn: createJsonKeysTool, readQuery: true, args: { table: "nonexistent", column: "doc" } },
      { name: "json_array_append", toolFn: createJsonArrayAppendTool, readQuery: false, args: { table: "nonexistent", column: "doc", path: "$", value: "1", where: "id = 1" } }
    ];

    errorTests.forEach(({ name, toolFn, readQuery, args }) => {
      it(`${name} should return exists: false for nonexistent table`, async () => {
        if (readQuery) {
          mockAdapter.executeReadQuery.mockRejectedValue(tableError);
        } else {
          mockAdapter.executeWriteQuery.mockRejectedValue(tableError);
        }
        const tool = toolFn(mockAdapter);
        const result = await tool.handler(args as any, mockContext);
        expect(result).toMatchObject({
          success: false,
          error: expect.stringContaining("Table 'testdb.nonexistent' does not exist"),
        });
      });
    });

    it("should return success: false for generic errors", async () => {
      mockAdapter.executeReadQuery.mockRejectedValue(
        new Error("Connection lost"),
      );
      const tool = createJsonExtractTool(
        mockAdapter,
      );
      const result = await tool.handler(
        { table: "data", column: "doc", path: "$.x" },
        mockContext,
      );
      expect(result).toEqual(
        expect.objectContaining({ success: false, error: expect.stringContaining("Connection lost") }),
      );
    });

    it("json_replace should accept JSON null value", async () => {
      mockAdapter.executeWriteQuery.mockResolvedValue({
        rowsAffected: 1,
        affectedRows: 1,
        insertId: 0,
        executionTimeMs: 1,
      });
      const tool = createJsonReplaceTool(mockAdapter);
      const result = await tool.handler(
        {
          table: "data",
          column: "doc",
          path: "$.user.role",
          value: null,
          where: "id = 1",
        },
        mockContext,
      );
      expect(result).toMatchObject({
        success: true,
        data: { rowsAffected: 1, changed: true },
      });
      const call = mockAdapter.executeWriteQuery.mock.calls[0]?.[0];
      expect(call).toContain("JSON_REPLACE");
      expect(call).toContain("'null'");
    });
  });
});
