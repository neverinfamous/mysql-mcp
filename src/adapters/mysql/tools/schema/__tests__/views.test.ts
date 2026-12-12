import { describe, it, expect, beforeEach } from "vitest";
import { createListViewsTool, createCreateViewTool } from "../views.js";
import {
  createMockMySQLAdapter,
  createMockRequestContext,
  createMockQueryResult } from "../../../../../__tests__/mocks/index.js";
import { setupSchemaTest } from "./setup.js";

describe("Schema View Tools", () => {
  let mockAdapter: ReturnType<typeof createMockMySQLAdapter>;
  let mockContext: ReturnType<typeof createMockRequestContext>;

  beforeEach(() => {
    ({ mockAdapter, mockContext } = setupSchemaTest());
  });

  describe("mysql_list_views", () => {
    it("should query INFORMATION_SCHEMA for views", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([
          { TABLE_NAME: "user_view", VIEW_DEFINITION: "SELECT * FROM users" },
        ]),
      );

      const tool = createListViewsTool(mockAdapter);
      const result = await tool.handler({ schema: "testdb" }, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalled();
      const call = mockAdapter.executeReadQuery.mock.calls[1][0];
      expect(call).toContain("information_schema.VIEWS");
      expect(result).toBeDefined();
    });

    it("should return exists false for nonexistent schema", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(createMockQueryResult([]));

      const tool = createListViewsTool(mockAdapter);
      const result = (await tool.handler(
        { schema: "nonexistent_db" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("does not exist");
    });
  });

  describe("mysql_create_view", () => {
    it("should execute CREATE VIEW query", async () => {
      mockAdapter.executeQuery.mockResolvedValue(createMockQueryResult([]));

      const tool = createCreateViewTool(mockAdapter);
      const result = (await tool.handler(
        {
          name: "active_users",
          definition: "SELECT * FROM users WHERE active = 1" },
        mockContext,
      )) as { success: boolean };

      expect(mockAdapter.executeQuery).toHaveBeenCalled();
      const call = mockAdapter.executeQuery.mock.calls[0][0];
      expect(call).toContain("CREATE");
      expect(call).toContain("VIEW");
      expect(result.success).toBe(true);
    });

    it("should use CREATE OR REPLACE when orReplace is true", async () => {
      mockAdapter.executeQuery.mockResolvedValue(createMockQueryResult([]));

      const tool = createCreateViewTool(mockAdapter);
      await tool.handler(
        {
          name: "active_users",
          definition: "SELECT * FROM users WHERE active = 1",
          orReplace: true },
        mockContext,
      );

      const call = mockAdapter.executeQuery.mock.calls[0][0];
      expect(call).toContain("OR REPLACE");
    });

    it("should honor replace alias after CreateViewSchemaBase parsing", async () => {
      mockAdapter.executeQuery.mockResolvedValue(createMockQueryResult([]));

      const tool = createCreateViewTool(mockAdapter);
      const baseParsed = (tool.inputSchema as { parse: (v: unknown) => unknown }).parse({
        view: "active_users",
        query: "SELECT * FROM users WHERE active = 1",
        replace: true,
      });
      await tool.handler(baseParsed, mockContext);

      const call = mockAdapter.executeQuery.mock.calls[0][0];
      expect(call).toContain("OR REPLACE");
    });

    it("should return structured error for invalid view name", async () => {
      const tool = createCreateViewTool(mockAdapter);
      const result = (await tool.handler(
        {
          name: "invalid-name",
          definition: "SELECT 1" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid view name");
    });

    it("should include WITH CHECK OPTION when specified", async () => {
      mockAdapter.executeQuery.mockResolvedValue(createMockQueryResult([]));
      const tool = createCreateViewTool(mockAdapter);

      await tool.handler(
        {
          name: "valid_view",
          definition: "SELECT * FROM t1",
          checkOption: "CASCADED" },
        mockContext,
      );

      const call = mockAdapter.executeQuery.mock.calls[0][0];
      expect(call).toContain("WITH CASCADED CHECK OPTION");
    });

    it("should return success false when view already exists", async () => {
      mockAdapter.executeQuery.mockRejectedValue(
        new Error("Table 'my_view' already exists"),
      );
      const tool = createCreateViewTool(mockAdapter);

      const result = (await tool.handler(
        {
          name: "my_view",
          definition: "SELECT 1" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("already exists");
    });

    it("should return success false for invalid SQL definition", async () => {
      mockAdapter.executeQuery.mockRejectedValue(
        new Error("Table 'testdb.nonexistent_table' does not exist"),
      );
      const tool = createCreateViewTool(mockAdapter);

      const result = (await tool.handler(
        {
          name: "bad_view",
          definition: "SELECT * FROM nonexistent_table" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("does not exist");
    });
    it("should return structured error for invalid algorithm", async () => {
      const tool = createCreateViewTool(mockAdapter);
      const result = (await tool.handler(
        {
          name: "test_view",
          definition: "SELECT 1",
          algorithm: "INVALID" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
      expect(mockAdapter.executeQuery).not.toHaveBeenCalled();
    });

    it("should return structured error for invalid checkOption", async () => {
      const tool = createCreateViewTool(mockAdapter);
      const result = (await tool.handler(
        {
          name: "test_view",
          definition: "SELECT 1",
          checkOption: "BAD" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
      expect(mockAdapter.executeQuery).not.toHaveBeenCalled();
    });
  });
});
