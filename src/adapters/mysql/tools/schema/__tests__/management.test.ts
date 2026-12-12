import { describe, it, expect, beforeEach } from "vitest";
import {
  createListSchemasTool,
  createCreateSchemaTool,
  createDropSchemaTool } from "../management.js";
import {
  createMockMySQLAdapter,
  createMockRequestContext,
  createMockQueryResult } from "../../../../../__tests__/mocks/index.js";
import { setupSchemaTest } from "./setup.js";

describe("Schema Management Tools", () => {
  let mockAdapter: ReturnType<typeof createMockMySQLAdapter>;
  let mockContext: ReturnType<typeof createMockRequestContext>;

  beforeEach(() => {
    ({ mockAdapter, mockContext } = setupSchemaTest());
  });

  describe("mysql_list_schemas", () => {
    it("should list and filter schemas", async () => {
      const tool = createListSchemasTool(
        mockAdapter,
      );

      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([
          { name: "db1", charset: "utf8", collation: "utf8_bin" },
          { name: "db2", charset: "utf8mb4", collation: "utf8mb4_unicode_ci" },
        ]),
      );

      const result = await tool.handler({ pattern: "db%" }, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalledWith(
        expect.stringContaining("LIKE ?"),
        ["db%"],
      );
      expect(result).toHaveProperty("data.schemas");
      expect(result).toHaveProperty("data.count", 2);
    });

    it("should list all schemas if no pattern provided", async () => {
      const tool = createListSchemasTool(
        mockAdapter,
      );
      mockAdapter.executeReadQuery.mockResolvedValue(createMockQueryResult([]));

      await tool.handler({}, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalledWith(
        expect.not.stringContaining("LIKE ?"),
        [],
      );
    });
  });

  describe("mysql_create_schema", () => {
    it("should create schema with default settings", async () => {
      const tool = createCreateSchemaTool(
        mockAdapter,
      );
      // CREATE DATABASE succeeds (no SCHEMATA pre-check when ifNotExists is false)
      mockAdapter.executeQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const result = await tool.handler({ name: "new_db" }, mockContext);

      expect(mockAdapter.executeQuery).toHaveBeenCalledTimes(1);
      const sql = mockAdapter.executeQuery.mock.calls[0][0];
      expect(sql).toContain("CREATE DATABASE `new_db`");
      expect(sql).not.toContain("IF NOT EXISTS");
      expect(sql).toContain("utf8mb4"); // defaults
      expect(result).toHaveProperty("success", true);
    });

    it("should return structured error for invalid schema names", async () => {
      const tool = createCreateSchemaTool(
        mockAdapter,
      );
      const result = (await tool.handler(
        { name: "invalid-name" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid schema name");
    });

    it("should return structured error for invalid charset", async () => {
      const tool = createCreateSchemaTool(
        mockAdapter,
      );
      const result = (await tool.handler(
        { name: "valid_db", charset: "bad; DROP DATABASE" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid charset");
    });

    it("should return structured error for invalid collation", async () => {
      const tool = createCreateSchemaTool(
        mockAdapter,
      );
      const result = (await tool.handler(
        { name: "valid_db", collation: "bad; DROP DATABASE" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid collation");
    });

    it("should use custom charset and collation", async () => {
      const tool = createCreateSchemaTool(
        mockAdapter,
      );
      // Pre-check returns empty, CREATE returns empty
      mockAdapter.executeQuery.mockResolvedValue(createMockQueryResult([]));

      await tool.handler(
        {
          name: "custom_db",
          charset: "latin1",
          collation: "latin1_swedish_ci",
          ifNotExists: false },
        mockContext,
      );

      expect(mockAdapter.executeQuery).toHaveBeenCalledTimes(1);
      const sql = mockAdapter.executeQuery.mock.calls[0][0];
      expect(sql).toContain("CREATE DATABASE `custom_db`"); // no IF NOT EXISTS
      expect(sql).toContain("latin1");
      expect(sql).toContain("latin1_swedish_ci");
    });

    it("should return success false when schema already exists", async () => {
      const tool = createCreateSchemaTool(
        mockAdapter,
      );
      mockAdapter.executeQuery.mockRejectedValueOnce(
        new Error("Can't create database 'existing_db'; database exists"),
      );

      const result = (await tool.handler(
        { name: "existing_db", ifNotExists: false },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("already exists");
    });

    it("should return structured error when schema already exists with ifNotExists", async () => {
      const tool = createCreateSchemaTool(
        mockAdapter,
      );
      // Pre-check finds existing schema
      mockAdapter.executeQuery.mockResolvedValueOnce(
        createMockQueryResult([{ SCHEMA_NAME: "existing_db" }]),
      );

      const result = (await tool.handler(
        { name: "existing_db", ifNotExists: true },
        mockContext,
      )) as {
        success: boolean;
        data?: {
          skipped?: boolean;
          reason?: string;
        };
      };

      expect(result.success).toBe(true);
      expect(result.data?.skipped).toBe(true);
      expect(result.data?.reason).toBe("Schema already exists");
      // Only the pre-check query should have been called
      expect(mockAdapter.executeQuery).toHaveBeenCalledTimes(1);
    });
  });

  describe("mysql_drop_schema", () => {
    it("should drop schema without IF EXISTS by default", async () => {
      const tool = createDropSchemaTool(mockAdapter);
      // DROP DATABASE succeeds (no SCHEMATA pre-check when ifExists is false)
      mockAdapter.executeQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const result = await tool.handler({ name: "old_db" }, mockContext);

      expect(mockAdapter.executeQuery).toHaveBeenCalledTimes(1);
      const sql = mockAdapter.executeQuery.mock.calls[0][0];
      expect(sql).toBe("DROP DATABASE `old_db`");
      expect(result).toHaveProperty("success", true);
    });

    it("should return structured error for system schemas", async () => {
      const tool = createDropSchemaTool(mockAdapter);

      for (const name of [
        "mysql",
        "information_schema",
        "performance_schema",
        "sys",
      ]) {
        const result = (await tool.handler({ name }, mockContext)) as {
          success: boolean;
          error: string;
        };
        expect(result.success).toBe(false);
        expect(result.error).toContain("Cannot drop system schema");
      }
    });

    it("should return structured error for invalid schema names", async () => {
      const tool = createDropSchemaTool(mockAdapter);
      const result = (await tool.handler(
        { name: "invalid-db" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid schema name");
    });

    it("should drop schema without IF EXISTS if requested", async () => {
      const tool = createDropSchemaTool(mockAdapter);
      mockAdapter.executeQuery.mockResolvedValue(
        createMockQueryResult([{ SCHEMA_NAME: "db" }]),
      );

      await tool.handler({ name: "db", ifExists: false }, mockContext);

      expect(mockAdapter.executeQuery).toHaveBeenCalledTimes(1);
      const sql = mockAdapter.executeQuery.mock.calls[0][0];
      expect(sql).toBe("DROP DATABASE `db`");
    });

    it("should return success false when schema does not exist", async () => {
      const tool = createDropSchemaTool(mockAdapter);
      mockAdapter.executeQuery.mockRejectedValueOnce(
        new Error("Can't drop database 'gone_db'; database does not exist"),
      );

      const result = (await tool.handler(
        { name: "gone_db", ifExists: false },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("does not exist");
    });

    it("should return structured error when schema does not exist with ifExists", async () => {
      const tool = createDropSchemaTool(mockAdapter);
      // Pre-check finds no schema
      mockAdapter.executeQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const result = (await tool.handler(
        { name: "gone_db", ifExists: true },
        mockContext,
      )) as {
        success: boolean;
        data?: {
          skipped?: boolean;
          reason?: string;
        };
      };

      expect(result.success).toBe(true);
      expect(result.data?.skipped).toBe(true);
      expect(result.data?.reason).toBe("Schema did not exist");

      expect(mockAdapter.executeQuery).toHaveBeenCalledTimes(1);
    });
  });

  describe("mysql_create_schema healing hints", () => {
    it("recommends mysql_create_table when table or columns are passed", async () => {
      const tool = createCreateSchemaTool(mockAdapter);
      const resTable = (await tool.handler(
        { name: "db1", table: "t1" },
        mockContext,
      )) as { success: boolean; error?: string };
      expect(resTable.success).toBe(false);
      expect(resTable.error).toContain("mysql_create_table");

      const resCols = (await tool.handler(
        { name: "db1", columns: [{ name: "id" }] },
        mockContext,
      )) as { success: boolean; error?: string };
      expect(resCols.success).toBe(false);
      expect(resCols.error).toContain("mysql_create_table");

      const resTableOnly = (await tool.handler(
        { table: "t1" },
        mockContext,
      )) as { success: boolean; error?: string };
      expect(resTableOnly.success).toBe(false);
      expect(resTableOnly.error).toContain("mysql_create_table");

      const resColsOnly = (await tool.handler(
        { columns: [{ name: "id" }] },
        mockContext,
      )) as { success: boolean; error?: string };
      expect(resColsOnly.success).toBe(false);
      expect(resColsOnly.error).toContain("mysql_create_table");
    });
  });
});
