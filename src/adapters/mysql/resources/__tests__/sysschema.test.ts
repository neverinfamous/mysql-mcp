import { describe, it, expect, vi, beforeEach } from "vitest";
import { createSysSchemaResource } from "../sysschema.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import {
  createMockMySQLAdapter,
  createMockRequestContext,
  createMockQueryResult,
} from "../../../../__tests__/mocks/index.js";

describe("SysSchema Resource", () => {
  let mockAdapter: ReturnType<typeof createMockMySQLAdapter>;
  let mockContext: ReturnType<typeof createMockRequestContext>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter = createMockMySQLAdapter();
    mockContext = createMockRequestContext();
  });

  it("should return sys schema diagnostics when available", async () => {
    // Mock top users query
    mockAdapter.executeReadQuery.mockResolvedValueOnce(
      createMockQueryResult([
        {
          user: "root",
          total_connections: 100,
          current_connections: 5,
          memory_bytes: 1000000,
        },
      ]),
    );
    // Mock slow statements query
    mockAdapter.executeReadQuery.mockResolvedValueOnce(
      createMockQueryResult([
        {
          query_preview: "SELECT * FROM large_table",
          exec_count: 50,
          total_latency: "5s",
        },
      ]),
    );
    // Mock lock waits query
    mockAdapter.executeReadQuery.mockResolvedValueOnce(
      createMockQueryResult([{ lock_wait_count: 0 }]),
    );

    const resource = createSysSchemaResource(
      mockAdapter as unknown as MySQLAdapter,
    );
    const result = (await resource.handler(
      "mysql://sysschema",
      mockContext,
    )) as { available: boolean; topUsers: unknown[] };

    expect(result).toHaveProperty("available", true);
    expect(result).toHaveProperty("topUsers");
    expect(result).toHaveProperty("slowStatements");
    expect(result).toHaveProperty("currentLockWaits", 0);
  });

  it("should handle sys schema not available", async () => {
    mockAdapter.executeReadQuery.mockRejectedValueOnce(
      new Error("sys schema not found"),
    );

    const resource = createSysSchemaResource(
      mockAdapter as unknown as MySQLAdapter,
    );
    const result = (await resource.handler(
      "mysql://sysschema",
      mockContext,
    )) as { available: boolean; message: string };

    expect(result.available).toBe(false);
    expect(result).toHaveProperty("message");
  });

  it("should handle null query results", async () => {
    mockAdapter.executeReadQuery.mockResolvedValueOnce(
      createMockQueryResult(null ),
    ); // Users
    mockAdapter.executeReadQuery.mockResolvedValueOnce(createMockQueryResult(null ),
    ); // Statements
    mockAdapter.executeReadQuery.mockResolvedValueOnce(createMockQueryResult(null ),
    ); // Locks

    const resource = createSysSchemaResource(
      mockAdapter as unknown as MySQLAdapter,
    );
    const result = await resource.handler(
      "mysql://sysschema",
      mockContext,
    );

    expect(result.topUsers).toEqual([]);
    expect(result.slowStatements).toEqual([]);
    expect(result.currentLockWaits).toBe(0);
  });
});
