import { describe, it, expect, beforeEach } from "vitest";
import { createListConstraintsTool } from "../constraints.js";
import {
  createMockMySQLAdapter,
  createMockRequestContext,
  createMockQueryResult } from "../../../../../__tests__/mocks/index.js";
import { setupSchemaTest } from "./setup.js";

describe("Schema Constraint Tools", () => {
  let mockAdapter: ReturnType<typeof createMockMySQLAdapter>;
  let mockContext: ReturnType<typeof createMockRequestContext>;

  beforeEach(() => {
    ({ mockAdapter, mockContext } = setupSchemaTest());
  });

  describe("mysql_list_constraints", () => {
    it("should query INFORMATION_SCHEMA for constraints", async () => {
      // Existence check returns table found
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ TABLE_NAME: "users" }]),
      );
      // Main query returns constraints
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([
          { name: "PRIMARY", type: "PRIMARY KEY", tableName: "users" },
        ]),
      );

      const tool = createListConstraintsTool(
        mockAdapter,
      );
      const result = await tool.handler({ table: "users" }, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalledTimes(2);
      const call = mockAdapter.executeReadQuery.mock.calls[1][0];
      expect(call).toContain("information_schema");
      expect(result).toBeDefined();
    });

    it("should filter by table when provided", async () => {
      // Existence check returns table found
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ TABLE_NAME: "users" }]),
      );
      // Main query returns empty constraints
      mockAdapter.executeReadQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const tool = createListConstraintsTool(
        mockAdapter,
      );
      await tool.handler({ table: "users" }, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalledTimes(2);
      const params = mockAdapter.executeReadQuery.mock.calls[1][1];
      expect(params).toContain("users");
    });

    it("should filter by type when provided", async () => {
      // Existence check returns table found
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ TABLE_NAME: "users" }]),
      );
      // Main query returns empty constraints
      mockAdapter.executeReadQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const tool = createListConstraintsTool(
        mockAdapter,
      );
      await tool.handler({ table: "users", type: "PRIMARY KEY" }, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalledTimes(2);
      const call = mockAdapter.executeReadQuery.mock.calls[1][0];
      expect(call).toContain("CONSTRAINT_TYPE = ?");
      const params = mockAdapter.executeReadQuery.mock.calls[1][1];
      expect(params).toContain("PRIMARY KEY");
    });

    it("should parse schema.table format and pass schema as first param", async () => {
      // Existence check returns table found
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ TABLE_NAME: "users" }]),
      );
      // Main query returns empty constraints
      mockAdapter.executeReadQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const tool = createListConstraintsTool(
        mockAdapter,
      );
      await tool.handler({ table: "myschema.users" }, mockContext);

      const params = mockAdapter.executeReadQuery.mock.calls[1][1];
      expect(params[0]).toBe("myschema"); // schemaName
      expect(params[1]).toBe("users"); // tableName
    });

    it("should pass null schema for unqualified table names", async () => {
      // Existence check returns table found
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ TABLE_NAME: "users" }]),
      );
      // Main query returns empty constraints
      mockAdapter.executeReadQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const tool = createListConstraintsTool(
        mockAdapter,
      );
      await tool.handler({ table: "users" }, mockContext);

      const params = mockAdapter.executeReadQuery.mock.calls[1][1];
      expect(params[0]).toBeNull(); // schemaName should be null
      expect(params[1]).toBe("users");
    });

    it("should handle special characters in schema-qualified names", async () => {
      // Existence check returns table found
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ TABLE_NAME: "order_items" }]),
      );
      // Main query returns constraints
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([
          {
            name: "fk_orders",
            type: "FOREIGN KEY",
            referencedTable: "customers" },
        ]),
      );

      const tool = createListConstraintsTool(
        mockAdapter,
      );
      const result = await tool.handler(
        { table: "test_db.order_items" },
        mockContext,
      );

      const params = mockAdapter.executeReadQuery.mock.calls[1][1];
      expect(params[0]).toBe("test_db");
      expect(params[1]).toBe("order_items");
      expect(result).toHaveProperty("data.constraints");
    });

    it("should return exists false for nonexistent table (P154)", async () => {
      // First call (existence check) returns empty
      mockAdapter.executeReadQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const tool = createListConstraintsTool(
        mockAdapter,
      );
      const result = (await tool.handler(
        { table: "nonexistent_table" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("does not exist");
      // Should only call once (existence check), not the main query
      expect(mockAdapter.executeReadQuery).toHaveBeenCalledTimes(1);
    });
    it("should return structured error for invalid constraint type", async () => {
      const tool = createListConstraintsTool(
        mockAdapter,
      );
      const result = (await tool.handler(
        { table: "users", type: "INVALID_TYPE" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
      expect(mockAdapter.executeReadQuery).not.toHaveBeenCalled();
    });
  });
});
