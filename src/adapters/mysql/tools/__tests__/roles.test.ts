/**
 * mysql-mcp - Roles Tools Unit Tests
 *
 * Tests for roles tool definitions and annotations.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { getRoleTools } from "../roles/index.js";
import {
  createMockMySQLAdapter,
  createMockRequestContext,
  createMockQueryResult } from "../../../../__tests__/mocks/index.js";

describe("getRoleTools", () => {
  let tools: ReturnType<typeof getRoleTools>;

  beforeEach(() => {
    vi.clearAllMocks();
    tools = getRoleTools(createMockMySQLAdapter());
  });

  it("should return 8 role tools", () => {
    expect(tools).toHaveLength(8);
  });

  it("should have roles group for all tools", () => {
    for (const tool of tools) {
      expect(tool.group).toBe("roles");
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

describe("Handler Execution", () => {
  let mockAdapter: ReturnType<typeof createMockMySQLAdapter>;
  let tools: ReturnType<typeof getRoleTools>;
  let mockContext: ReturnType<typeof createMockRequestContext>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter = createMockMySQLAdapter();
    tools = getRoleTools(mockAdapter);
    mockContext = createMockRequestContext();
  });

  describe("mysql_role_list", () => {
    it("should list roles", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([{ ROLE_NAME: "admin_role" }]),
      );

      const tool = tools.find((t) => t.name === "mysql_role_list");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler({}, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalled();
    });

    it("should list roles with pattern", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([{ ROLE_NAME: "admin_role" }]),
      );

      const tool = tools.find((t) => t.name === "mysql_role_list");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler({ pattern: "admin%" }, mockContext);

      const call = mockAdapter.executeReadQuery.mock.calls[0][0];
      const params = mockAdapter.executeReadQuery.mock.calls[0][1];
      expect(call).toContain("LIKE ?");
      expect(call).toContain("LIMIT 50");
      expect(params).toEqual(["admin%"]);
    });
  });

  describe("mysql_role_create", () => {
    it("should create a role with IF NOT EXISTS", async () => {
      // First call: pre-check (role does not exist)
      mockAdapter.executeQuery
        .mockResolvedValueOnce(createMockQueryResult([]))
        .mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_role_create");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler({ name: "test_role", ifNotExists: true }, mockContext);

      // Second call should be the CREATE ROLE
      const createCall = mockAdapter.executeQuery.mock.calls[1][0];
      expect(createCall).toContain("CREATE ROLE IF NOT EXISTS");
    });

    it("should create a role without IF NOT EXISTS", async () => {
      const tool = tools.find((t) => t.name === "mysql_role_create");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler(
        { name: "test_role", ifNotExists: false },
        mockContext,
      );

      expect(mockAdapter.executeQuery).toHaveBeenCalled();
      const call = mockAdapter.executeQuery.mock.calls[0][0];
      expect(call).toContain("CREATE ROLE 'test_role'");
    });

    it("should return structured error for invalid role names", async () => {
      const tool = tools.find((t) => t.name === "mysql_role_create");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({ name: "invalid role!" }, mockContext);
      expect(result).toEqual(
        expect.objectContaining({ success: false, error: "Invalid role: contains disallowed characters. Only alphanumeric, underscore, percent, dot, hyphen, and @ are allowed." }),
      );
    });

    it("should return skipped when ifNotExists and role already exists", async () => {
      // Pre-check finds an existing role
      mockAdapter.executeQuery.mockResolvedValueOnce(
        createMockQueryResult([{ account_locked: 'Y', password_expired: 'Y', authentication_string: '' }]),
      );

      const tool = tools.find((t) => t.name === "mysql_role_create");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { name: "test_role", ifNotExists: true },
        mockContext,
      );

      expect(result).toEqual(
        expect.objectContaining({
          success: true,
          data: expect.objectContaining({
            skipped: true,
            roleName: "test_role",
            reason: "Role already exists" }) }),
      );
      // Should NOT have issued a CREATE ROLE query
      expect(mockAdapter.executeQuery).toHaveBeenCalledTimes(1);
    });
  });

  describe("mysql_role_grant", () => {
    it("should grant privileges to role", async () => {
      mockAdapter.executeQuery.mockResolvedValueOnce(createMockQueryResult([{ "1": 1 }]));
      const tool = tools.find((t) => t.name === "mysql_role_grant");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler(
        {
          role: "test_role",
          privileges: ["SELECT"],
          database: "testdb",
          table: "*" },
        mockContext,
      );

      expect(mockAdapter.rawQuery).toHaveBeenCalled();
      const call = mockAdapter.rawQuery.mock.calls[0][0];
      expect(call).toContain("GRANT SELECT ON `testdb`.* TO 'test_role'");
    });

    it("should handle schema-qualified table name", async () => {
      mockAdapter.executeQuery.mockResolvedValueOnce(createMockQueryResult([{ "1": 1 }]));
      const tool = tools.find((t) => t.name === "mysql_role_grant");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler(
        { role: "test_role", privileges: ["SELECT"], on: "testdb.mytable" },
        mockContext,
      );

      expect(mockAdapter.rawQuery).toHaveBeenCalled();
      const call = mockAdapter.rawQuery.mock.calls[0][0];
      expect(call).toContain(
        "GRANT SELECT ON `testdb`.`mytable` TO 'test_role'",
      );
    });

    it("should return structured error for invalid role names", async () => {
      const tool = tools.find((t) => t.name === "mysql_role_grant");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { role: "invalid role!", privileges: ["SELECT"] },
        mockContext,
      );
      expect(result).toEqual(
        expect.objectContaining({ success: false, error: "Invalid role: contains disallowed characters. Only alphanumeric, underscore, percent, dot, hyphen, and @ are allowed." }),
      );
    });
  });

  describe("mysql_role_revoke", () => {
    it("should revoke role from user", async () => {
      // 1: role exists check; 2: user exists check; 3: role_edges assignment check
      mockAdapter.executeQuery
        .mockResolvedValueOnce(createMockQueryResult([{ "1": 1 }]))
        .mockResolvedValueOnce(createMockQueryResult([{ "1": 1 }]))
        .mockResolvedValueOnce(createMockQueryResult([{ "1": 1 }]));

      const tool = tools.find((t) => t.name === "mysql_role_revoke");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler(
        { role: "test_role", user: "testuser", host: "localhost" },
        mockContext,
      );

      expect(mockAdapter.rawQuery).toHaveBeenCalled();
      const call = mockAdapter.rawQuery.mock.calls[0][0];
      expect(call).toContain("REVOKE");
    });

    it("should return graceful error when role is not assigned", async () => {
      // 1: role exists; 2: user exists; 3: role_edges returns empty
      mockAdapter.executeQuery
        .mockResolvedValueOnce(createMockQueryResult([{ "1": 1 }]))
        .mockResolvedValueOnce(createMockQueryResult([{ "1": 1 }]))
        .mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_role_revoke");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { role: "test_role", user: "testuser", host: "localhost" },
        mockContext,
      );

      expect(result).toEqual(
        expect.objectContaining({
          success: false,
          error:
            "Role 'test_role' is not assigned to user 'testuser'" }),
      );
      expect(mockAdapter.rawQuery).not.toHaveBeenCalled();
    });
  });

  describe("mysql_role_drop", () => {
    it("should drop a role with IF EXISTS", async () => {
      // First call: pre-check (role exists)
      mockAdapter.executeQuery
        .mockResolvedValueOnce(createMockQueryResult([{ "1": 1 }]))
        .mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_role_drop");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler({ name: "test_role", ifExists: true }, mockContext);

      // Second call should be the DROP ROLE
      const dropCall = mockAdapter.executeQuery.mock.calls[1][0];
      expect(dropCall).toContain("DROP ROLE IF EXISTS");
    });

    it("should drop a role without IF EXISTS", async () => {
      mockAdapter.executeQuery.mockResolvedValueOnce(createMockQueryResult([{ "1": 1 }]));
      const tool = tools.find((t) => t.name === "mysql_role_drop");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler({ name: "test_role", ifExists: false }, mockContext);

      expect(mockAdapter.executeQuery).toHaveBeenCalled();
      const call = mockAdapter.executeQuery.mock.calls[1][0];
      expect(call).toContain("DROP ROLE 'test_role'");
    });

    it("should return structured error for invalid role names", async () => {
      const tool = tools.find((t) => t.name === "mysql_role_drop");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({ name: "invalid role!" }, mockContext);
      expect(result).toEqual(
        expect.objectContaining({ success: false, error: "Invalid role: contains disallowed characters. Only alphanumeric, underscore, percent, dot, hyphen, and @ are allowed." }),
      );
    });

    it("should return skipped when ifExists and role does not exist", async () => {
      // Pre-check finds no role
      mockAdapter.executeQuery
        .mockResolvedValueOnce(createMockQueryResult([]))
        .mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_role_drop");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { name: "test_role", ifExists: true },
        mockContext,
      );

      expect(result).toEqual(
        expect.objectContaining({
          success: true,
          data: expect.objectContaining({
            skipped: true,
            roleName: "test_role",
            reason: "Role did not exist" }) }),
      );
    });
  });

  describe("mysql_role_assign", () => {
    it("should assign role to user", async () => {
      const tool = tools.find((t) => t.name === "mysql_role_assign");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler(
        { role: "test_role", user: "testuser", host: "localhost" },
        mockContext,
      );

      expect(mockAdapter.rawQuery).toHaveBeenCalled();
      const call = mockAdapter.rawQuery.mock.calls[0][0];
      expect(call).toContain("GRANT");
    });

    it("should assign role with admin option", async () => {
      const tool = tools.find((t) => t.name === "mysql_role_assign");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler(
        {
          role: "test_role",
          user: "testuser",
          host: "localhost",
          withAdminOption: true },
        mockContext,
      );

      const call = mockAdapter.rawQuery.mock.calls[0][0];
      expect(call).toContain("WITH ADMIN OPTION");
    });
  });

  describe("mysql_role_grants", () => {
    it("should list grants for a role", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([{ Grants: "SELECT ON *.*" }]),
      );

      const tool = tools.find((t) => t.name === "mysql_role_grants");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler({ role: "test_role" }, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalled();
      const call = mockAdapter.executeReadQuery.mock.calls[1][0];
      expect(call).toContain("SHOW GRANTS");
    });
  });

  describe("mysql_user_roles", () => {
    it("should list roles assigned to user", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([{ roleName: "admin_role", roleHost: "%" }]),
      );

      const tool = tools.find((t) => t.name === "mysql_user_roles");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler({ user: "testuser", host: "localhost" }, mockContext);

      expect(mockAdapter.executeReadQuery).toHaveBeenCalled();
      const call = mockAdapter.executeReadQuery.mock.calls[0][0];
      expect(call).toContain("mysql.user");
    });

    it("should return exists: false for nonexistent user", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_user_roles");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { user: "nonexistent", host: "%" },
        mockContext,
      );

      expect(result).toEqual(
        expect.objectContaining({
          success: false,
          error: "User 'nonexistent' at host '%%' does not exist" }),
      );
    });
  });

  describe("mysql_role_create - error handling", () => {
    it("should return graceful error for duplicate role", async () => {
      mockAdapter.executeQuery.mockRejectedValue(
        new Error("Operation CREATE ROLE failed for 'test_role'@'%'"),
      );

      const tool = tools.find((t) => t.name === "mysql_role_create");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { name: "test_role", ifNotExists: false },
        mockContext,
      );

      expect(result).toEqual(
        expect.objectContaining({
          success: false,
          error: "Role 'test_role' already exists" }),
      );
    });
  });

  describe("mysql_role_drop - error handling", () => {
    it("should return graceful error for nonexistent role", async () => {
      mockAdapter.executeQuery.mockRejectedValue(
        new Error("Operation DROP ROLE failed for 'test_role'@'%'"),
      );

      const tool = tools.find((t) => t.name === "mysql_role_drop");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { name: "test_role", ifExists: false },
        mockContext,
      );

      expect(result).toEqual(
        expect.objectContaining({
          success: false,
          error: "Role 'test_role' does not exist" }),
      );
    });
  });

  describe("mysql_role_assign - error handling", () => {
    it("should return graceful error for nonexistent user", async () => {
      // 1: role exists; 2: user does NOT exist
      mockAdapter.executeQuery
        .mockResolvedValueOnce(createMockQueryResult([{ "1": 1 }]))
        .mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_role_assign");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { role: "test_role", user: "baduser", host: "%" },
        mockContext,
      );

      expect(result).toEqual(
        expect.objectContaining({
          success: false,
          error: "User 'baduser' at host '%%' does not exist" }),
      );
      expect(mockAdapter.rawQuery).not.toHaveBeenCalled();
    });
  });

  describe("mysql_role_revoke - error handling", () => {
    it("should return graceful error for nonexistent user", async () => {
      // 1: role exists; 2: user does NOT exist
      mockAdapter.executeQuery
        .mockResolvedValueOnce(createMockQueryResult([{ "1": 1 }]))
        .mockResolvedValueOnce(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_role_revoke");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { role: "test_role", user: "baduser", host: "%" },
        mockContext,
      );

      expect(result).toEqual(
        expect.objectContaining({
          success: false,
          error: "User 'baduser' at host '%%' does not exist" }),
      );
      expect(mockAdapter.rawQuery).not.toHaveBeenCalled();
    });
  });

  describe("mysql_role_grant - error handling", () => {
    it("should return graceful error for nonexistent table", async () => {
      // Role exists check succeeds
      mockAdapter.executeQuery.mockResolvedValue(
        createMockQueryResult([{ "1": 1 }]),
      );
      // GRANT rawQuery fails with table not found
      mockAdapter.rawQuery.mockRejectedValue(
        new Error("Table 'testdb.nonexistent' does not exist"),
      );

      const tool = tools.find((t) => t.name === "mysql_role_grant");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          role: "test_role",
          privileges: ["SELECT"],
          database: "testdb",
          table: "nonexistent" },
        mockContext,
      );

      expect(result).toEqual(
        expect.objectContaining({
          success: false,
          error: "Table 'testdb.nonexistent' does not exist" }),
      );
    });
  });

  describe("Zod validation errors", () => {
    it("should handle Zod validation errors for mysql_role_list", async () => {
      const tool = tools.find((t) => t.name === "mysql_role_list");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({ limit: -5 }, mockContext); // invalid limit
      expect(result).toEqual(expect.objectContaining({ success: false }));
      expect((result as Record<string, unknown>).error).toContain("limit");
    });

    it("should handle Zod validation errors for mysql_role_create", async () => {
      const tool = tools.find((t) => t.name === "mysql_role_create");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({}, mockContext); // missing required 'name'
      expect(result).toEqual(expect.objectContaining({ success: false }));
    });

    it("should handle Zod validation errors for mysql_role_drop", async () => {
      const tool = tools.find((t) => t.name === "mysql_role_drop");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({}, mockContext); // missing required 'name'
      expect(result).toEqual(expect.objectContaining({ success: false }));
    });

    it("should handle Zod validation errors for mysql_role_assign", async () => {
      const tool = tools.find((t) => t.name === "mysql_role_assign");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({ role: "test" }, mockContext); // missing 'user'
      expect(result).toEqual(expect.objectContaining({ success: false }));
    });

    it("should handle Zod validation errors for mysql_role_revoke", async () => {
      const tool = tools.find((t) => t.name === "mysql_role_revoke");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({ role: "test" }, mockContext); // missing 'user'
      expect(result).toEqual(expect.objectContaining({ success: false }));
    });

    it("should handle Zod validation errors for mysql_role_grant", async () => {
      const tool = tools.find((t) => t.name === "mysql_role_grant");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({ role: "test" }, mockContext); // missing 'privileges'
      expect(result).toEqual(expect.objectContaining({ success: false }));
    });

    it("should handle Zod validation errors for mysql_role_grants", async () => {
      const tool = tools.find((t) => t.name === "mysql_role_grants");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({}, mockContext); // missing 'role'
      expect(result).toEqual(expect.objectContaining({ success: false }));
    });

    it("should handle Zod validation errors for mysql_user_roles", async () => {
      const tool = tools.find((t) => t.name === "mysql_user_roles");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler({}, mockContext); // missing 'user'
      expect(result).toEqual(expect.objectContaining({ success: false }));
    });
  });
});
