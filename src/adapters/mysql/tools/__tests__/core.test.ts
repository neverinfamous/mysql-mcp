/**
 * mysql-mcp - Core Tools Unit Tests
 *
 * Tests for core database operations with focus on tool definitions,
 * schema validation, and handler execution behavior.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { getCoreTools } from "../core/index.js";
import { DropTableSchemaBase } from "../../schemas/core/tables.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import {
  createMockMySQLAdapter,
  createMockQueryResult,
  createMockRequestContext,
} from "../../../../__tests__/mocks/index.js";

describe("getCoreTools", () => {
  let adapter: MySQLAdapter;
  let tools: ReturnType<typeof getCoreTools>;

  beforeEach(() => {
    vi.clearAllMocks();
    adapter = createMockMySQLAdapter();
    tools = getCoreTools(adapter);
  });

  it("should return 12 core tools", () => {
    expect(tools).toHaveLength(12);
  });

  it("should include all expected tool names", () => {
    const toolNames = tools.map((t) => t.name);
    expect(toolNames).toContain("mysql_read_query");
    expect(toolNames).toContain("mysql_write_query");
    expect(toolNames).toContain("mysql_list_tables");
    expect(toolNames).toContain("mysql_describe_table");
    expect(toolNames).toContain("mysql_create_table");
    expect(toolNames).toContain("mysql_drop_table");
    expect(toolNames).toContain("mysql_create_index");
    expect(toolNames).toContain("mysql_get_indexes");
  });

  it("should have core group for all tools", () => {
    for (const tool of tools) {
      expect(tool.group).toBe("core");
    }
  });

  it("should have handler functions for all tools", () => {
    for (const tool of tools) {
      expect(typeof tool.handler).toBe("function");
    }
  });

  it("should have inputSchema for all tools", () => {
    for (const tool of tools) {
      expect(tool.inputSchema).toBeDefined();
    }
  });
});

describe("Tool Annotations", () => {
  let tools: ReturnType<typeof getCoreTools>;

  beforeEach(() => {
    tools = getCoreTools(createMockMySQLAdapter());
  });

  it("mysql_read_query should be read-only", () => {
    const tool = tools.find((t) => t.name === "mysql_read_query");
      if (!tool) throw new Error('Tool not found');;
    expect(tool.annotations?.readOnlyHint).toBe(true);
  });

  it("mysql_write_query should not be read-only", () => {
    const tool = tools.find((t) => t.name === "mysql_write_query");
      if (!tool) throw new Error('Tool not found');;
    expect(tool.annotations?.readOnlyHint).toBe(false);
  });

  it("mysql_list_tables should be read-only", () => {
    const tool = tools.find((t) => t.name === "mysql_list_tables");
      if (!tool) throw new Error('Tool not found');;
    expect(tool.annotations?.readOnlyHint).toBe(true);
  });

  it("mysql_describe_table should be read-only", () => {
    const tool = tools.find((t) => t.name === "mysql_describe_table");
      if (!tool) throw new Error('Tool not found');;
    expect(tool.annotations?.readOnlyHint).toBe(true);
  });

  it("mysql_drop_table should be destructive", () => {
    const tool = tools.find((t) => t.name === "mysql_drop_table");
      if (!tool) throw new Error('Tool not found');;
    expect(tool.annotations?.destructiveHint).toBe(true);
  });

  it("mysql_get_indexes should be read-only", () => {
    const tool = tools.find((t) => t.name === "mysql_get_indexes");
      if (!tool) throw new Error('Tool not found');;
    expect(tool.annotations?.readOnlyHint).toBe(true);
  });
});

describe("Required Scopes", () => {
  let tools: ReturnType<typeof getCoreTools>;

  beforeEach(() => {
    tools = getCoreTools(createMockMySQLAdapter());
  });

  it("read_query should require read scope", () => {
    const tool = tools.find((t) => t.name === "mysql_read_query");
      if (!tool) throw new Error('Tool not found');;
    expect(tool.requiredScopes).toContain("read");
  });

  it("write_query should require write scope", () => {
    const tool = tools.find((t) => t.name === "mysql_write_query");
      if (!tool) throw new Error('Tool not found');;
    expect(tool.requiredScopes).toContain("write");
  });

  it("drop_table should require admin scope", () => {
    const tool = tools.find((t) => t.name === "mysql_drop_table");
      if (!tool) throw new Error('Tool not found');;
    expect(
      tool.requiredScopes?.some((s) => s === "write" || s === "admin"),
    ).toBe(true);
  });
});

describe("Handler Execution", () => {
  let mockAdapter: ReturnType<typeof createMockMySQLAdapter>;
  let tools: ReturnType<typeof getCoreTools>;
  let mockContext: ReturnType<typeof createMockRequestContext>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter = createMockMySQLAdapter();
    tools = getCoreTools(mockAdapter);
    mockContext = createMockRequestContext();
  });

  describe("mysql_read_query", () => {
    it("should execute read query and return result", async () => {
      const expectedResult = createMockQueryResult([{ id: 1, name: "test" }]);
      mockAdapter.executeReadQuery.mockResolvedValue(expectedResult);

      const tool = tools.find((t) => t.name === "mysql_read_query");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { query: "SELECT * FROM users" },
        mockContext,
      );

      expect(mockAdapter.executeReadQuery).toHaveBeenCalledWith(
        "SELECT * FROM users LIMIT 51",
        undefined,
        undefined,
      );
      expect(result).toBeDefined();
    });

    it("should pass parameters to executeReadQuery", async () => {
      const tool = tools.find((t) => t.name === "mysql_read_query");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler(
        { query: "SELECT * FROM users WHERE id = ?", params: [1] },
        mockContext,
      );

      expect(mockAdapter.executeReadQuery).toHaveBeenCalledWith(
        "SELECT * FROM users WHERE id = ? LIMIT 51",
        [1],
        undefined,
      );
    });

    it("should pass transactionId to executeReadQuery when provided", async () => {
      const tool = tools.find((t) => t.name === "mysql_read_query");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler(
        { query: "SELECT * FROM users", transactionId: "txn-123" },
        mockContext,
      );

      expect(mockAdapter.executeReadQuery).toHaveBeenCalledWith(
        "SELECT * FROM users LIMIT 51",
        undefined,
        "txn-123",
      );
    });

    it("should return structured error for nonexistent table", async () => {
      mockAdapter.executeReadQuery.mockRejectedValue(
        new Error("Table `${TEST_DB_NAME}.nonexistent` does not exist"),
      );

      const tool = tools.find((t) => t.name === "mysql_read_query");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { query: "SELECT * FROM nonexistent" },
        mockContext,
      );

      expect(result).toHaveProperty("success", false);
      expect((result as Record<string, unknown>).error).toContain(
        "does not exist",
      );
    });

    it("should return structured error for non-table errors in read query", async () => {
      mockAdapter.executeReadQuery.mockRejectedValue(
        new Error("Access denied"),
      );

      const tool = tools.find((t) => t.name === "mysql_read_query");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { query: "SELECT * FROM users" },
        mockContext,
      );

      expect((result as Record<string, unknown>).success).toBe(false);
      expect((result as Record<string, unknown>).error).toContain(
        "Access denied",
      );
    });
  });

  describe("mysql_write_query", () => {
    it("should execute write query and return affected rows", async () => {
      mockAdapter.executeWriteQuery.mockResolvedValue({
        rows: [],
        rowsAffected: 5,
        executionTimeMs: 10,
      });

      const tool = tools.find((t) => t.name === "mysql_write_query");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { query: "UPDATE users SET status = 1" },
        mockContext,
      );

      expect(mockAdapter.executeWriteQuery).toHaveBeenCalledWith(
        "UPDATE users SET status = 1",
        undefined,
        undefined,
      );
      expect(result).toBeDefined();
    });

    it("should pass transactionId to executeWriteQuery when provided", async () => {
      mockAdapter.executeWriteQuery.mockResolvedValue({
        rows: [],
        rowsAffected: 1,
        executionTimeMs: 5,
      });

      const tool = tools.find((t) => t.name === "mysql_write_query");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler(
        { query: "INSERT INTO users VALUES (1)", transactionId: "txn-456" },
        mockContext,
      );

      expect(mockAdapter.executeWriteQuery).toHaveBeenCalledWith(
        "INSERT INTO users VALUES (1)",
        undefined,
        "txn-456",
      );
    });

    it("should return structured error for nonexistent table", async () => {
      mockAdapter.executeWriteQuery.mockRejectedValue(
        new Error("Table `${TEST_DB_NAME}.nonexistent` does not exist"),
      );

      const tool = tools.find((t) => t.name === "mysql_write_query");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { query: "INSERT INTO nonexistent (id) VALUES (1)" },
        mockContext,
      );

      expect(result).toHaveProperty("success", false);
      expect((result as Record<string, unknown>).error).toContain(
        "does not exist",
      );
    });

    it("should return structured error for non-table errors in write query", async () => {
      mockAdapter.executeWriteQuery.mockRejectedValue(
        new Error("Access denied"),
      );

      const tool = tools.find((t) => t.name === "mysql_write_query");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { query: "INSERT INTO users VALUES (1)" },
        mockContext,
      );

      expect((result as Record<string, unknown>).success).toBe(false);
      expect((result as Record<string, unknown>).error).toContain(
        "Access denied",
      );
    });
  });

  describe("mysql_list_tables", () => {
    it("should call listTables adapter method", async () => {
      const tool = tools.find((t) => t.name === "mysql_list_tables");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler({}, mockContext);

      expect(mockAdapter.listTables).toHaveBeenCalled();
    });

    it("should return structured error for nonexistent database", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_list_tables");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({ database: "fake_db" }, mockContext);

      expect(result).toHaveProperty("success", false);
      expect((result as Record<string, unknown>).error).toContain(
        "does not exist",
      );
    });
  });

  describe("mysql_describe_table", () => {
    it("should call describeTable with table name", async () => {
      const tool = tools.find((t) => t.name === "mysql_describe_table");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler({ table: "users" }, mockContext);

      expect(mockAdapter.describeTable).toHaveBeenCalledWith("users");
    });

    it("should accept tbl and table_name aliases in inputSchema and handler", async () => {
      const tool = tools.find((t) => t.name === "mysql_describe_table");
      if (!tool) throw new Error("Tool not found");
      expect(tool.inputSchema.safeParse({ tbl: "users" }).success).toBe(true);
      expect(tool.inputSchema.safeParse({ table_name: "users" }).success).toBe(
        true,
      );

      await tool.handler({ tbl: "users" }, mockContext);
      expect(mockAdapter.describeTable).toHaveBeenCalledWith("users");

      await tool.handler({ table_name: "orders" }, mockContext);
      expect(mockAdapter.describeTable).toHaveBeenCalledWith("orders");
    });
  });

  describe("mysql_get_indexes", () => {
    it("should call getTableIndexes with table name", async () => {
      const tool = tools.find((t) => t.name === "mysql_get_indexes");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler({ table: "users" }, mockContext);

      expect(mockAdapter.getTableIndexes).toHaveBeenCalledWith("users");
    });
  });

  describe("mysql_create_table", () => {
    it("should execute CREATE TABLE with columns", async () => {
      mockAdapter.executeQuery.mockResolvedValue({ rows: [], rowsAffected: 0 });

      const tool = tools.find((t) => t.name === "mysql_create_table");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          name: "new_table",
          columns: [
            {
              name: "id",
              type: "INT",
              primaryKey: true,
              autoIncrement: true,
              nullable: false,
            },
            { name: "name", type: "VARCHAR(255)", nullable: true },
          ],
          engine: "InnoDB",
          charset: "utf8mb4",
          collate: "utf8mb4_unicode_ci",
        },
        mockContext,
      );

      expect(mockAdapter.executeQuery).toHaveBeenCalled();
      expect(result).toHaveProperty("success", true);
      expect((result as Record<string, unknown>).data).toHaveProperty("tableName", "new_table");
    });

    it("should handle column defaults correctly", async () => {
      mockAdapter.executeQuery.mockResolvedValue({ rows: [], rowsAffected: 0 });

      const tool = tools.find((t) => t.name === "mysql_create_table");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler(
        {
          name: "with_defaults",
          columns: [
            { name: "id", type: "INT", primaryKey: true },
            {
              name: "created_at",
              type: "TIMESTAMP",
              default: "CURRENT_TIMESTAMP",
            },
            { name: "status", type: "INT", default: 0 },
            { name: "label", type: "VARCHAR(50)", default: "pending" },
          ],
          engine: "InnoDB",
          charset: "utf8mb4",
          collate: "utf8mb4_unicode_ci",
        },
        mockContext,
      );

      expect(mockAdapter.executeQuery).toHaveBeenCalled();
      const sqlCall = mockAdapter.executeQuery.mock.calls[0]?.[0];
      expect(sqlCall).toContain("CURRENT_TIMESTAMP");
    });

    it("should handle IF NOT EXISTS clause", async () => {
      mockAdapter.describeTable.mockResolvedValue({ columns: [] });
      mockAdapter.executeQuery.mockResolvedValue({ rows: [], rowsAffected: 0 });

      const tool = tools.find((t) => t.name === "mysql_create_table");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler(
        {
          name: "test_table",
          columns: [{ name: "id", type: "INT", primaryKey: true }],
          engine: "InnoDB",
          charset: "utf8mb4",
          collate: "utf8mb4_unicode_ci",
          ifNotExists: true,
        },
        mockContext,
      );

      const sqlCall = mockAdapter.executeQuery.mock.calls[0]?.[0];
      expect(sqlCall).toContain("IF NOT EXISTS");
    });

    it("should handle unique columns", async () => {
      mockAdapter.executeQuery.mockResolvedValue({ rows: [], rowsAffected: 0 });

      const tool = tools.find((t) => t.name === "mysql_create_table");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler(
        {
          name: "with_unique",
          columns: [
            { name: "id", type: "INT", primaryKey: true },
            { name: "email", type: "VARCHAR(255)", unique: true },
          ],
          engine: "InnoDB",
          charset: "utf8mb4",
          collate: "utf8mb4_unicode_ci",
        },
        mockContext,
      );

      const sqlCall = mockAdapter.executeQuery.mock.calls[0]?.[0];
      expect(sqlCall).toContain("UNIQUE");
    });

    it("should handle qualified table names", async () => {
      mockAdapter.executeQuery.mockResolvedValue({ rows: [], rowsAffected: 0 });

      const tool = tools.find((t) => t.name === "mysql_create_table");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          name: "db.table",
          columns: [{ name: "id", type: "INT", primaryKey: true }],
        },
        mockContext,
      );

      // First call should be CREATE TABLE
      const sqlCall = mockAdapter.executeQuery.mock.calls[0]?.[0];
      expect(sqlCall).toContain("`db`.`table`");
      expect(result).toHaveProperty("success", true);
    });

    it("should return graceful error when table already exists", async () => {
      mockAdapter.executeQuery.mockRejectedValue(
        new Error("Table 'test_table' already exists"),
      );

      const tool = tools.find((t) => t.name === "mysql_create_table");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          name: "test_table",
          columns: [{ name: "id", type: "INT", primaryKey: true }],
        },
        mockContext,
      );

      expect(result).toHaveProperty("success", false);
      expect(result).toHaveProperty(
        "error",
        "Table 'test_table' already exists",
      );
    });

    it("should return structured error for non-existence errors in create table", async () => {
      mockAdapter.executeQuery.mockRejectedValue(new Error("Access denied"));

      const tool = tools.find((t) => t.name === "mysql_create_table");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          name: "test_table",
          columns: [{ name: "id", type: "INT", primaryKey: true }],
        },
        mockContext,
      );

      expect(result).toHaveProperty("success", false);
      expect((result as Record<string, unknown>).error).toContain(
        "Access denied",
      );
    });

    it("should return skipped indicator when ifNotExists is true and table exists", async () => {
      mockAdapter.describeTable.mockResolvedValue({
        columns: [{ name: "id", type: "int" }],
      });

      const tool = tools.find((t) => t.name === "mysql_create_table");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          name: "existing_table",
          columns: [{ name: "id", type: "INT", primaryKey: true }],
          ifNotExists: true,
        },
        mockContext,
      );

      expect(result).toHaveProperty("success", true);
      expect((result as Record<string, unknown>).data).toHaveProperty("skipped", true);
      expect((result as Record<string, unknown>).data).toHaveProperty(
        "reason",
        "Table already exists",
      );
      // Should NOT call executeQuery since it short-circuits
      expect(mockAdapter.executeQuery).not.toHaveBeenCalled();
    });
  });

  describe("mysql_drop_table", () => {
    it("should execute DROP TABLE", async () => {
      mockAdapter.executeQuery.mockResolvedValue({ rows: [], rowsAffected: 0 });

      const tool = tools.find((t) => t.name === "mysql_drop_table");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({ table: "old_table" }, mockContext);

      expect(mockAdapter.executeQuery).toHaveBeenCalled();
      const sqlCall = mockAdapter.executeQuery.mock.calls[0]?.[0];
      expect(sqlCall).toContain("DROP TABLE");
      expect(result).toHaveProperty("success", true);
    });

    it("should handle IF EXISTS clause", async () => {
      mockAdapter.executeQuery.mockResolvedValue({ rows: [], rowsAffected: 0 });

      const tool = tools.find((t) => t.name === "mysql_drop_table");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler({ table: "old_table", ifExists: true }, mockContext);

      const sqlCall = mockAdapter.executeQuery.mock.calls[0]?.[0];
      expect(sqlCall).toContain("IF EXISTS");
    });

    it("should return structured error for invalid table names", async () => {
      const tool = tools.find((t) => t.name === "mysql_drop_table");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({ table: "invalid-name" }, mockContext);

      expect(result).toHaveProperty("success", false);
      expect((result as Record<string, unknown>).error).toBe(
        "Invalid table name",
      );
    });

    it("should handle qualified table names", async () => {
      mockAdapter.executeQuery.mockResolvedValue({ rows: [], rowsAffected: 0 });
      const tool = tools.find((t) => t.name === "mysql_drop_table");
      if (!tool) throw new Error('Tool not found');;

      await tool.handler({ table: "db.table" }, mockContext);

      const sqlCall = mockAdapter.executeQuery.mock.calls[0]?.[0];
      expect(sqlCall).toContain("DROP TABLE `db`.`table`");
    });

    it("should return graceful error when table does not exist", async () => {
      mockAdapter.executeQuery.mockRejectedValue(
        new Error("Unknown table `${TEST_DB_NAME}.nonexistent`"),
      );

      const tool = tools.find((t) => t.name === "mysql_drop_table");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { table: "nonexistent", ifExists: false },
        mockContext,
      );

      expect(result).toHaveProperty("success", false);
      expect(result).toHaveProperty(
        "error",
        "Table 'nonexistent' does not exist",
      );
    });

    it("should return skipped indicator when ifExists is true and table absent", async () => {
      mockAdapter.describeTable.mockResolvedValue({ columns: [] });
      mockAdapter.executeQuery.mockResolvedValue({ rows: [], rowsAffected: 0 });

      const tool = tools.find((t) => t.name === "mysql_drop_table");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { table: "absent_table", ifExists: true },
        mockContext,
      );

      expect(result).toHaveProperty("success", true);
      expect((result as Record<string, unknown>).data).toHaveProperty("skipped", true);
      expect((result as Record<string, unknown>).data).toHaveProperty(
        "reason",
        "Table did not exist",
      );
    });

    it("should return structured error for non-existence errors in drop table", async () => {
      mockAdapter.executeQuery.mockRejectedValue(new Error("Access denied"));

      const tool = tools.find((t) => t.name === "mysql_drop_table");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { table: "some_table", ifExists: false },
        mockContext,
      );

      expect(result).toHaveProperty("success", false);
      expect((result as Record<string, unknown>).error).toContain(
        "Access denied",
      );
    });

    it("DropTableSchemaBase should accept tbl and table_name aliases for Direct MCP parity", () => {
      expect(DropTableSchemaBase.safeParse({ tbl: "users" }).success).toBe(true);
      expect(DropTableSchemaBase.safeParse({ table_name: "users" }).success).toBe(true);
    });
  });

  describe("mysql_create_index", () => {
    it("should execute CREATE INDEX", async () => {
      mockAdapter.getTableIndexes.mockResolvedValue([]);
      mockAdapter.executeQuery.mockResolvedValue({ rows: [], rowsAffected: 0 });

      const tool = tools.find((t) => t.name === "mysql_create_index");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          name: "idx_users_email",
          table: "users",
          columns: ["email"],
        },
        mockContext,
      );

      expect(mockAdapter.executeQuery).toHaveBeenCalled();
      expect(result).toHaveProperty("success", true);
      expect((result as Record<string, unknown>).data).toHaveProperty(
        "indexName",
        "idx_users_email",
      );
    });

    it("should create UNIQUE index", async () => {
      mockAdapter.getTableIndexes.mockResolvedValue([]);
      mockAdapter.executeQuery.mockResolvedValue({ rows: [], rowsAffected: 0 });

      const tool = tools.find((t) => t.name === "mysql_create_index");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler(
        {
          name: "idx_unique",
          table: "users",
          columns: ["email"],
          unique: true,
        },
        mockContext,
      );

      const sqlCall = mockAdapter.executeQuery.mock.calls[0]?.[0];
      expect(sqlCall).toContain("UNIQUE");
    });

    it("should skip if index exists and ifNotExists is true", async () => {
      mockAdapter.getTableIndexes.mockResolvedValue([
        {
          name: "idx_existing",
          columns: ["col1"],
          type: "BTREE",
          unique: false,
        },
      ]);

      const tool = tools.find((t) => t.name === "mysql_create_index");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          name: "idx_existing",
          table: "users",
          columns: ["col1"],
          ifNotExists: true,
        },
        mockContext,
      );

      expect((result as Record<string, unknown>).data).toHaveProperty("skipped", true);
      expect(mockAdapter.executeQuery).not.toHaveBeenCalled();
    });

    it("should return structured error for invalid index names", async () => {
      const tool = tools.find((t) => t.name === "mysql_create_index");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          name: "invalid-name",
          table: "users",
          columns: ["email"],
        },
        mockContext,
      );

      expect(result).toHaveProperty("success", false);
      expect((result as Record<string, unknown>).error).toBe(
        "Invalid index name",
      );
    });

    it("should return structured error for invalid table names", async () => {
      const tool = tools.find((t) => t.name === "mysql_create_index");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          name: "valid_name",
          table: "invalid-table",
          columns: ["email"],
        },
        mockContext,
      );

      expect(result).toHaveProperty("success", false);
      expect((result as Record<string, unknown>).error).toBe(
        "Invalid table name",
      );
    });

    it("should handle qualified table names", async () => {
      mockAdapter.getTableIndexes.mockResolvedValue([]);
      mockAdapter.executeQuery.mockResolvedValue({ rows: [], rowsAffected: 0 });

      const tool = tools.find((t) => t.name === "mysql_create_index");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler(
        {
          name: "idx_test",
          table: "db.table",
          columns: ["id"],
        },
        mockContext,
      );

      const sqlCall = mockAdapter.executeQuery.mock.calls[0]?.[0];
      expect(sqlCall).toContain("ON `db`.`table`");
    });

    it("should include warning when HASH type is requested", async () => {
      mockAdapter.getTableIndexes.mockResolvedValue([]);
      mockAdapter.executeQuery.mockResolvedValue({ rows: [], rowsAffected: 0 });

      const tool = tools.find((t) => t.name === "mysql_create_index");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          name: "idx_hash",
          table: "users",
          columns: ["email"],
          type: "HASH",
        },
        mockContext,
      );

      expect(result).toHaveProperty("success", true);
      expect((result as Record<string, unknown>).data).toHaveProperty("warning");
      expect(
        ((result as Record<string, unknown>).data as Record<string, unknown>).warning,
      ).toContain("MEMORY");
    });

    it("should return graceful error when duplicate index name exists", async () => {
      mockAdapter.executeQuery.mockRejectedValue(
        new Error("Duplicate key name 'idx_existing'"),
      );

      const tool = tools.find((t) => t.name === "mysql_create_index");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          name: "idx_existing",
          table: "users",
          columns: ["email"],
        },
        mockContext,
      );

      expect(result).toHaveProperty("success", false);
      expect(result).toHaveProperty(
        "error",
        "Index 'idx_existing' already exists on table 'users'",
      );
    });

    it("should return structured error when table does not exist", async () => {
      mockAdapter.executeQuery.mockRejectedValue(
        new Error("Table `${TEST_DB_NAME}.nonexistent` does not exist"),
      );

      const tool = tools.find((t) => t.name === "mysql_create_index");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          name: "idx_test",
          table: "nonexistent",
          columns: ["col1"],
        },
        mockContext,
      );

      expect(result).toHaveProperty("success", false);
      expect((result as Record<string, unknown>).error).toContain(
        "does not exist",
      );
    });

    it("should return structured error for non-index errors in create index", async () => {
      mockAdapter.executeQuery.mockRejectedValue(new Error("Access denied"));

      const tool = tools.find((t) => t.name === "mysql_create_index");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          name: "idx_test",
          table: "users",
          columns: ["email"],
        },
        mockContext,
      );

      expect(result).toHaveProperty("success", false);
      expect((result as Record<string, unknown>).error).toContain(
        "Access denied",
      );
    });

    it("should return column-specific error for invalid column names", async () => {
      mockAdapter.executeQuery.mockRejectedValue(
        new Error("Key column 'nonexistent_col' does not exist in table"),
      );

      const tool = tools.find((t) => t.name === "mysql_create_index");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          name: "idx_test",
          table: "users",
          columns: ["nonexistent_col"],
        },
        mockContext,
      );

      expect(result).toHaveProperty("success", false);
      expect((result as Record<string, unknown>).error).toContain(
        "Column 'nonexistent_col' does not exist",
      );
      // Should NOT return exists: false (table exists, column doesn't)
      expect(result).not.toHaveProperty("exists", false);
    });
  });

  describe("Missing coverage for core tools", () => {
    it("mysql_list_tables should return error if db check fails", async () => {
      mockAdapter.executeReadQuery.mockResolvedValueOnce({ rows: [] });
      const tool = tools.find((t) => t.name === "mysql_list_tables");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { database: "missing_db" },
        mockContext,
      );
      expect((result as Record<string, unknown>).success).toBe(false);
      expect((result as Record<string, unknown>).error).toContain(
        "does not exist",
      );
    });

    it("mysql_list_tables should catch unexpected errors", async () => {
      mockAdapter.listTables.mockRejectedValue(
        new Error("Unexpected list tables error"),
      );
      const tool = tools.find((t) => t.name === "mysql_list_tables");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({}, mockContext);
      expect((result as Record<string, unknown>).success).toBe(false);
      expect((result as Record<string, unknown>).error).toContain(
        "Unexpected list tables error",
      );
    });

    it("mysql_describe_table should return error if table has no columns", async () => {
      mockAdapter.describeTable.mockResolvedValueOnce({
        name: "empty",
        columns: [],
      });
      const tool = tools.find((t) => t.name === "mysql_describe_table");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({ table: "empty" }, mockContext);
      expect((result as Record<string, unknown>).success).toBe(false);
      expect((result as Record<string, unknown>).error).toContain(
        "has no columns",
      );
    });

    it("mysql_describe_table should catch unexpected errors", async () => {
      mockAdapter.describeTable.mockRejectedValue(
        new Error("Unexpected describe error"),
      );
      const tool = tools.find((t) => t.name === "mysql_describe_table");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({ table: "err" }, mockContext);
      expect((result as Record<string, unknown>).success).toBe(false);
      expect((result as Record<string, unknown>).error).toContain(
        "Unexpected describe error",
      );
    });

    it("mysql_create_table should convert boolean default to 1/0", async () => {
      mockAdapter.executeQuery.mockResolvedValue({ rows: [], rowsAffected: 0 });
      const tool = tools.find((t) => t.name === "mysql_create_table");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler(
        {
          name: "bool_table",
          columns: [{ name: "is_active", type: "BOOLEAN", default: true, primaryKey: true }],
        },
        mockContext,
      );
      const sqlCall = mockAdapter.executeQuery.mock.calls[
        mockAdapter.executeQuery.mock.calls.length - 1
      ][0];
      expect(sqlCall).toContain("DEFAULT 1");
    });

    it("mysql_create_table should format error on catch", async () => {
      mockAdapter.executeQuery.mockRejectedValue(new Error("catch me"));
      const tool = tools.find((t) => t.name === "mysql_create_table");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { name: "err_table", columns: [{ name: "id", type: "INT", primaryKey: true }] },
        mockContext,
      );
      expect((result as Record<string, unknown>).success).toBe(false);
      expect((result as Record<string, unknown>).error).toContain("catch me");
    });

    it("mysql_drop_table should return skipped if table absent and ifExists true", async () => {
      mockAdapter.describeTable.mockResolvedValueOnce({ columns: [] });
      const tool = tools.find((t) => t.name === "mysql_drop_table");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { table: "absent_table", ifExists: true },
        mockContext,
      );
      expect((result as Record<string, unknown>).success).toBe(true);
      expect((result as Record<string, unknown>).data.skipped).toBe(true);
    });

    it("mysql_drop_table should format error on unknown table", async () => {
      mockAdapter.executeQuery.mockRejectedValue(
        new Error("Unknown table 'err_table'"),
      );
      const tool = tools.find((t) => t.name === "mysql_drop_table");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({ table: "err_table" }, mockContext);
      expect((result as Record<string, unknown>).success).toBe(false);
      expect((result as Record<string, unknown>).error).toContain(
        "does not exist",
      );
    });

    it("mysql_drop_table should catch outer error", async () => {
      mockAdapter.executeQuery.mockImplementation(() => {
        throw new Error("outer");
      });
      const tool = tools.find((t) => t.name === "mysql_drop_table");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({ table: "err" }, mockContext);
      expect((result as Record<string, unknown>).success).toBe(false);
      expect((result as Record<string, unknown>).error).toContain("outer");
    });

    it("mysql_get_indexes should return error if table has no columns", async () => {
      mockAdapter.describeTable.mockResolvedValueOnce({
        name: "empty",
        columns: [],
      });
      const tool = tools.find((t) => t.name === "mysql_get_indexes");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({ table: "empty" }, mockContext);
      expect((result as Record<string, unknown>).success).toBe(false);
      expect((result as Record<string, unknown>).error).toContain(
        "does not exist",
      );
    });

    it("mysql_get_indexes should catch unexpected errors", async () => {
      mockAdapter.describeTable.mockRejectedValue(
        new Error("Unexpected index error"),
      );
      const tool = tools.find((t) => t.name === "mysql_get_indexes");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({ table: "err" }, mockContext);
      expect((result as Record<string, unknown>).success).toBe(false);
      expect((result as Record<string, unknown>).error).toContain(
        "Unexpected index error",
      );
    });

    it("mysql_create_index should return skipped if index already exists with ifNotExists", async () => {
      mockAdapter.getTableIndexes.mockResolvedValueOnce([
        {
          name: "idx_existing",
          unique: false,
          type: "BTREE",
          table: "users",
          columns: [
            { name: "id", seqInIndex: 1, collation: "A", nullable: false },
          ],
        },
      ]);
      const tool = tools.find((t) => t.name === "mysql_create_index");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          name: "idx_existing",
          table: "users",
          columns: ["id"],
          ifNotExists: true,
        },
        mockContext,
      );
      expect((result as Record<string, unknown>).success).toBe(true);
      expect((result as Record<string, unknown>).data.skipped).toBe(true);
    });

    it("mysql_create_index should return error for Key column doesnt exist", async () => {
      mockAdapter.executeQuery.mockRejectedValue(
        new Error("Key column 'nonexistent' does not exist in table"),
      );
      const tool = tools.find((t) => t.name === "mysql_create_index");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { name: "idx_users", table: "users", columns: ["nonexistent"] },
        mockContext,
      );
      expect((result as Record<string, unknown>).success).toBe(false);
      expect((result as Record<string, unknown>).error).toContain(
        "does not exist in table",
      );
    });

    it("mysql_create_index should return error for Key column doesnt exist no regex", async () => {
      mockAdapter.executeQuery.mockRejectedValue(
        new Error("Key column does not exist"),
      );
      const tool = tools.find((t) => t.name === "mysql_create_index");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { name: "idx_users", table: "users", columns: ["nonexistent"] },
        mockContext,
      );
      expect((result as Record<string, unknown>).success).toBe(false);
      expect((result as Record<string, unknown>).error).toContain(
        "Column does not exist in table",
      );
    });

    it("mysql_create_index should format random errors", async () => {
      mockAdapter.executeQuery.mockRejectedValue(
        new Error("random index error"),
      );
      const tool = tools.find((t) => t.name === "mysql_create_index");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { name: "idx_err", table: "users", columns: ["id"] },
        mockContext,
      );
      expect((result as Record<string, unknown>).success).toBe(false);
      expect((result as Record<string, unknown>).error).toContain(
        "random index error",
      );
    });

    it("mysql_create_index should catch outer errors", async () => {
      mockAdapter.executeQuery.mockImplementation(() => {
        throw new Error("outer");
      });
      const tool = tools.find((t) => t.name === "mysql_create_index");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { name: "idx_err", table: "users", columns: ["id"] },
        mockContext,
      );
      expect((result as Record<string, unknown>).success).toBe(false);
      expect((result as Record<string, unknown>).error).toContain("outer");
    });
  });

  describe("mysql_read_query streaming pagination", () => {
    it("streams all >50 rows without LIMIT 51 truncation or bogus nextCursor when progressToken is present", async () => {
      const rows = Array.from({ length: 65 }, (_, i) => ({ id: i + 1 }));
      mockAdapter.executeReadQuery.mockResolvedValue({ rows, executionTimeMs: 5 });
      const tool = tools.find((t) => t.name === "mysql_read_query");
      if (!tool) throw new Error("Tool not found");

      const result = (await tool.handler(
        { query: "SELECT * FROM users", stream: true },
        { ...mockContext, progressToken: "tok-1" },
      )) as { success: boolean; data: { streamed: boolean; rowCount: number; nextCursor?: string } };

      const executedSql = mockAdapter.executeReadQuery.mock.calls[0]?.[0] as string;
      expect(executedSql).not.toContain("LIMIT 51");
      expect(result.success).toBe(true);
      expect(result.data.streamed).toBe(true);
      expect(result.data.rowCount).toBe(65);
      expect(result.data.nextCursor).toBeUndefined();
    });

    it("applies LIMIT 51 auto-pagination when stream=true without progressToken or in Code Mode", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue({ rows: [{ id: 1 }], executionTimeMs: 2 });
      const tool = tools.find((t) => t.name === "mysql_read_query");
      if (!tool) throw new Error("Tool not found");

      await tool.handler({ query: "SELECT * FROM users", stream: true }, mockContext);
      const noTokenSql = mockAdapter.executeReadQuery.mock.calls[0]?.[0] as string;
      expect(noTokenSql).toContain("LIMIT 51");

      await tool.handler(
        { query: "SELECT * FROM users", stream: true },
        { ...mockContext, progressToken: "tok-1", isCodeMode: true },
      );
      const codeModeSql = mockAdapter.executeReadQuery.mock.calls[1]?.[0] as string;
      expect(codeModeSql).toContain("LIMIT 51");
    });
  });
});
