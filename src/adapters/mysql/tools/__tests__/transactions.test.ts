/**
 * mysql-mcp - Transaction Tools Unit Tests
 *
 * Tests for transaction tool definitions, annotations, and handler execution.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { getTransactionTools } from "../transactions.js";
import {
  createMockMySQLAdapterWithTransaction,
  createMockRequestContext } from "../../../../__tests__/mocks/index.js";

describe("getTransactionTools", () => {
  let tools: ReturnType<typeof getTransactionTools>;

  beforeEach(() => {
    vi.clearAllMocks();
    const adapter = createMockMySQLAdapterWithTransaction();
    tools = getTransactionTools(adapter);
  });

  it("should return 7 transaction tools", () => {
    expect(tools).toHaveLength(7);
  });

  it("should include all expected tool names", () => {
    const toolNames = tools.map((t) => t.name);
    expect(toolNames).toContain("mysql_transaction_begin");
    expect(toolNames).toContain("mysql_transaction_commit");
    expect(toolNames).toContain("mysql_transaction_rollback");
    expect(toolNames).toContain("mysql_transaction_savepoint");
    expect(toolNames).toContain("mysql_transaction_release");
    expect(toolNames).toContain("mysql_transaction_rollback_to");
    expect(toolNames).toContain("mysql_transaction_execute");
  });

  it("should have transactions group for all tools", () => {
    for (const tool of tools) {
      expect(tool.group).toBe("transactions");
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

describe("Transaction Tool Annotations", () => {
  let tools: ReturnType<typeof getTransactionTools>;

  beforeEach(() => {
    vi.clearAllMocks();
    const adapter = createMockMySQLAdapterWithTransaction();
    tools = getTransactionTools(adapter);
  });

  it("mysql_transaction_begin should not be read-only", () => {
    const tool = tools.find((t) => t.name === "mysql_transaction_begin");
      if (!tool) throw new Error('Tool not found');;
    expect(tool.annotations?.readOnlyHint).toBe(false);
  });

  it("mysql_transaction_commit should not be read-only", () => {
    const tool = tools.find((t) => t.name === "mysql_transaction_commit");
      if (!tool) throw new Error('Tool not found');;
    expect(tool.annotations?.readOnlyHint).toBe(false);
  });

  it("mysql_transaction_rollback should not be read-only", () => {
    const tool = tools.find((t) => t.name === "mysql_transaction_rollback");
      if (!tool) throw new Error('Tool not found');;
    expect(tool.annotations?.readOnlyHint).toBe(false);
  });

  it("all transaction tools should not be read-only", () => {
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(false);
    }
  });
});

describe("Required Scopes", () => {
  let tools: ReturnType<typeof getTransactionTools>;

  beforeEach(() => {
    vi.clearAllMocks();
    const adapter = createMockMySQLAdapterWithTransaction();
    tools = getTransactionTools(adapter);
  });

  it("all transaction tools should require write scope", () => {
    for (const tool of tools) {
      expect(tool.requiredScopes).toContain("write");
    }
  });
});

describe("Handler Execution", () => {
  let mockAdapter: ReturnType<typeof createMockMySQLAdapterWithTransaction>;
  let tools: ReturnType<typeof getTransactionTools>;
  let mockContext: ReturnType<typeof createMockRequestContext>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter = createMockMySQLAdapterWithTransaction();
    tools = getTransactionTools(mockAdapter);
    mockContext = createMockRequestContext();
  });

  describe("mysql_transaction_begin", () => {
    it("should call beginTransaction on adapter", async () => {
      const tool = tools.find((t) => t.name === "mysql_transaction_begin");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({}, mockContext);

      expect(mockAdapter.beginTransaction).toHaveBeenCalled();
      expect(result).toHaveProperty("data.transactionId");
      expect(result).toHaveProperty("data.message");
    });

    it("should pass isolation level if provided", async () => {
      const tool = tools.find((t) => t.name === "mysql_transaction_begin");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { isolationLevel: "SERIALIZABLE" },
        mockContext,
      );

      expect(mockAdapter.beginTransaction).toHaveBeenCalledWith("SERIALIZABLE");
      expect(result).toHaveProperty("data.isolationLevel", "SERIALIZABLE");
    });

    it("should use default isolation level if not provided", async () => {
      const tool = tools.find((t) => t.name === "mysql_transaction_begin");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({}, mockContext);

      expect(result).toHaveProperty(
        "data.isolationLevel",
        "REPEATABLE READ (default)",
      );
    });
  });

  describe("mysql_transaction_commit", () => {
    it("should call commitTransaction with transaction id", async () => {
      const tool = tools.find((t) => t.name === "mysql_transaction_commit");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { transactionId: "txn-123" },
        mockContext,
      );

      expect(mockAdapter.commitTransaction).toHaveBeenCalledWith("txn-123");
      expect(result).toHaveProperty("success", true);
      expect(result).toHaveProperty("data.transactionId", "txn-123");
    });

    it("should return structured error for non-existent transaction", async () => {
      (
        mockAdapter.commitTransaction as ReturnType<typeof vi.fn>
      ).mockRejectedValue(new Error("Transaction not found: gone"));

      const tool = tools.find((t) => t.name === "mysql_transaction_commit");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({ transactionId: "gone" }, mockContext);

      expect(result).toHaveProperty("success", false);
      expect(result).toHaveProperty("error");
      expect((result as { error: string }).error).toContain(
        "Transaction not found",
      );
    });
  });

  describe("mysql_transaction_rollback", () => {
    it("should call rollbackTransaction with transaction id", async () => {
      const tool = tools.find((t) => t.name === "mysql_transaction_rollback");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { transactionId: "txn-123" },
        mockContext,
      );

      expect(mockAdapter.rollbackTransaction).toHaveBeenCalledWith("txn-123");
      expect(result).toHaveProperty("success", true);
      expect(result).toHaveProperty("data.message");
    });

    it("should return structured error for non-existent transaction", async () => {
      (
        mockAdapter.rollbackTransaction as ReturnType<typeof vi.fn>
      ).mockRejectedValue(new Error("Transaction not found: gone"));

      const tool = tools.find((t) => t.name === "mysql_transaction_rollback");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({ transactionId: "gone" }, mockContext);

      expect(result).toHaveProperty("success", false);
      expect(result).toHaveProperty("error");
      expect((result as { error: string }).error).toContain(
        "Transaction not found",
      );
    });
  });

  describe("mysql_transaction_savepoint", () => {
    it("should create savepoint on connection", async () => {
      const tool = tools.find((t) => t.name === "mysql_transaction_savepoint");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          transactionId: "txn-123",
          savepoint: "sp1" },
        mockContext,
      );

      expect(mockAdapter.getTransactionConnection).toHaveBeenCalledWith(
        "txn-123",
      );
      expect(mockAdapter.mockConnection.query).toHaveBeenCalledWith(
        "SAVEPOINT `sp1`",
      );
      expect(result).toHaveProperty("success", true);
      expect(result).toHaveProperty("data.savepoint", "sp1");
    });

    it("should return structured error for invalid savepoint name", async () => {
      const tool = tools.find((t) => t.name === "mysql_transaction_savepoint");
      if (!tool) throw new Error('Tool not found');;

      const result = await tool.handler(
        {
          transactionId: "txn-123",
          savepoint: "invalid-name" },
        mockContext,
      );

      expect(result).toHaveProperty("success", false);
      expect((result as { error: string }).error).toContain("Invalid savepoint name");
    });

    it("should return structured error for non-existent transaction", async () => {
      (
        mockAdapter.getTransactionConnection as ReturnType<typeof vi.fn>
      ).mockReturnValue(undefined);

      const tool = tools.find((t) => t.name === "mysql_transaction_savepoint");
      if (!tool) throw new Error('Tool not found');;

      const result = await tool.handler(
        {
          transactionId: "nonexistent",
          savepoint: "sp1" },
        mockContext,
      );

      expect(result).toHaveProperty("success", false);
      expect((result as { error: string }).error).toContain(
        "Transaction not found",
      );
    });
  });

  describe("mysql_transaction_release", () => {
    it("should release savepoint on connection", async () => {
      const tool = tools.find((t) => t.name === "mysql_transaction_release");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          transactionId: "txn-123",
          savepoint: "sp1" },
        mockContext,
      );

      expect(mockAdapter.mockConnection.query).toHaveBeenCalledWith(
        "RELEASE SAVEPOINT `sp1`",
      );
      expect(result).toHaveProperty("success", true);
      expect(result).toHaveProperty("data.message", "Savepoint released.");
    });

    it("should return structured error for invalid savepoint name", async () => {
      const tool = tools.find((t) => t.name === "mysql_transaction_release");
      if (!tool) throw new Error('Tool not found');;

      const result = await tool.handler(
        {
          transactionId: "txn-123",
          savepoint: "123invalid" },
        mockContext,
      );

      expect(result).toHaveProperty("success", false);
      expect((result as { error: string }).error).toContain("Invalid savepoint name");
    });

    it("should return structured error for non-existent transaction", async () => {
      (
        mockAdapter.getTransactionConnection as ReturnType<typeof vi.fn>
      ).mockReturnValue(undefined);

      const tool = tools.find((t) => t.name === "mysql_transaction_release");
      if (!tool) throw new Error('Tool not found');;

      const result = await tool.handler(
        {
          transactionId: "gone",
          savepoint: "sp1" },
        mockContext,
      );

      expect(result).toHaveProperty("success", false);
      expect((result as { error: string }).error).toContain(
        "Transaction not found",
      );
    });
  });

  describe("mysql_transaction_rollback_to", () => {
    it("should rollback to savepoint on connection", async () => {
      const tool = tools.find(
        (t) => t.name === "mysql_transaction_rollback_to",
      )!;
      const result = await tool.handler(
        {
          transactionId: "txn-123",
          savepoint: "checkpoint" },
        mockContext,
      );

      expect(mockAdapter.mockConnection.query).toHaveBeenCalledWith(
        "ROLLBACK TO SAVEPOINT `checkpoint`",
      );
      expect(result).toHaveProperty("success", true);
      expect(result).toHaveProperty(
        "data.message",
        "Rolled back to savepoint.",
      );
    });

    it("should return structured error for invalid savepoint name with special chars", async () => {
      const tool = tools.find(
        (t) => t.name === "mysql_transaction_rollback_to",
      )!;

      const result = await tool.handler(
        {
          transactionId: "txn-123",
          savepoint: "DROP TABLE users; --" },
        mockContext,
      );

      expect(result).toHaveProperty("success", false);
      expect((result as { error: string }).error).toContain("Invalid savepoint name");
    });

    it("should return structured error for non-existent transaction", async () => {
      (
        mockAdapter.getTransactionConnection as ReturnType<typeof vi.fn>
      ).mockReturnValue(undefined);

      const tool = tools.find(
        (t) => t.name === "mysql_transaction_rollback_to",
      )!;

      const result = await tool.handler(
        {
          transactionId: "missing",
          savepoint: "sp1" },
        mockContext,
      );

      expect(result).toHaveProperty("success", false);
      expect((result as { error: string }).error).toContain(
        "Transaction not found",
      );
    });
  });

  describe("mysql_transaction_execute", () => {
    it("should reject empty statements array", async () => {
      const tool = tools.find((t) => t.name === "mysql_transaction_execute");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({ statements: [] }, mockContext);
      expect(result).toHaveProperty("success", false);
      expect(result).toHaveProperty("error");
      expect((result as { error: string }).error).toContain("No statements");
      expect(mockAdapter.beginTransaction).not.toHaveBeenCalled();
    });

    it("should execute multiple write statements atomically", async () => {
      // Add executeOnConnection mock
      (
        mockAdapter as { executeOnConnection?: ReturnType<typeof vi.fn> }
      ).executeOnConnection = vi.fn().mockResolvedValue({ rowsAffected: 1 });

      const tool = tools.find((t) => t.name === "mysql_transaction_execute");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          statements: [
            "INSERT INTO users VALUES (1)",
            "INSERT INTO logs VALUES (1)",
          ] },
        mockContext,
      );

      expect(mockAdapter.beginTransaction).toHaveBeenCalled();
      expect(mockAdapter.commitTransaction).toHaveBeenCalled();
      expect(result).toHaveProperty("success", true);
      expect(result).toHaveProperty("data.statementsExecuted", 2);
      expect(result).toHaveProperty("data.results");
      const results = (
        result as { data: { results: { rowsAffected?: number }[] } }
      ).data.results;
      expect(results[0]).toHaveProperty("rowsAffected", 1);
    });

    it("should return rows for SELECT statements", async () => {
      const mockRows = [
        { id: 1, name: "Alice" },
        { id: 2, name: "Bob" },
      ];
      (
        mockAdapter as { executeOnConnection?: ReturnType<typeof vi.fn> }
      ).executeOnConnection = vi
        .fn()
        .mockResolvedValueOnce({ rows: mockRows })
        .mockResolvedValueOnce({ rowsAffected: 1 });

      const tool = tools.find((t) => t.name === "mysql_transaction_execute");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          statements: ["SELECT * FROM users", "INSERT INTO logs VALUES (1)"] },
        mockContext,
      );

      expect(result).toHaveProperty("success", true);
      expect(result).toHaveProperty("data.statementsExecuted", 2);
      const results = (
        result as {
          data: {
            results: {
              rows?: Record<string, unknown>[];
              rowCount?: number;
              rowsAffected?: number;
            }[];
          };
        }
      ).data.results;
      expect(results[0]).toHaveProperty("rows", mockRows);
      expect(results[0]).toHaveProperty("rowCount", 2);
      expect(results[0]).not.toHaveProperty("rowsAffected");
      expect(results[1]).toHaveProperty("rowsAffected", 1);
      expect(results[1]).not.toHaveProperty("rows");
    });

    it("should return structured error on failure with rollback", async () => {
      (
        mockAdapter as { executeOnConnection?: ReturnType<typeof vi.fn> }
      ).executeOnConnection = vi
        .fn()
        .mockResolvedValueOnce({ rowsAffected: 1 })
        .mockRejectedValueOnce(new Error("Constraint violation"));

      const tool = tools.find((t) => t.name === "mysql_transaction_execute");
      if (!tool) throw new Error('Tool not found');;

      const result = await tool.handler(
        {
          statements: ["INSERT INTO users VALUES (1)", "INSERT INTO invalid"] },
        mockContext,
      );

      expect(mockAdapter.rollbackTransaction).toHaveBeenCalled();
      expect(result).toHaveProperty("success", false);
      expect((result as { rolledBack: boolean }).rolledBack).toBe(true);
      expect((result as { error: string }).error).toContain(
        "Transaction failed and was rolled back",
      );
    });

    it("should pass isolation level to beginTransaction", async () => {
      (
        mockAdapter as { executeOnConnection?: ReturnType<typeof vi.fn> }
      ).executeOnConnection = vi.fn().mockResolvedValue({ rowsAffected: 1 });

      const tool = tools.find((t) => t.name === "mysql_transaction_execute");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler(
        {
          statements: ["SELECT 1"],
          isolationLevel: "READ COMMITTED" },
        mockContext,
      );

      expect(mockAdapter.beginTransaction).toHaveBeenCalledWith(
        "READ COMMITTED",
      );
    });

    it("should reject mixed invalid elements in statements without partial execution", async () => {
      const tool = tools.find((t) => t.name === "mysql_transaction_execute");
      if (!tool) throw new Error("Tool not found");

      const badNum = await tool.handler(
        { statements: ["SELECT 1", 123] },
        mockContext,
      );
      expect(badNum).toMatchObject({ success: false });
      expect(mockAdapter.beginTransaction).not.toHaveBeenCalled();

      const badBlank = await tool.handler(
        { statements: ["SELECT 1", "   "] },
        mockContext,
      );
      expect(badBlank).toMatchObject({ success: false });
      expect(mockAdapter.beginTransaction).not.toHaveBeenCalled();
    });

    it("should include canonical EXECUTION_ERROR category while preserving rolledBack", async () => {
      (
        mockAdapter as { executeOnConnection?: ReturnType<typeof vi.fn> }
      ).executeOnConnection = vi
        .fn()
        .mockRejectedValueOnce(new Error("Deadlock"));

      const tool = tools.find((t) => t.name === "mysql_transaction_execute");
      if (!tool) throw new Error("Tool not found");

      const result = await tool.handler(
        { statements: ["SELECT 1"] },
        mockContext,
      );
      expect(result).toMatchObject({
        success: false,
        code: "EXECUTION_ERROR",
        category: "query",
        rolledBack: true,
      });
    });
  });
});
