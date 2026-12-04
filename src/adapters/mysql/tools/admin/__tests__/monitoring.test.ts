/**
 * mysql-mcp - Admin Monitoring Tools Unit Tests
 *
 * Comprehensive tests for monitoring.ts module functions.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  createShowProcesslistTool,
  createShowStatusTool,
  createShowVariablesTool,
  createInnodbStatusTool,
  createReplicationStatusTool,
  createPoolStatsTool,
  createServerHealthTool,
} from "../monitoring/index.js";
import type {} from "../../../mysql-adapter/index.js";
import {
  createMockMySQLAdapter,
  createMockRequestContext,
  createMockQueryResult,
} from "../../../../../__tests__/mocks/index.js";

describe("Admin Monitoring Tools", () => {
  let mockAdapter: ReturnType<typeof createMockMySQLAdapter>;
  let mockContext: ReturnType<typeof createMockRequestContext>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter = createMockMySQLAdapter();
    mockContext = createMockRequestContext();
  });

  describe("createShowProcesslistTool", () => {
    it("should create tool with correct definition", () => {
      const tool = createShowProcesslistTool(
        mockAdapter,
      );

      expect(tool.name).toBe("mysql_show_processlist");
      expect(tool.group).toBe("monitoring");
      expect(tool.requiredScopes).toContain("read");
      expect(tool.annotations?.readOnlyHint).toBe(true);
    });

    it("should show processlist", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([
          {
            Id: 1,
            User: "root",
            Host: "localhost",
            db: "test",
            Command: "Query",
            Time: 0,
            State: "executing",
            Info: "SHOW PROCESSLIST",
          },
        ]),
      );

      const tool = createShowProcesslistTool(
        mockAdapter,
      );
      const result = await tool.handler({ full: true }, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalledWith(
        "SHOW FULL PROCESSLIST",
      );
      expect(result).toHaveProperty("data.processes");
    });

    it("should handle empty processlist", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(createMockQueryResult([]));

      const tool = createShowProcesslistTool(
        mockAdapter,
      );
      const result = await tool.handler({}, mockContext);

      expect(result).toHaveProperty("data.processes");
      expect(
        (result as { data: { processes: unknown[] } }).data.processes,
      ).toEqual([]);
    });

    it("should return structured error on query failure", async () => {
      mockAdapter.executeReadQuery.mockRejectedValue(new Error("Connection lost"));

      const tool = createShowProcesslistTool(
        mockAdapter,
      );
      const result = (await tool.handler({}, mockContext)) as {
        success: false;
        error: string;
      };

      expect(result.success).toBe(false);
      expect(result.error).toBe("Connection lost");
    });
  });

  describe("createShowStatusTool", () => {
    it("should create tool with correct definition", () => {
      const tool = createShowStatusTool(mockAdapter);

      expect(tool.name).toBe("mysql_show_status");
      expect(tool.group).toBe("monitoring");
      expect(tool.requiredScopes).toContain("read");
      expect(tool.annotations?.readOnlyHint).toBe(true);
    });

    it("should show global status without filter", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([
          { Variable_name: "Threads_running", Value: "5" },
          { Variable_name: "Uptime", Value: "86400" },
        ]),
      );

      const tool = createShowStatusTool(mockAdapter);
      const result = await tool.handler({}, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalledWith(
        "SHOW GLOBAL STATUS",
      );
      expect(result).toHaveProperty("data.status");
    });

    it("should show global status with LIKE filter", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([
          { Variable_name: "Threads_running", Value: "5" },
          { Variable_name: "Threads_connected", Value: "10" },
        ]),
      );

      const tool = createShowStatusTool(mockAdapter);
      const result = await tool.handler({ like: "Threads%" }, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalled();
      const call = mockAdapter.executeReadQuery.mock.calls[0][0];
      expect(call).toContain("LIKE 'Threads%'");
      expect(result).toHaveProperty("data.status");
    });

    it("should show session status when global is false", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(createMockQueryResult([]));

      const tool = createShowStatusTool(mockAdapter);
      await tool.handler({ global: false }, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalledWith("SHOW STATUS");
    });

    it("should handle session status with LIKE filter", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(createMockQueryResult([]));

      const tool = createShowStatusTool(mockAdapter);
      await tool.handler({ global: false, like: "Com_%" }, mockContext);

      const call = mockAdapter.executeReadQuery.mock.calls[0][0];
      expect(call).not.toContain("GLOBAL");
      expect(call).toContain("LIKE 'Com_%'");
    });

    it("should transform results to key-value pairs", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([
          { Variable_name: "Uptime", Value: "12345" },
          { Variable_name: "Queries", Value: "98765" },
        ]),
      );

      const tool = createShowStatusTool(mockAdapter);
      const result = (await tool.handler({}, mockContext)) as {
        data: { status: Record<string, string> };
      };

      expect(result.data.status).toHaveProperty("Uptime", "12345");
      expect(result.data.status).toHaveProperty("Queries", "98765");
    });

    it("should apply default limit of 10 when results exceed it", async () => {
      const rows = Array.from({ length: 150 }, (_, i) => ({
        Variable_name: `Status_${i}`,
        Value: `${i}`,
      }));
      mockAdapter.executeReadQuery.mockResolvedValue(createMockQueryResult(rows));

      const tool = createShowStatusTool(mockAdapter);
      const result = (await tool.handler({}, mockContext)) as {
        data: {
          status: Record<string, string>;
          rowCount: number;
          totalAvailable: number;
          limited: boolean;
        };
      };

      expect(Object.keys(result.data.status)).toHaveLength(10);
      expect(result.data.rowCount).toBe(10);
      expect(result.data.totalAvailable).toBe(150);
      expect(result.data.limited).toBe(true);
    });

    it("should respect explicit limit parameter", async () => {
      const rows = Array.from({ length: 20 }, (_, i) => ({
        Variable_name: `Status_${i}`,
        Value: `${i}`,
      }));
      mockAdapter.executeReadQuery.mockResolvedValue(createMockQueryResult(rows));

      const tool = createShowStatusTool(mockAdapter);
      const result = (await tool.handler({ limit: 5 }, mockContext)) as {
        data: {
          status: Record<string, string>;
          rowCount: number;
          totalAvailable: number;
          limited: boolean;
        };
      };

      expect(Object.keys(result.data.status)).toHaveLength(5);
      expect(result.data.rowCount).toBe(5);
      expect(result.data.totalAvailable).toBe(20);
      expect(result.data.limited).toBe(true);
    });

    it("should redact RSA public key values", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([
          { Variable_name: "Uptime", Value: "12345" },
          {
            Variable_name: "Caching_sha2_password_rsa_public_key",
            Value:
              "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkq...\n-----END PUBLIC KEY-----",
          },
        ]),
      );

      const tool = createShowStatusTool(mockAdapter);
      const result = (await tool.handler({}, mockContext)) as {
        data: { status: Record<string, string> };
      };

      expect(result.data.status["Uptime"]).toBe("12345");
      expect(result.data.status["Caching_sha2_password_rsa_public_key"]).toBe(
        "[REDACTED]",
      );
    });

    it("should return structured error on query failure", async () => {
      mockAdapter.executeReadQuery.mockRejectedValue(new Error("Access denied"));

      const tool = createShowStatusTool(mockAdapter);
      const result = (await tool.handler({}, mockContext)) as {
        success: false;
        error: string;
      };

      expect(result.success).toBe(false);
      expect(result.error).toBe("Access denied");
    });

    it("should return structured error on Zod validation failure", async () => {
      const tool = createShowStatusTool(mockAdapter);
      const result = (await tool.handler(
        { limit: "not-a-number" },
        mockContext,
      )) as {
        success: false;
        error: string;
      };

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });
  });

  describe("createShowVariablesTool", () => {
    it("should create tool with correct definition", () => {
      const tool = createShowVariablesTool(
        mockAdapter,
      );

      expect(tool.name).toBe("mysql_show_variables");
      expect(tool.group).toBe("monitoring");
      expect(tool.requiredScopes).toContain("read");
      expect(tool.annotations?.readOnlyHint).toBe(true);
    });

    it("should show global variables without filter", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([
          { Variable_name: "max_connections", Value: "151" },
        ]),
      );

      const tool = createShowVariablesTool(
        mockAdapter,
      );
      const result = await tool.handler({}, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalledWith(
        "SHOW GLOBAL VARIABLES",
      );
      expect(result).toHaveProperty("data.variables");
    });

    it("should show global variables with LIKE filter", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([
          { Variable_name: "max_connections", Value: "151" },
          { Variable_name: "max_allowed_packet", Value: "67108864" },
        ]),
      );

      const tool = createShowVariablesTool(
        mockAdapter,
      );
      await tool.handler({ like: "max%" }, mockContext);

      const call = mockAdapter.executeReadQuery.mock.calls[0][0];
      expect(call).toContain("LIKE 'max%'");
    });

    it("should show session variables when global is false", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(createMockQueryResult([]));

      const tool = createShowVariablesTool(
        mockAdapter,
      );
      await tool.handler({ global: false }, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalledWith("SHOW VARIABLES");
    });

    it("should transform results to key-value pairs", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([
          { Variable_name: "version", Value: "8.0.33" },
          { Variable_name: "datadir", Value: "/var/lib/mysql/" },
        ]),
      );

      const tool = createShowVariablesTool(
        mockAdapter,
      );
      const result = (await tool.handler({}, mockContext)) as {
        data: { variables: Record<string, string> };
      };

      expect(result.data.variables).toHaveProperty("version", "8.0.33");
      expect(result.data.variables).toHaveProperty(
        "datadir",
        "/var/lib/mysql/",
      );
    });

    it("should apply default limit of 10 when results exceed it", async () => {
      const rows = Array.from({ length: 200 }, (_, i) => ({
        Variable_name: `var_${i}`,
        Value: `val_${i}`,
      }));
      mockAdapter.executeReadQuery.mockResolvedValue(createMockQueryResult(rows));

      const tool = createShowVariablesTool(
        mockAdapter,
      );
      const result = (await tool.handler({}, mockContext)) as {
        data: {
          variables: Record<string, string>;
          rowCount: number;
          totalAvailable: number;
          limited: boolean;
        };
      };

      expect(Object.keys(result.data.variables)).toHaveLength(10);
      expect(result.data.rowCount).toBe(10);
      expect(result.data.totalAvailable).toBe(200);
      expect(result.data.limited).toBe(true);
    });

    it("should return structured error on query failure", async () => {
      mockAdapter.executeReadQuery.mockRejectedValue(
        new Error("Connection refused"),
      );

      const tool = createShowVariablesTool(
        mockAdapter,
      );
      const result = (await tool.handler({}, mockContext)) as {
        success: false;
        error: string;
      };

      expect(result.success).toBe(false);
      expect(result.error).toBe("Connection refused");
    });
  });

  describe("createInnodbStatusTool", () => {
    it("should create tool with correct definition", () => {
      const tool = createInnodbStatusTool(
        mockAdapter,
      );

      expect(tool.name).toBe("mysql_innodb_status");
      expect(tool.group).toBe("monitoring");
      expect(tool.requiredScopes).toContain("read");
      expect(tool.annotations?.readOnlyHint).toBe(true);
    });

    it("should execute SHOW ENGINE INNODB STATUS", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([
          {
            Type: "InnoDB",
            Name: "",
            Status: "BACKGROUND THREAD\n...\nEND OF INNODB MONITOR OUTPUT",
          },
        ]),
      );

      const tool = createInnodbStatusTool(
        mockAdapter,
      );
      const result = await tool.handler({ summary: false }, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalledWith(
        "SHOW ENGINE INNODB STATUS",
      );
      expect(result).toHaveProperty("data.status");
    });

    it("should handle empty status result", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(createMockQueryResult([]));

      const tool = createInnodbStatusTool(
        mockAdapter,
      );
      const result = await tool.handler({ summary: false }, mockContext);

      expect(result).toHaveProperty("data.status");
    });

    it("should return structured error on query failure", async () => {
      mockAdapter.executeReadQuery.mockRejectedValue(
        new Error("PROCESS privilege required"),
      );

      const tool = createInnodbStatusTool(
        mockAdapter,
      );
      const result = (await tool.handler({}, mockContext)) as {
        success: false;
        error: string;
      };

      expect(result.success).toBe(false);
      expect(result.error).toBe("PROCESS privilege required");
    });
  });

  describe("createReplicationStatusTool", () => {
    it("should create tool with correct definition", () => {
      const tool = createReplicationStatusTool(
        mockAdapter,
      );

      expect(tool.name).toBe("mysql_replication_status");
      expect(tool.group).toBe("monitoring");
      expect(tool.requiredScopes).toContain("read");
      expect(tool.annotations?.readOnlyHint).toBe(true);
    });

    it("should execute SHOW REPLICA STATUS", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([
          {
            Replica_IO_Running: "Yes",
            Replica_SQL_Running: "Yes",
            Seconds_Behind_Master: 0,
          },
        ]),
      );

      const tool = createReplicationStatusTool(
        mockAdapter,
      );
      const result = await tool.handler({}, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalled();
      const call = mockAdapter.executeReadQuery.mock.calls[0][0];
      expect(call).toContain("SHOW REPLICA STATUS");
      expect(result).toHaveProperty("data.status");
    });

    it("should handle no replication configured", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(createMockQueryResult([]));

      const tool = createReplicationStatusTool(
        mockAdapter,
      );
      const result = (await tool.handler({}, mockContext)) as {
        data: { status: unknown[] };
      };

      expect(result.data.status).toBeUndefined();
    });

    it("should fallback to SHOW SLAVE STATUS on error", async () => {
      // First call fails with syntax error (REPLICA not supported), second call succeeds
      const syntaxErr = Object.assign(
        new Error("You have an error in your SQL syntax near 'REPLICA'"),
        { errno: 1064 },
      );
      mockAdapter.executeReadQuery
        .mockRejectedValueOnce(syntaxErr)
        .mockResolvedValueOnce(
          createMockQueryResult([
            { Master_Host: "master.db", Slave_IO_Running: "Yes" },
          ]),
        );

      const tool = createReplicationStatusTool(
        mockAdapter,
      );
      const result = await tool.handler({}, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalledTimes(2);
      expect(result).toHaveProperty("data.status");
    });
  });

  describe("createPoolStatsTool", () => {
    it("should create tool with correct definition", () => {
      const tool = createPoolStatsTool(mockAdapter);

      expect(tool.name).toBe("mysql_pool_stats");
      expect(tool.group).toBe("monitoring");
      expect(tool.requiredScopes).toContain("read");
      expect(tool.annotations?.readOnlyHint).toBe(true);
    });

    it("should return pool statistics", async () => {
      const mockPool = {
        getStats: vi.fn().mockReturnValue({
          _allConnections: { length: 10 },
          _freeConnections: { length: 5 },
          _acquiringConnections: { length: 2 },
        }),
      };
      mockAdapter.getPool = vi.fn().mockReturnValue(mockPool);

      const tool = createPoolStatsTool(mockAdapter);
      const result = await tool.handler({}, mockContext);

      expect(mockAdapter.getPool).toHaveBeenCalled();
      expect(result).toBeDefined();
    });

    it("should handle pool not available", async () => {
      mockAdapter.getPool = vi.fn().mockReturnValue(undefined);

      const tool = createPoolStatsTool(mockAdapter);
      const result = (await tool.handler({}, mockContext)) as {
        success: false;
        error: string;
      };

      expect(result.success).toBe(false);
      expect(result.error).toBe("Connection pool is not configured on this server");
    });

    it("should return structured error on pool error", async () => {
      const mockPool = {
        getStats: vi.fn().mockImplementation(() => {
          throw new Error("Pool error");
        }),
      };
      mockAdapter.getPool = vi.fn().mockReturnValue(mockPool);

      const tool = createPoolStatsTool(mockAdapter);
      const result = (await tool.handler({}, mockContext)) as {
        success: false;
        error: string;
      };

      expect(result.success).toBe(false);
      expect(result.error).toBe("Pool error");
    });
  });

  describe("createServerHealthTool", () => {
    it("should create tool with correct definition", () => {
      const tool = createServerHealthTool(
        mockAdapter,
      );

      expect(tool.name).toBe("mysql_server_health");
      expect(tool.group).toBe("monitoring");
      expect(tool.requiredScopes).toContain("read");
      expect(tool.annotations?.readOnlyHint).toBe(true);
    });

    it("should execute health check query", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([{ result: 1 }]),
      );

      const tool = createServerHealthTool(
        mockAdapter,
      );
      const result = await tool.handler({}, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalled();
      expect(result).toBeDefined();
    });

    it("should query server status metrics", async () => {
      mockAdapter.executeReadQuery
        .mockResolvedValueOnce(
          createMockQueryResult([{ Variable_name: "Uptime", Value: "86400" }]),
        )
        .mockResolvedValueOnce(
          createMockQueryResult([
            { Variable_name: "Threads_connected", Value: "10" },
          ]),
        )
        .mockResolvedValueOnce(
          createMockQueryResult([
            { Variable_name: "Questions", Value: "12345" },
          ]),
        );

      const tool = createServerHealthTool(
        mockAdapter,
      );
      const result = (await tool.handler({}, mockContext)) as {
        data: {
          serverHealth?: {
            healthy?: boolean;
            uptime?: number;
            activeConnections?: number;
            totalQueries?: number;
          };
        };
      };

      expect(result.data.serverHealth?.uptime).toBe(86400);
      expect(result.data.serverHealth?.activeConnections).toBe(10);
      expect(result.data.serverHealth?.totalQueries).toBe(12345);
    });

    it("should handle missing status variables", async () => {
      mockAdapter.executeReadQuery
        .mockResolvedValueOnce(createMockQueryResult([]))
        .mockResolvedValueOnce(createMockQueryResult([]))
        .mockResolvedValueOnce(createMockQueryResult([]));

      const tool = createServerHealthTool(
        mockAdapter,
      );
      const result = (await tool.handler({}, mockContext)) as {
        data: {
          serverHealth?: {
            uptime?: number;
            activeConnections?: number;
          };
        };
      };

      expect(result.data.serverHealth?.uptime).toBeUndefined();
      expect(result.data.serverHealth?.activeConnections).toBeUndefined();
    });

    it("should handle partial status variables", async () => {
      mockAdapter.executeReadQuery
        .mockResolvedValueOnce(
          createMockQueryResult([{ Variable_name: "Uptime", Value: "3600" }]),
        )
        .mockResolvedValueOnce(createMockQueryResult([]))
        .mockResolvedValueOnce(createMockQueryResult([]));

      const tool = createServerHealthTool(
        mockAdapter,
      );
      const result = (await tool.handler({}, mockContext)) as {
        data: {
          serverHealth?: {
            uptime?: number;
            activeConnections?: number;
          };
        };
      };

      expect(result.data.serverHealth?.uptime).toBe(3600);
      expect(result.data.serverHealth?.activeConnections).toBeUndefined();
    });

    it("should return structured error on connection failure", async () => {
      mockAdapter.executeReadQuery.mockRejectedValue(new Error("Connection lost"));

      const tool = createServerHealthTool(
        mockAdapter,
      );
      const result = (await tool.handler({}, mockContext)) as {
        success: false;
        error: string;
      };

      expect(result.success).toBe(false);
      expect(result.error).toBe("Connection lost");
    });
  });
});
