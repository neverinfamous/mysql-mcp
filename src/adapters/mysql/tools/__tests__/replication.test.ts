/**
 * mysql-mcp - Replication Tools Unit Tests
 *
 * Tests for replication and partitioning tool definitions and handler execution.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { getReplicationTools } from "../replication.js";
import { getPartitioningTools } from "../partitioning.js";
import {
  createMockMySQLAdapter,
  createMockRequestContext,
  createMockQueryResult } from "../../../../__tests__/mocks/index.js";

describe("getReplicationTools", () => {
  let tools: ReturnType<typeof getReplicationTools>;

  beforeEach(() => {
    vi.clearAllMocks();
    tools = getReplicationTools(
      createMockMySQLAdapter(),
    );
  });

  it("should return 5 replication tools", () => {
    expect(tools).toHaveLength(5);
  });

  it("should have replication group for all tools", () => {
    for (const tool of tools) {
      expect(tool.group).toBe("replication");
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

  it("should include expected tool names", () => {
    const names = tools.map((t) => t.name);
    expect(names).toContain("mysql_master_status");
    expect(names).toContain("mysql_slave_status");
    expect(names).toContain("mysql_binlog_events");
    expect(names).toContain("mysql_gtid_status");
    expect(names).toContain("mysql_replication_lag");
  });
});

describe("getPartitioningTools", () => {
  let tools: ReturnType<typeof getPartitioningTools>;

  beforeEach(() => {
    vi.clearAllMocks();
    tools = getPartitioningTools(
      createMockMySQLAdapter(),
    );
  });

  it("should return 4 partitioning tools", () => {
    expect(tools).toHaveLength(4);
  });

  it("should have partitioning group for all tools", () => {
    for (const tool of tools) {
      expect(tool.group).toBe("partitioning");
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

  it("should include expected tool names", () => {
    const names = tools.map((t) => t.name);
    expect(names).toContain("mysql_partition_info");
    expect(names).toContain("mysql_add_partition");
    expect(names).toContain("mysql_drop_partition");
    expect(names).toContain("mysql_reorganize_partition");
  });
});

describe("Replication Handler Execution", () => {
  let mockAdapter: ReturnType<typeof createMockMySQLAdapter>;
  let tools: ReturnType<typeof getReplicationTools>;
  let mockContext: ReturnType<typeof createMockRequestContext>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter = createMockMySQLAdapter();
    tools = getReplicationTools(mockAdapter);
    mockContext = createMockRequestContext();
  });

  describe("mysql_master_status", () => {
    it("should query master status", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([{ File: "mysql-bin.000001", Position: 12345 }]),
      );

      const tool = tools.find((t) => t.name === "mysql_master_status");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({}, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalled();
      expect(result).toBeDefined();
    });
  });

  describe("mysql_slave_status", () => {
    it("should query replica status", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([
          { Replica_IO_Running: "Yes", Replica_SQL_Running: "Yes" },
        ]),
      );

      const tool = tools.find((t) => t.name === "mysql_slave_status");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({}, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalled();
      expect(result).toBeDefined();
    });
  });

  describe("mysql_binlog_events", () => {
    it("should query binlog events with explicit logFile", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([
          { Log_name: "mysql-bin.000001", Event_type: "Query" },
        ]),
      );

      const tool = tools.find((t) => t.name === "mysql_binlog_events");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler({ logFile: "mysql-bin.000001" }, mockContext);

      // With explicit logFile, no master status query needed
      const call = mockAdapter.executeReadQuery.mock.calls[0][0];
      expect(call).toContain("BINLOG EVENTS");
      expect(call).toContain("IN 'mysql-bin.000001'");
    });

    it("should limit events", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_binlog_events");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler(
        { logFile: "mysql-bin.000001", limit: 10 },
        mockContext,
      );

      const call = mockAdapter.executeReadQuery.mock.calls[0][0];
      expect(call).toContain("LIMIT 10");
    });

    it("should auto-resolve current binlog file when logFile is omitted", async () => {
      // First call: SHOW BINARY LOG STATUS, second call: SHOW BINLOG EVENTS
      mockAdapter.executeReadQuery
        .mockResolvedValueOnce(
          createMockQueryResult([{ File: "mysql-bin.000010", Position: 154 }]),
        )
        .mockResolvedValueOnce(
          createMockQueryResult([
            { Log_name: "mysql-bin.000010", Event_type: "Query" },
          ]),
        );

      const tool = tools.find((t) => t.name === "mysql_binlog_events");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler({}, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalledTimes(2);
      const binlogCall = mockAdapter.executeReadQuery.mock.calls[1][0];
      expect(binlogCall).toContain("IN 'mysql-bin.000010'");
    });
  });

  describe("mysql_gtid_status", () => {
    it("should query GTID status", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([
          { Variable_name: "gtid_executed", Value: "uuid:1-100" },
        ]),
      );

      const tool = tools.find((t) => t.name === "mysql_gtid_status");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({}, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalled();
      expect(result).toBeDefined();
    });

    it("should return structured error on query failure", async () => {
      mockAdapter.executeReadQuery.mockRejectedValue(
        new Error("GTID not supported"),
      );

      const tool = tools.find((t) => t.name === "mysql_gtid_status");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler({}, mockContext)) as {
        success: boolean;
        error: string;
      };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Failed to retrieve GTID status");
    });
  });

  describe("mysql_replication_lag", () => {
    it("should calculate replication lag", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([{ Seconds_Behind_Master: 5 }]),
      );

      const tool = tools.find((t) => t.name === "mysql_replication_lag");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({}, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalled();
      expect(result).toBeDefined();
    });

    it("should use channel if provided", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([{ Seconds_Behind_Master: 5 }]),
      );

      const tool = tools.find((t) => t.name === "mysql_replication_lag");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({ channel: "replica1" }, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalled();
      const call = mockAdapter.executeReadQuery.mock.calls[0][0];
      expect(call).toContain("FOR CHANNEL 'replica1'");
      expect(result).toBeDefined();
    });
  });
});

describe("Partitioning Handler Execution", () => {
  let mockAdapter: ReturnType<typeof createMockMySQLAdapter>;
  let tools: ReturnType<typeof getPartitioningTools>;
  let mockContext: ReturnType<typeof createMockRequestContext>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter = createMockMySQLAdapter();
    tools = getPartitioningTools(mockAdapter);
    mockContext = createMockRequestContext();
  });

  describe("mysql_partition_info", () => {
    it("should query partition info", async () => {
      // First call: existence check, second call: partition query
      mockAdapter.executeReadQuery
        .mockResolvedValueOnce(createMockQueryResult([{ TABLE_NAME: "logs" }]))
        .mockResolvedValueOnce(
          createMockQueryResult([
            {
              PARTITION_NAME: "p0",
              TABLE_ROWS: 1000,
              PARTITION_METHOD: "RANGE" },
          ]),
        );

      const tool = tools.find((t) => t.name === "mysql_partition_info");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler({ table: "logs" }, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalledTimes(2);
      const call = mockAdapter.executeReadQuery.mock.calls[1][0];
      expect(call).toContain("PARTITIONS");
    });

    it("should detect non-partitioned table", async () => {
      mockAdapter.executeReadQuery
        .mockResolvedValueOnce(createMockQueryResult([{ TABLE_NAME: "users" }]))
        .mockResolvedValueOnce(
          createMockQueryResult([{ PARTITION_NAME: null, TABLE_ROWS: 1000 }]),
        );

      const tool = tools.find((t) => t.name === "mysql_partition_info");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler({ table: "users" }, mockContext)) as {
        success: boolean;
        data: { partitioned: boolean };
      };

      expect(result.success).toBe(true);
      expect(result.data.partitioned).toBe(false);
    });

    it("should detect partitioned table with method and expression", async () => {
      mockAdapter.executeReadQuery
        .mockResolvedValueOnce(createMockQueryResult([{ TABLE_NAME: "logs" }]))
        .mockResolvedValueOnce(
          createMockQueryResult([
            {
              PARTITION_NAME: "p0",
              PARTITION_METHOD: "RANGE",
              PARTITION_EXPRESSION: "TO_DAYS(created_at)" },
          ]),
        );

      const tool = tools.find((t) => t.name === "mysql_partition_info");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler({ table: "logs" }, mockContext)) as {
        data: {
          partitioned: boolean;
          method: string;
        };
      };

      expect(result.data.partitioned).toBe(true);
      expect(result.data.method).toBe("RANGE");
    });
  });

  describe("mysql_add_partition", () => {
    it("should add a RANGE partition", async () => {
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ TABLE_NAME: "logs" }]),
      );
      mockAdapter.executeQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_add_partition");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          table: "logs",
          partitionName: "p2024",
          partitionType: "RANGE",
          value: "2024" },
        mockContext,
      );

      expect(mockAdapter.executeQuery).toHaveBeenCalledTimes(1);
      const call = mockAdapter.executeQuery.mock.calls[0][0];
      expect(call).toContain("ADD PARTITION");
      expect(call).toContain("VALUES LESS THAN");
      expect(result).toHaveProperty("success", true);
    });

    it("should add a LIST partition", async () => {
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ TABLE_NAME: "regions" }]),
      );
      mockAdapter.executeQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_add_partition");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler(
        {
          table: "regions",
          partitionName: "p_east",
          partitionType: "LIST",
          value: "'NY', 'NJ', 'PA'" },
        mockContext,
      );

      const call = mockAdapter.executeQuery.mock.calls[0][0];
      expect(call).toContain("VALUES IN");
    });

    it("should add HASH partitions", async () => {
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ TABLE_NAME: "data" }]),
      );
      mockAdapter.executeQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_add_partition");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler(
        {
          table: "data",
          partitionName: "hash_p",
          partitionType: "HASH",
          value: "4" },
        mockContext,
      );

      const call = mockAdapter.executeQuery.mock.calls[0][0];
      expect(call).toContain("PARTITIONS 4");
    });

    it("should add KEY partitions", async () => {
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ TABLE_NAME: "data" }]),
      );
      mockAdapter.executeQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_add_partition");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler(
        {
          table: "data",
          partitionName: "key_p",
          partitionType: "KEY",
          value: "8" },
        mockContext,
      );

      const call = mockAdapter.executeQuery.mock.calls[0][0];
      expect(call).toContain("PARTITIONS 8");
    });
  });

  describe("mysql_drop_partition", () => {
    it("should drop a partition", async () => {
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ TABLE_NAME: "logs" }]),
      );
      mockAdapter.executeQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_drop_partition");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          table: "logs",
          partitionName: "p2020" },
        mockContext,
      );

      expect(mockAdapter.executeQuery).toHaveBeenCalledTimes(1);
      const call = mockAdapter.executeQuery.mock.calls[0][0];
      expect(call).toContain("DROP PARTITION");
      expect(result).toHaveProperty("success", true);
    });
  });

  describe("mysql_reorganize_partition", () => {
    it("should reorganize partitions", async () => {
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ TABLE_NAME: "logs" }]),
      );
      mockAdapter.executeQuery.mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_reorganize_partition");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          table: "logs",
          fromPartitions: ["p2023"],
          partitionType: "RANGE",
          toPartitions: [
            { name: "p2023_h1", value: "202307" },
            { name: "p2023_h2", value: "202401" },
          ] },
        mockContext,
      );

      expect(mockAdapter.executeQuery).toHaveBeenCalledTimes(1);
      const call = mockAdapter.executeQuery.mock.calls[0][0];
      expect(call).toContain("REORGANIZE PARTITION");
      expect(result).toHaveProperty("success", true);
    });

    it("should return structured error for non-partitioned table", async () => {
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ TABLE_NAME: "users" }]),
      );
      mockAdapter.executeQuery.mockRejectedValueOnce(
        new Error(
          "Partition management on a not partitioned table is not possible",
        ),
      );

      const tool = tools.find((t) => t.name === "mysql_reorganize_partition");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "users",
          fromPartitions: ["p1"],
          partitionType: "RANGE",
          toPartitions: [{ name: "p1a", value: "50" }] },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("not partitioned");
    });

    it("should return structured error for nonexistent partition", async () => {
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ TABLE_NAME: "logs" }]),
      );
      mockAdapter.executeQuery.mockRejectedValueOnce(
        new Error("Error in list of partitions to REORGANIZE"),
      );

      const tool = tools.find((t) => t.name === "mysql_reorganize_partition");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "logs",
          fromPartitions: ["nonexistent"],
          partitionType: "RANGE",
          toPartitions: [{ name: "p_new", value: "2030" }] },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("do not exist");
    });

    it("should return structured error for unsupported partition type (HASH)", async () => {
      const tool = tools.find((t) => t.name === "mysql_reorganize_partition");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "data",
          fromPartitions: ["p1"],
          partitionType: "HASH",
          toPartitions: [{ name: "p1a", value: "50" }] },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Validation error");
      expect(result.error).toContain("Invalid option: expected");
      // Should NOT have called executeQuery — error caught at validation
      expect(mockAdapter.executeReadQuery).not.toHaveBeenCalled();
    });
  });

  describe("Partitioning P154 existence checks", () => {
    it("should return exists: false for nonexistent table in add_partition", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_add_partition");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "nonexistent",
          partitionName: "p1",
          partitionType: "RANGE",
          value: "100" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("does not exist");
    });

    it("should return exists: false for nonexistent table in drop_partition", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_drop_partition");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        { table: "nonexistent", partitionName: "p1" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("does not exist");
    });

    it("should return exists: false for nonexistent table in reorganize_partition", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_reorganize_partition");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "nonexistent",
          fromPartitions: ["p1"],
          partitionType: "RANGE",
          toPartitions: [{ name: "p1a", value: "50" }] },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("does not exist");
    });
  });

  describe("mysql_partition_info existence check", () => {
    it("should return exists: false for nonexistent table", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_partition_info");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        { table: "nonexistent" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("does not exist");
    });
  });

  describe("mysql_add_partition error handling", () => {
    it("should return structured error for non-partitioned table", async () => {
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ TABLE_NAME: "users" }]),
      );
      mockAdapter.executeQuery.mockRejectedValueOnce(
        new Error(
          "Partition management on a not partitioned table is not possible",
        ),
      );

      const tool = tools.find((t) => t.name === "mysql_add_partition");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "users",
          partitionName: "p1",
          partitionType: "RANGE",
          value: "100" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("not partitioned");
    });

    it("should return structured error for MAXVALUE conflict", async () => {
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ TABLE_NAME: "logs" }]),
      );
      mockAdapter.executeQuery.mockRejectedValueOnce(
        new Error("MAXVALUE can only be used in last partition definition"),
      );

      const tool = tools.find((t) => t.name === "mysql_add_partition");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "logs",
          partitionName: "p2025",
          partitionType: "RANGE",
          value: "2026" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("MAXVALUE");
      expect(result.error).toContain("mysql_reorganize_partition");
    });

    it("should return structured error for duplicate partition values", async () => {
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ TABLE_NAME: "regions" }]),
      );
      mockAdapter.executeQuery.mockRejectedValueOnce(
        new Error(
          "Multiple definition of same constant in list partitioning",
        ),
      );

      const tool = tools.find((t) => t.name === "mysql_add_partition");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "regions",
          partitionName: "p_dup",
          partitionType: "LIST",
          value: "'east'" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("already exist");
    });
  });

  describe("mysql_drop_partition error handling", () => {
    it("should return structured error for non-partitioned table", async () => {
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ TABLE_NAME: "users" }]),
      );
      mockAdapter.executeQuery.mockRejectedValueOnce(
        new Error(
          "Partition management on a not partitioned table is not possible",
        ),
      );

      const tool = tools.find((t) => t.name === "mysql_drop_partition");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        { table: "users", partitionName: "p1" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("not partitioned");
    });

    it("should return structured error for nonexistent partition", async () => {
      mockAdapter.executeReadQuery.mockResolvedValueOnce(
        createMockQueryResult([{ TABLE_NAME: "logs" }]),
      );
      mockAdapter.executeQuery.mockRejectedValueOnce(
        new Error("Error in list of partitions to DROP"),
      );

      const tool = tools.find((t) => t.name === "mysql_drop_partition");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        { table: "logs", partitionName: "nonexistent" },
        mockContext,
      )) as {
        success: boolean;
        error: string;
      };

      expect(result.success).toBe(false);
      expect(result.error).toContain("does not exist");
    });
  });
});

describe("Replication Fallback Handling", () => {
  let mockAdapter: ReturnType<typeof createMockMySQLAdapter>;
  let tools: ReturnType<typeof getReplicationTools>;
  let mockContext: ReturnType<typeof createMockRequestContext>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter = createMockMySQLAdapter();
    tools = getReplicationTools(mockAdapter);
    mockContext = createMockRequestContext();
  });

  describe("mysql_master_status fallback", () => {
    it("should fallback to SHOW MASTER STATUS on error", async () => {
      // First call fails (new syntax), second succeeds (old syntax)
      mockAdapter.executeReadQuery
        .mockRejectedValueOnce(new Error("You have an error in your SQL syntax"))
        .mockResolvedValueOnce(
          createMockQueryResult([{ File: "mysql-bin.000001" }]),
        );

      const tool = tools.find((t) => t.name === "mysql_master_status");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({}, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalledTimes(2);
      expect((result as Record<string, unknown>).data).toHaveProperty("status");
    });

    it("should return structured error when binary logging is disabled", async () => {
      mockAdapter.executeReadQuery
        .mockRejectedValueOnce(new Error("You have an error in your SQL syntax"))
        .mockRejectedValueOnce(new Error("Binary logging not enabled"));

      const tool = tools.find((t) => t.name === "mysql_master_status");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler({}, mockContext)) as {
        success: boolean;
        error: string;
      };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Binary logging");
    });
  });

  describe("mysql_slave_status fallback", () => {
    it("should fallback to SHOW SLAVE STATUS on error", async () => {
      mockAdapter.executeReadQuery
        .mockRejectedValueOnce(new Error("You have an error in your SQL syntax"))
        .mockResolvedValueOnce(
          createMockQueryResult([{ Slave_IO_Running: "Yes" }]),
        );

      const tool = tools.find((t) => t.name === "mysql_slave_status");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({}, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalledTimes(2);
      expect((result as Record<string, unknown>).data).toHaveProperty("status");
    });

    it("should return message when not configured as replica", async () => {
      mockAdapter.executeReadQuery
        .mockRejectedValueOnce(new Error("You have an error in your SQL syntax"))
        .mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_slave_status");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler({}, mockContext)) as {
        success: boolean;
        data: { configured: boolean };
      };

      expect(result.success).toBe(true);
      expect(result.data.configured).toBe(false);
    });
  });

  describe("mysql_binlog_events options", () => {
    it("should include log file when specified", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_binlog_events");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler({ logFile: "mysql-bin.000005" }, mockContext);

      // With explicit logFile, first call is the binlog query itself
      const call = mockAdapter.executeReadQuery.mock.calls[0][0];
      expect(call).toContain("IN 'mysql-bin.000005'");
    });

    it("should include position when specified", async () => {
      // First call: master status (logFile not provided), second: binlog events
      mockAdapter.executeReadQuery
        .mockResolvedValueOnce(
          createMockQueryResult([{ File: "mysql-bin.000001", Position: 4 }]),
        )
        .mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_binlog_events");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler({ position: 12345 }, mockContext);

      // Second call is the actual SHOW BINLOG EVENTS query
      const call = mockAdapter.executeReadQuery.mock.calls[1][0];
      expect(call).toContain("FROM 12345");
    });

    it("should return graceful error for nonexistent binlog file", async () => {
      mockAdapter.executeReadQuery.mockRejectedValue(
        new Error("Could not find target log"),
      );

      const tool = tools.find((t) => t.name === "mysql_binlog_events");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        { logFile: "nonexistent.000001" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("not found");
    });

    it("should return graceful error for generic binlog query failure", async () => {
      // All calls fail (master status and binlog events)
      mockAdapter.executeReadQuery.mockRejectedValue(
        new Error("Binary logging not enabled"),
      );

      const tool = tools.find((t) => t.name === "mysql_binlog_events");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler({}, mockContext)) as {
        success: boolean;
        error: string;
      };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Failed to read binlog events");
    });
  });

  describe("mysql_binlog_events limit:0 guard", () => {
    it("should return empty events for limit: 0 without querying MySQL", async () => {
      const tool = tools.find((t) => t.name === "mysql_binlog_events");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        { logFile: "mysql-bin.000001", limit: 0 },
        mockContext,
      )) as { success: boolean; data: { events: unknown[] } };

      expect(result.success).toBe(true);
      expect(result.data.events).toEqual([]);
      // Should NOT have called executeQuery — guard returns before any SQL
      expect(mockAdapter.executeReadQuery).not.toHaveBeenCalled();
    });

    it("should return structured error for negative limit", async () => {
      const tool = tools.find((t) => t.name === "mysql_binlog_events");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        { logFile: "mysql-bin.000001", limit: -1 },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
      // Should NOT have called executeQuery — Zod rejects before any SQL
      expect(mockAdapter.executeReadQuery).not.toHaveBeenCalled();
    });
  });

  describe("mysql_replication_lag fallback", () => {
    it("should return lag from replica status", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([
          {
            Seconds_Behind_Source: 5,
            Replica_IO_Running: "Yes",
            Replica_SQL_Running: "Yes",
            Last_Error: "" },
        ]),
      );

      const tool = tools.find((t) => t.name === "mysql_replication_lag");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler({}, mockContext)) as {
        data: { lagSeconds: number };
      };

      expect(result.data.lagSeconds).toBe(5);
    });

    it("should fallback to SHOW SLAVE STATUS on error", async () => {
      mockAdapter.executeReadQuery
        .mockRejectedValueOnce(new Error("You have an error in your SQL syntax"))
        .mockResolvedValueOnce(
          createMockQueryResult([
            {
              Seconds_Behind_Master: 10,
              Slave_IO_Running: "Yes",
              Slave_SQL_Running: "Yes",
              Last_Error: "" },
          ]),
        );

      const tool = tools.find((t) => t.name === "mysql_replication_lag");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler({}, mockContext)) as {
        data: { lagSeconds: number };
      };

      expect(result.data.lagSeconds).toBe(10);
    });

    it("should return message when not a replica after both fail", async () => {
      mockAdapter.executeReadQuery
        .mockRejectedValueOnce(new Error("You have an error in your SQL syntax"))
        .mockRejectedValueOnce(new Error("Not configured"));

      const tool = tools.find((t) => t.name === "mysql_replication_lag");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler({}, mockContext)) as {
        success: boolean;
        error: string;
      };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Failed to retrieve slave status");
    });

    it("should return message when replica status returns empty", async () => {
      // Empty result means it's not configured as a replica
      mockAdapter.executeReadQuery
        .mockRejectedValueOnce(new Error("You have an error in your SQL syntax"))
        .mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_replication_lag");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler({}, mockContext)) as {
        success: boolean;
        data: { lagSeconds: null };
      };

      expect(result.success).toBe(true);
      expect(result.data.lagSeconds).toBeNull();
    });
  });
});
