/**
 * mysql-mcp - ProxySQL Tools Unit Tests
 *
 * Tests for proxysql tool definitions, annotations, and handler execution.
 * Mocks mysql2/promise to test ProxySQL admin interface queries.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { getProxySQLTools } from "../proxysql/index.js";
import {
  createMockMySQLAdapter,
  createMockRequestContext } from "../../../../__tests__/mocks/index.js";

// Mock mysql2/promise for ProxySQL connection testing
const mockQuery = vi.fn();
const mockEnd = vi.fn();
const mockCreateConnection = vi.fn();

vi.mock("mysql2/promise", () => ({
  default: {
    createConnection: (...args: unknown[]) => mockCreateConnection(...args) } }));

describe("getProxySQLTools", () => {
  let tools: ReturnType<typeof getProxySQLTools>;

  beforeEach(() => {
    vi.clearAllMocks();
    tools = getProxySQLTools(
      createMockMySQLAdapter(),
    );
  });

  it("should return 11 proxysql tools", () => {
    expect(tools).toHaveLength(11);
  });

  it("should have proxysql group for all tools", () => {
    for (const tool of tools) {
      expect(tool.group).toBe("proxysql");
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

  it("should include all expected tool names", () => {
    const toolNames = tools.map((t) => t.name);
    expect(toolNames).toContain("proxysql_status");
    expect(toolNames).toContain("proxysql_servers");
    expect(toolNames).toContain("proxysql_query_rules");
    expect(toolNames).toContain("proxysql_query_digest");
    expect(toolNames).toContain("proxysql_connection_pool");
    expect(toolNames).toContain("proxysql_users");
    expect(toolNames).toContain("proxysql_global_variables");
    expect(toolNames).toContain("proxysql_runtime_status");
    expect(toolNames).toContain("proxysql_memory_stats");
    expect(toolNames).toContain("proxysql_commands");
    expect(toolNames).toContain("proxysql_process_list");
  });
});

describe("Tool Structure Validation", () => {
  let tools: ReturnType<typeof getProxySQLTools>;

  beforeEach(() => {
    vi.clearAllMocks();
    tools = getProxySQLTools(
      createMockMySQLAdapter(),
    );
  });

  it("proxysql_status should have correct structure", () => {
    const tool = tools.find((t) => t.name === "proxysql_status");
      if (!tool) throw new Error('Tool not found');;
    expect(tool.name).toBe("proxysql_status");
    expect(tool.description).toBeDefined();
    expect(tool.annotations?.readOnlyHint).toBe(true);
    expect(tool.annotations?.openWorldHint).toBe(true);
  });

  it("proxysql_query_digest should be read-only", () => {
    const tool = tools.find((t) => t.name === "proxysql_query_digest");
      if (!tool) throw new Error('Tool not found');;
    expect(tool.annotations?.readOnlyHint).toBe(true);
  });

  it("proxysql_commands should require admin scope", () => {
    const tool = tools.find((t) => t.name === "proxysql_commands");
      if (!tool) throw new Error('Tool not found');;
    expect(tool.requiredScopes).toContain("admin");
  });

  it("all read-only tools should have read scope", () => {
    const readOnlyTools = tools.filter((t) => t.annotations?.readOnlyHint);
    for (const tool of readOnlyTools) {
      expect(tool.requiredScopes).toContain("read");
    }
  });

  it("all tools should have openWorldHint true", () => {
    for (const tool of tools) {
      expect(tool.annotations?.openWorldHint).toBe(true);
    }
  });
});

describe("Handler Execution", () => {
  let tools: ReturnType<typeof getProxySQLTools>;
  let mockContext: ReturnType<typeof createMockRequestContext>;

  beforeEach(() => {
    vi.clearAllMocks();
    tools = getProxySQLTools(
      createMockMySQLAdapter(),
    );
    mockContext = createMockRequestContext();

    // Setup mock connection
    mockCreateConnection.mockResolvedValue({
      query: mockQuery,
      end: mockEnd });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("proxysql_status", () => {
    it("should query stats_mysql_global and return stats", async () => {
      const mockStats = [
        { Variable_Name: "Client_Connections_connected", Variable_Value: "10" },
        { Variable_Name: "Server_Connections_connected", Variable_Value: "5" },
        { Variable_Name: "ProxySQL_Uptime", Variable_Value: "12345" },
      ];
      mockQuery
        .mockResolvedValueOnce([mockStats])
        .mockResolvedValueOnce([[{ variable_value: "3.0.3" }]]);

      const tool = tools.find((t) => t.name === "proxysql_status");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({ summary: false }, mockContext);

      expect(mockCreateConnection).toHaveBeenCalled();
      expect(mockQuery).toHaveBeenCalledWith(
        "SELECT * FROM stats_mysql_global",
      );
      expect(mockQuery).toHaveBeenCalledWith(
        "SELECT variable_value FROM global_variables WHERE variable_name = 'admin-version'",
      );
      expect(mockEnd).toHaveBeenCalled();
      expect(result).toEqual({
        success: true,
        data: {
          summary: false,
          version: "3.0.3",
          uptime: "12345",
          stats: mockStats,
          totalVarsAvailable: 3 },
        metrics: { tokenEstimate: expect.any(Number) } });
    });

    it("should not truncate stats array with >100 rows when summary is false", async () => {
      const mockStats = Array.from({ length: 135 }, (_, i) => ({
        Variable_Name: `Metric_${String(i)}`,
        Variable_Value: String(i),
      }));
      mockQuery
        .mockResolvedValueOnce([mockStats])
        .mockResolvedValueOnce([[{ variable_value: "3.0.13" }]]);

      const tool = tools.find((t) => t.name === "proxysql_status");
      if (!tool) throw new Error("Tool not found");
      const result = (await tool.handler({ summary: false }, mockContext)) as {
        success: boolean;
        data: { stats: unknown[]; totalVarsAvailable: number };
      };

      expect(result.success).toBe(true);
      expect(result.data.stats).toHaveLength(135);
      expect(result.data.totalVarsAvailable).toBe(135);
      expect(
        result.data.stats.every(
          (item) => typeof item === "object" && item !== null,
        ),
      ).toBe(true);
    });
  });

  describe("proxysql_runtime_status", () => {
    it("should return version and admin variables", async () => {
      mockQuery.mockResolvedValueOnce([
        [
          { variable_name: "admin-version", variable_value: "3.0.3" },
          { variable_name: "admin-read_only", variable_value: "false" },
        ],
      ]);

      const tool = tools.find((t) => t.name === "proxysql_runtime_status");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({ summary: false }, mockContext);

      expect(mockQuery).toHaveBeenCalledWith(
        "SELECT * FROM global_variables WHERE variable_name LIKE 'admin-%'",
      );
      expect(result).toHaveProperty("success", true);
      expect(result).toHaveProperty("data.version", "3.0.3");
      expect(result).toHaveProperty("data.summary", false);
      expect(result).toHaveProperty("data.totalAdminVarsAvailable", 2);
    });

    it("should handle missing version", async () => {
      mockQuery.mockResolvedValueOnce([[]]);

      const tool = tools.find((t) => t.name === "proxysql_runtime_status");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({}, mockContext);

      expect(result).toHaveProperty("data.version", "unknown");
    });

    it("should redact sensitive admin variables", async () => {
      mockQuery.mockResolvedValueOnce([
        [
          { variable_name: "admin-version", variable_value: "3.0.3" },
          { variable_name: "admin-read_only", variable_value: "false" },
          {
            variable_name: "admin-admin_credentials",
            variable_value: "admin:admin" },
          {
            variable_name: "admin-cluster_password",
            variable_value: "secret123" },
        ],
      ]);

      const tool = tools.find((t) => t.name === "proxysql_runtime_status");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { summary: false },
        mockContext,
      );

      const credVar = result.data.adminVariables.find(
        (v: any) => v.variable_name === "admin-admin_credentials",
      );
      expect(credVar?.variable_value).toBe("********");

      const pwVar = result.data.adminVariables.find(
        (v: any) => v.variable_name === "admin-cluster_password",
      );
      expect(pwVar?.variable_value).toBe("********");

      const safeVar = result.data.adminVariables.find(
        (v: any) => v.variable_name === "admin-read_only",
      );
      expect(safeVar?.variable_value).toBe("false");
    });

    it("should return summary with key variables only when summary: true", async () => {
      const mockAdminVars = [
        { variable_name: "admin-version", variable_value: "3.0.3" },
        { variable_name: "admin-read_only", variable_value: "false" },
        { variable_name: "admin-mysql_ifaces", variable_value: "0.0.0.0:6032" },
        { variable_name: "admin-restapi_enabled", variable_value: "true" },
        {
          variable_name: "admin-admin_credentials",
          variable_value: "admin:admin" },
        {
          variable_name: "admin-cluster_password",
          variable_value: "secret" },
        {
          variable_name: "admin-hash_passwords",
          variable_value: "true" },
        {
          variable_name: "admin-refresh_interval",
          variable_value: "2000" },
      ];
      mockQuery.mockResolvedValueOnce([mockAdminVars]);

      const tool = tools.find((t) => t.name === "proxysql_runtime_status");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { summary: true },
        mockContext,
      );

      expect(result.success).toBe(true);
      expect(result.data.summary).toBe(true);
      expect(result.data.version).toBe("3.0.3");
      // Should have fewer variables than the full list
      expect(result.data.adminVariables.length).toBeLessThan(
        mockAdminVars.length,
      );
      expect(result.data.totalAdminVarsAvailable).toBe(mockAdminVars.length);
      // Should include key variables
      const varNames = result.data.adminVariables.map(
        (v: any) => v.variable_name,
      );
      expect(varNames).toContain("admin-version");
      expect(varNames).toContain("admin-read_only");
      expect(varNames).toContain("admin-mysql_ifaces");
      // Should NOT include non-key variables
      expect(varNames).not.toContain("admin-hash_passwords");
      expect(varNames).not.toContain("admin-refresh_interval");
    });
  });

  describe("proxysql_servers", () => {
    it("should list all servers without hostgroup filter", async () => {
      const mockServers = [
        { hostgroup_id: 1, hostname: "mysql1", port: 3306, status: "ONLINE" },
        { hostgroup_id: 2, hostname: "mysql2", port: 3306, status: "ONLINE" },
      ];
      mockQuery.mockResolvedValue([mockServers]);

      const tool = tools.find((t) => t.name === "proxysql_servers");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({}, mockContext);

      expect(mockQuery).toHaveBeenCalledWith("SELECT * FROM mysql_servers");
      expect(result).toEqual({
        success: true,
        data: {
          servers: mockServers,
          count: 2 },
        metrics: { tokenEstimate: expect.any(Number) } });
    });

    it("should filter by hostgroup_id when provided", async () => {
      const mockServers = [{ hostgroup_id: 1, hostname: "mysql1", port: 3306 }];
      mockQuery.mockResolvedValue([mockServers]);

      const tool = tools.find((t) => t.name === "proxysql_servers");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({ hostgroup_id: 1 }, mockContext);

      expect(mockQuery).toHaveBeenCalledWith(
        "SELECT * FROM mysql_servers WHERE hostgroup_id = ?",
        [1],
      );
      expect(result).toHaveProperty("data.count", 1);
    });

    it("should return structured error for negative hostgroup_id", async () => {
      const tool = tools.find((t) => t.name === "proxysql_servers");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        { hostgroup_id: -1 },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });
  });

  describe("proxysql_query_rules", () => {
    it("should return query rules with default limit", async () => {
      const mockRules = [{ rule_id: 1, match_pattern: "SELECT.*" }];
      mockQuery.mockResolvedValue([mockRules]);

      const tool = tools.find((t) => t.name === "proxysql_query_rules");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({}, mockContext);

      expect(mockQuery).toHaveBeenCalledWith(
        "SELECT * FROM mysql_query_rules LIMIT ?",
        [20],
      );
      expect(result).toHaveProperty("data.queryRules", mockRules);
    });

    it("should respect custom limit", async () => {
      mockQuery.mockResolvedValue([[]]);

      const tool = tools.find((t) => t.name === "proxysql_query_rules");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler({ limit: 10 }, mockContext);

      expect(mockQuery).toHaveBeenCalledWith(
        "SELECT * FROM mysql_query_rules LIMIT ?",
        [10],
      );
    });

    it("should return structured error for negative limit", async () => {
      const tool = tools.find((t) => t.name === "proxysql_query_rules");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler({ limit: -1 }, mockContext)) as {
        success: boolean;
        error: string;
      };

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });
  });

  describe("proxysql_query_digest", () => {
    it("should return top queries by count", async () => {
      const mockDigests = [
        {
          hostgroup: 1,
          schemaname: "test",
          username: "root",
          digest: "abc123",
          digest_text: "SELECT ?",
          count_star: 1000,
          sum_time: 5000 },
      ];
      mockQuery.mockResolvedValue([mockDigests]);

      const tool = tools.find((t) => t.name === "proxysql_query_digest");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({}, mockContext);

      expect(mockQuery).toHaveBeenCalledWith(
        expect.stringContaining("ORDER BY count_star DESC"),
        [20],
      );
      expect(result).toHaveProperty("data.queryDigests", mockDigests);
    });

    it("should respect custom limit", async () => {
      mockQuery.mockResolvedValue([[]]);

      const tool = tools.find((t) => t.name === "proxysql_query_digest");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler({ limit: 25 }, mockContext);

      expect(mockQuery).toHaveBeenCalledWith(
        expect.stringContaining("LIMIT ?"),
        [25],
      );
    });

    it("should return structured error for negative limit", async () => {
      const tool = tools.find((t) => t.name === "proxysql_query_digest");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler({ limit: -1 }, mockContext)) as {
        success: boolean;
        error: string;
      };

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });
  });

  describe("proxysql_connection_pool", () => {
    it("should return all connection pools", async () => {
      const mockPools = [{ hostgroup: 1, srv_host: "localhost" }];
      mockQuery.mockResolvedValue([mockPools]);

      const tool = tools.find((t) => t.name === "proxysql_connection_pool");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({}, mockContext);

      expect(mockQuery).toHaveBeenCalledWith(
        "SELECT * FROM stats_mysql_connection_pool",
      );
      expect(result).toHaveProperty("data.connectionPools", mockPools);
    });

    it("should filter by hostgroup", async () => {
      mockQuery.mockResolvedValue([[]]);

      const tool = tools.find((t) => t.name === "proxysql_connection_pool");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler({ hostgroup_id: 2 }, mockContext);

      expect(mockQuery).toHaveBeenCalledWith(
        "SELECT * FROM stats_mysql_connection_pool WHERE hostgroup = ?",
        [2],
      );
    });

    it("should return structured error for negative hostgroup_id", async () => {
      const tool = tools.find((t) => t.name === "proxysql_connection_pool");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        { hostgroup_id: -1 },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });
  });

  describe("proxysql_users", () => {
    it("should return users without passwords", async () => {
      const mockUsers = [
        { username: "app_user", active: 1, default_hostgroup: 1 },
      ];
      mockQuery.mockResolvedValue([mockUsers]);

      const tool = tools.find((t) => t.name === "proxysql_users");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({}, mockContext);

      // Should not include password column
      expect(mockQuery).toHaveBeenCalledWith(
        expect.not.stringContaining("password"),
      );
      expect(result).toHaveProperty("data.users", mockUsers);
    });

    it("should parameterize username filter in SQL query", async () => {
      mockQuery.mockResolvedValue([[{ username: "app_user" }]]);
      const tool = tools.find((t) => t.name === "proxysql_users");
      if (!tool) throw new Error("Tool not found");
      await tool.handler({ username: "app' OR '1'='1" }, mockContext);

      expect(mockQuery).toHaveBeenCalledWith(
        expect.stringContaining("WHERE username = ?"),
        ["app' OR '1'='1"],
      );
    });
  });

  describe("proxysql_global_variables", () => {
    it("should return all variables by default", async () => {
      const mockVars = [
        { variable_name: "mysql-threads", variable_value: "4", _total_count: 1 },
      ];
      mockQuery.mockResolvedValueOnce([mockVars]);

      const tool = tools.find((t) => t.name === "proxysql_global_variables");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({}, mockContext);

      expect(mockQuery).toHaveBeenCalledWith(
        "SELECT *, COUNT(*) OVER() AS _total_count FROM global_variables LIMIT ?",
        [10],
      );
      expect(result).toHaveProperty("data.variables", [
        { variable_name: "mysql-threads", variable_value: "4" },
      ]);
      expect(result).toHaveProperty("data.totalVarsAvailable", 1);
    });

    it("should filter by mysql prefix", async () => {
      mockQuery.mockResolvedValueOnce([[]]);

      const tool = tools.find((t) => t.name === "proxysql_global_variables");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler({ prefix: "mysql" }, mockContext);

      expect(mockQuery).toHaveBeenCalledWith(
        "SELECT *, COUNT(*) OVER() AS _total_count FROM global_variables WHERE variable_name LIKE 'mysql-%' LIMIT ?",
        [10],
      );
    });

    it("should filter by admin prefix", async () => {
      mockQuery.mockResolvedValueOnce([[]]);

      const tool = tools.find((t) => t.name === "proxysql_global_variables");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler({ prefix: "admin" }, mockContext);

      expect(mockQuery).toHaveBeenCalledWith(
        "SELECT *, COUNT(*) OVER() AS _total_count FROM global_variables WHERE variable_name LIKE 'admin-%' LIMIT ?",
        [10],
      );
    });

    it("should respect custom limit", async () => {
      mockQuery.mockResolvedValueOnce([[]]);

      const tool = tools.find((t) => t.name === "proxysql_global_variables");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler({ limit: 50 }, mockContext);

      expect(mockQuery).toHaveBeenCalledWith(
        "SELECT *, COUNT(*) OVER() AS _total_count FROM global_variables LIMIT ?",
        [50],
      );
    });

    it("should redact sensitive credential variables", async () => {
      const mockVars = [
        { variable_name: "mysql-threads", variable_value: "4", _total_count: 4 },
        {
          variable_name: "admin-admin_credentials",
          variable_value: "admin:admin",
          _total_count: 4 },
        {
          variable_name: "mysql-monitor_password",
          variable_value: "monpass",
          _total_count: 4 },
        {
          variable_name: "admin-stats_credentials",
          variable_value: "stats:stats",
          _total_count: 4 },
      ];
      mockQuery.mockResolvedValueOnce([mockVars]);

      const tool = tools.find((t) => t.name === "proxysql_global_variables");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({}, mockContext);

      // Non-sensitive should be preserved
      const threads = result.data.variables.find(
        (v: any) => v.variable_name === "mysql-threads",
      );
      expect(threads?.variable_value).toBe("4");

      // Sensitive should be redacted
      const creds = result.data.variables.find(
        (v: any) => v.variable_name === "admin-admin_credentials",
      );
      expect(creds?.variable_value).toBe("********");

      const monPw = result.data.variables.find(
        (v: any) => v.variable_name === "mysql-monitor_password",
      );
      expect(monPw?.variable_value).toBe("********");

      const statsCreds = result.data.variables.find(
        (v: any) => v.variable_name === "admin-stats_credentials",
      );
      expect(statsCreds?.variable_value).toBe("********");

      // totalVarsAvailable should reflect total count
      expect(result.data.totalVarsAvailable).toBe(4);
    });

    it("should return structured error for negative limit", async () => {
      const tool = tools.find((t) => t.name === "proxysql_global_variables");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler({ limit: -1 }, mockContext)) as {
        success: boolean;
        error: string;
      };

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });

    it("should return structured error for unsafe like pattern", async () => {
      const tool = tools.find((t) => t.name === "proxysql_global_variables");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        { like: "'; DROP TABLE --" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid like pattern");
    });
  });

  describe("proxysql_memory_stats", () => {
    it("should return memory metrics", async () => {
      const mockMemory = [
        { Variable_Name: "SQLite3_memory_bytes", Variable_Value: "1048576" },
      ];
      mockQuery.mockResolvedValue([mockMemory]);

      const tool = tools.find((t) => t.name === "proxysql_memory_stats");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({}, mockContext);

      expect(mockQuery).toHaveBeenCalledWith(
        "SELECT * FROM stats_memory_metrics",
      );
      expect(result).toEqual({
        success: true,
        data: {
          memoryStats: mockMemory,
          count: 1 },
        metrics: { tokenEstimate: expect.any(Number) } });
    });
  });

  describe("proxysql_commands", () => {
    it("should execute admin command", async () => {
      mockQuery.mockResolvedValue([]);

      const tool = tools.find((t) => t.name === "proxysql_commands");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { command: "LOAD MYSQL USERS TO RUNTIME" },
        mockContext,
      );

      expect(mockQuery).toHaveBeenCalledWith("LOAD MYSQL USERS TO RUNTIME");
      expect(result).toEqual({
        success: true,
        data: {
          command: "LOAD MYSQL USERS TO RUNTIME",
          message: "Command executed: LOAD MYSQL USERS TO RUNTIME" },
        metrics: { tokenEstimate: expect.any(Number) } });
    });
  });

  describe("proxysql_process_list", () => {
    it("should return active processes", async () => {
      const mockProcesses = [
        { ThreadID: 1, user: "app", db: "test", command: "Query" },
      ];
      mockQuery.mockResolvedValue([mockProcesses]);

      const tool = tools.find((t) => t.name === "proxysql_process_list");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({}, mockContext);

      expect(mockQuery).toHaveBeenCalledWith(
        "SELECT * FROM stats_mysql_processlist LIMIT ?",
        [20],
      );
      expect(result).toEqual({
        success: true,
        data: {
          processes: mockProcesses,
          count: 1 },
        metrics: { tokenEstimate: expect.any(Number) } });
    });
  });
});

describe("Connection Error Handling", () => {
  let tools: ReturnType<typeof getProxySQLTools>;
  let mockContext: ReturnType<typeof createMockRequestContext>;

  beforeEach(() => {
    vi.clearAllMocks();
    tools = getProxySQLTools(
      createMockMySQLAdapter(),
    );
    mockContext = createMockRequestContext();
  });

  it("should return structured error on connection failure", async () => {
    mockCreateConnection.mockRejectedValue(new Error("Connection refused"));

    const tool = tools.find((t) => t.name === "proxysql_status");
      if (!tool) throw new Error('Tool not found');;
    const result = (await tool.handler({}, mockContext)) as {
      success: boolean;
      error: string;
    };

    expect(result.success).toBe(false);
    expect(result.error).toContain("Connection refused");
  });

  it("should return structured error on query failure", async () => {
    mockCreateConnection.mockResolvedValue({
      query: vi.fn().mockRejectedValue(new Error("Access denied")),
      end: mockEnd });

    const tool = tools.find((t) => t.name === "proxysql_status");
      if (!tool) throw new Error('Tool not found');;
    const result = (await tool.handler({}, mockContext)) as {
      success: boolean;
      error: string;
    };

    expect(result.success).toBe(false);
    expect(result.error).toContain("Access denied");
  });
});

describe("Crash Tests (all 12 handlers)", () => {
  let tools: ReturnType<typeof getProxySQLTools>;
  let mockContext: ReturnType<typeof createMockRequestContext>;

  beforeEach(() => {
    vi.clearAllMocks();
    tools = getProxySQLTools(
      createMockMySQLAdapter(),
    );
    mockContext = createMockRequestContext();

    // All tools will fail on query
    mockCreateConnection.mockResolvedValue({
      query: vi.fn().mockRejectedValue(new Error("ProxySQL unavailable")),
      end: mockEnd });
  });

  const toolNames = [
    "proxysql_status",
    "proxysql_runtime_status",
    "proxysql_servers",
    "proxysql_query_rules",
    "proxysql_query_digest",
    "proxysql_connection_pool",
    "proxysql_users",
    "proxysql_global_variables",
    "proxysql_memory_stats",
    "proxysql_commands",
    "proxysql_process_list",
  ];

  for (const toolName of toolNames) {
    it(`${toolName} should return { success: false, error } on query failure`, async () => {
      const tool = tools.find((t) => t.name === toolName);
      if (!tool) throw new Error('Tool not found');;
      const params =
        toolName === "proxysql_commands"
          ? { command: "LOAD MYSQL USERS TO RUNTIME" }
          : {};
      const result = (await tool.handler(params, mockContext)) as {
        success: boolean;
        error: string;
      };

      expect(result.success).toBe(false);
      expect(result.error).toContain("ProxySQL unavailable");
    });
  }
});
