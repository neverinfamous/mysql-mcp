/**
 * mysql-mcp - Stats Tools Unit Tests
 *
 * Tests for stats tool definitions, annotations, and handler execution.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { getStatsTools } from "../stats/index.js";
import {
  createMockMySQLAdapter,
  createMockRequestContext,
  createMockQueryResult } from "../../../../__tests__/mocks/index.js";

describe("getStatsTools", () => {
  let tools: ReturnType<typeof getStatsTools>;

  beforeEach(() => {
    vi.clearAllMocks();
    tools = getStatsTools(createMockMySQLAdapter());
  });

  it("should return 20 stats tools", () => {
    expect(tools).toHaveLength(20);
  });

  it("should have stats group for all tools", () => {
    for (const tool of tools) {
      expect(tool.group).toBe("stats");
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
    expect(names).toContain("mysql_stats_descriptive");
    expect(names).toContain("mysql_stats_percentiles");
    expect(names).toContain("mysql_stats_correlation");
    expect(names).toContain("mysql_stats_distribution");
    expect(names).toContain("mysql_stats_time_series");
    expect(names).toContain("mysql_stats_regression");
    expect(names).toContain("mysql_stats_sampling");
    expect(names).toContain("mysql_stats_histogram");
  });
});

describe("Handler Execution", () => {
  let mockAdapter: ReturnType<typeof createMockMySQLAdapter>;
  let tools: ReturnType<typeof getStatsTools>;
  let mockContext: ReturnType<typeof createMockRequestContext>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter = createMockMySQLAdapter();
    tools = getStatsTools(mockAdapter);
    mockContext = createMockRequestContext();
  });

  describe("mysql_stats_descriptive", () => {
    it("should calculate descriptive statistics", async () => {
      mockAdapter.executeReadQuery.mockImplementation(async (query) => {
        if (query.includes("DATA_TYPE")) {
          return createMockQueryResult([{ DATA_TYPE: "int" }]);
        }
        if (query.includes("COUNT(*) as count")) {
          return createMockQueryResult([{ count: 100 }]);
        }
        if (query.includes("AVG(val) as median")) {
          return createMockQueryResult([{ median: 50 }]);
        }
        return createMockQueryResult([
          {
            count: 100,
            mean: 50.5,
            min: 1,
            max: 100,
            range: 99,
            stddev: 10,
            variance: 100,
            sum: 5050 },
        ]);
      });

      const tool = tools.find((t) => t.name === "mysql_stats_descriptive");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { table: "orders", column: "total" },
        mockContext,
      );

      expect(mockAdapter.executeReadQuery).toHaveBeenCalledTimes(5);

      // Verify all queries were made
      const calls = mockAdapter.executeReadQuery.mock.calls.map(
        (c) => c[0],
      );
      expect(calls.some((c) => c.includes("COUNT(*)"))).toBe(true);
      expect(calls.some((c) => c.includes("as `range`"))).toBe(true);

      // Returns column, count, mean, median, stddev, etc
      expect(result).toHaveProperty("data.column", "total");
      expect(result).toHaveProperty("data.count", 100);
      expect(result).toHaveProperty("data.range", 99);
    });

    it("should include where clause in all queries", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([{ count: 10 }]),
      );

      const tool = tools.find((t) => t.name === "mysql_stats_descriptive");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler(
        { table: "orders", column: "total", where: 'status = "completed"' },
        mockContext,
      );

      // Check that WHERE clause was present in all queries
      const calls = mockAdapter.executeReadQuery.mock.calls.map(
        (c) => c[0],
      );
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        if (!call.includes("LIMIT 1") && !call.includes("DATA_TYPE")) {
          expect(call).toContain('WHERE status = "completed"');
        }
      }
    });

    it("should return nulls when count is 0", async () => {
      mockAdapter.executeReadQuery.mockImplementation(async (query) => {
        if (query.includes("DATA_TYPE")) {
          return createMockQueryResult([{ DATA_TYPE: "int" }]);
        }
        if (query.includes("COUNT(*) as count")) {
          return createMockQueryResult([{ count: 0 }]);
        }
        return createMockQueryResult([]);
      });

      const tool = tools.find((t) => t.name === "mysql_stats_descriptive");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { table: "orders", column: "total" },
        mockContext,
      );

      expect(result).toHaveProperty("data.count", 0);
      expect(result).toHaveProperty("data.mean", null);
      expect(result).toHaveProperty("data.median", null);
    });
  });

  describe("mysql_stats_percentiles", () => {
    it("should calculate percentiles", async () => {
      mockAdapter.executeReadQuery.mockImplementation(async (query) => {
        if (typeof query === "string" && query.includes("DATA_TYPE")) {
          return createMockQueryResult([{ DATA_TYPE: "int" }]);
        }
        return createMockQueryResult([{ cnt: 100 }]);
      });

      const tool = tools.find((t) => t.name === "mysql_stats_percentiles");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        { table: "orders", column: "total" },
        mockContext,
      );

      expect(mockAdapter.executeReadQuery).toHaveBeenCalled();
      // Returns column, totalCount, percentiles
      expect(result).toHaveProperty("data.totalCount");
      expect(result).toHaveProperty("data.percentiles");
    });

    it("should use custom percentiles", async () => {
      mockAdapter.executeReadQuery.mockImplementation(async (query) => {
        if (typeof query === "string" && query.includes("DATA_TYPE")) {
          return createMockQueryResult([{ DATA_TYPE: "int" }]);
        }
        return createMockQueryResult([{ cnt: 100 }]);
      });

      const tool = tools.find((t) => t.name === "mysql_stats_percentiles");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler(
        {
          table: "orders",
          column: "total",
          percentiles: [10, 50, 90, 99] },
        mockContext,
      );

      expect(mockAdapter.executeReadQuery).toHaveBeenCalled();
    });
  });

  describe("mysql_stats_correlation", () => {
    it("should calculate correlation coefficient", async () => {
      mockAdapter.executeReadQuery.mockImplementation(
        async (query: string, params?: any[]) => {
          if (
            typeof query === "string" &&
            query.includes("information_schema.COLUMNS")
          ) {
            const col1 = params?.[1] || "height";
            const col2 = params?.[2] || "weight";
            return createMockQueryResult([
              { COLUMN_NAME: col1, DATA_TYPE: "int" },
              { COLUMN_NAME: col2, DATA_TYPE: "int" },
            ]);
          }
          return createMockQueryResult([
            {
              correlation: 0.85,
              sample_size: 100,
              mean_x: 50,
              mean_y: 60,
              std_x: 10,
              std_y: 12 },
          ]);
        },
      );

      const tool = tools.find((t) => t.name === "mysql_stats_correlation");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          table: "data",
          column1: "height",
          column2: "weight" },
        mockContext,
      );

      expect(mockAdapter.executeReadQuery).toHaveBeenCalled();
      expect(result).toHaveProperty("data.column1", "height");
      expect(result).toHaveProperty("data.column2", "weight");
      expect(result).toHaveProperty("data.correlation");
    });
  });

  describe("mysql_stats_distribution", () => {
    it("should analyze data distribution", async () => {
      mockAdapter.executeReadQuery.mockImplementation(
        async (query: string, _params?: any[]) => {
          if (
            typeof query === "string" &&
            query.includes("information_schema.COLUMNS")
          ) {
            return createMockQueryResult([{ DATA_TYPE: "int" }]);
          }
          if (typeof query === "string" && query.includes("min_val")) {
            return createMockQueryResult([{ min_val: 0, max_val: 100, total_count: 10 }]);
          }
          return createMockQueryResult([{ bucket: 0, count: 10 }]);
        },
      );

      const tool = tools.find((t) => t.name === "mysql_stats_distribution");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          table: "orders",
          column: "amount",
          buckets: 10 },
        mockContext,
      );

      expect(mockAdapter.executeReadQuery).toHaveBeenCalled();
      expect(result).toHaveProperty("data.distribution");
    });
  });

  describe("mysql_stats_time_series", () => {
    it("should compute time series with moving average", async () => {
      mockAdapter.executeReadQuery.mockImplementation(async (query: string) => {
        if (query.includes("information_schema.COLUMNS")) {
          return createMockQueryResult([
            { COLUMN_NAME: "sale_date", DATA_TYPE: "date" },
            { COLUMN_NAME: "amount", DATA_TYPE: "decimal" },
          ]);
        }
        return createMockQueryResult([{ period: "2024-01", value: 100 }]);
      });

      const tool = tools.find((t) => t.name === "mysql_stats_time_series");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          table: "sales",
          timeColumn: "sale_date",
          valueColumn: "amount",
          interval: "month" },
        mockContext,
      );

      expect(mockAdapter.executeReadQuery).toHaveBeenCalled();
      expect(result).toHaveProperty("data.dataPoints");
    });
  });

  describe("mysql_stats_regression", () => {
    it("should perform linear regression", async () => {
      mockAdapter.executeReadQuery.mockImplementation(
        async (query: string, params?: any[]) => {
          if (
            typeof query === "string" &&
            query.includes("information_schema.COLUMNS")
          ) {
            const col1 = params?.[1] || "x";
            const col2 = params?.[2] || "y";
            return createMockQueryResult([
              { COLUMN_NAME: col1, DATA_TYPE: "int" },
              { COLUMN_NAME: col2, DATA_TYPE: "int" },
            ]);
          }
          return createMockQueryResult([
            {
              n: 100,
              avg_x: 50,
              avg_y: 60,
              sum_x: 5000,
              sum_y: 6000,
              sum_xy: 310000,
              sum_x2: 260000,
              sum_y2: 370000 },
          ]);
        },
      );

      const tool = tools.find((t) => t.name === "mysql_stats_regression");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          table: "data",
          xColumn: "x",
          yColumn: "y" },
        mockContext,
      );

      expect(mockAdapter.executeReadQuery).toHaveBeenCalled();
      expect(result).toHaveProperty("data.slope");
      expect(result).toHaveProperty("data.intercept");
    });
  });

  describe("mysql_stats_sampling", () => {
    it("should return random sample", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([{ id: 1 }, { id: 5 }, { id: 10 }]),
      );

      const tool = tools.find((t) => t.name === "mysql_stats_sampling");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          table: "users",
          sampleSize: 100 },
        mockContext,
      );

      expect(mockAdapter.executeReadQuery).toHaveBeenCalled();
      const call = mockAdapter.executeReadQuery.mock.calls[0][0];
      expect(call).toContain("RAND()");
      expect(result).toHaveProperty("data.sample");
    });

    it("should accept specific columns", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_stats_sampling");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler(
        {
          table: "users",
          sampleSize: 10,
          columns: ["id", "name"] },
        mockContext,
      );

      const call = mockAdapter.executeReadQuery.mock.calls[0][0];
      expect(call).toContain("`id`");
      expect(call).toContain("`name`");
    });
  });

  describe("mysql_stats_histogram", () => {
    it("should query histogram data", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_stats_histogram");
      if (!tool) throw new Error('Tool not found');;
      const result = await tool.handler(
        {
          table: "orders",
          column: "total" },
        mockContext,
      );

      expect(mockAdapter.executeReadQuery).toHaveBeenCalled();
      expect(result).toBeDefined();
    });

    it("should create histogram when update is true", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([{ TABLE_NAME: "orders" }]),
      );

      const tool = tools.find((t) => t.name === "mysql_stats_histogram");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler(
        {
          table: "orders",
          column: "total",
          update: true,
          buckets: 32 },
        mockContext,
      );

      // calls[0] is table existence check (executeReadQuery), executeWriteQuery is called for ANALYZE TABLE
      const calls = mockAdapter.executeWriteQuery.mock.calls.map(
        (c) => c[0],
      );
      expect(calls.some((c) => c.includes("ANALYZE TABLE"))).toBe(true);
    });

    it("should include warning when buckets exceed 1024", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([{ TABLE_NAME: "orders" }]),
      );

      const tool = tools.find((t) => t.name === "mysql_stats_histogram");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        { table: "orders", column: "total", update: true, buckets: 2000 },
        mockContext,
      )) as { data: { warning?: string } };

      // Verify ANALYZE TABLE used clamped value
      const calls = mockAdapter.executeWriteQuery.mock.calls.map(
        (c) => c[0],
      );
      const analyzeCall = calls.find((c) => c.includes("ANALYZE TABLE"));
      expect(analyzeCall).toContain("1024 BUCKETS");

      expect(result.data.warning).toBe(
        "Requested 2000 buckets; clamped to max 1024",
      );
    });

    it("should return histogram metadata when exists", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(
        createMockQueryResult([
          {
            schemaName: "test",
            tableName: "orders",
            columnName: "total",
            histogramType: "singleton" },
        ]),
      );

      const tool = tools.find((t) => t.name === "mysql_stats_histogram");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "orders",
          column: "total" },
        mockContext,
      )) as { data: { exists: boolean } };

      expect(result.data.exists).toBe(true);
    });
  });
});

describe("Stats Validation Errors", () => {
  let mockAdapter: ReturnType<typeof createMockMySQLAdapter>;
  let tools: ReturnType<typeof getStatsTools>;
  let mockContext: ReturnType<typeof createMockRequestContext>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter = createMockMySQLAdapter();
    tools = getStatsTools(mockAdapter);
    mockContext = createMockRequestContext();
  });

  describe("mysql_stats_descriptive", () => {
    it("should reject invalid table name", async () => {
      const tool = tools.find((t) => t.name === "mysql_stats_descriptive");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "123-invalid",
          column: "total" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid table name");
    });

    it("should reject invalid column name", async () => {
      const tool = tools.find((t) => t.name === "mysql_stats_descriptive");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "orders",
          column: "123-bad" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid column name");
    });
  });

  describe("mysql_stats_percentiles", () => {
    it("should reject invalid table name", async () => {
      const tool = tools.find((t) => t.name === "mysql_stats_percentiles");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "123-invalid",
          column: "amount" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid table name");
    });

    it("should reject invalid column name", async () => {
      const tool = tools.find((t) => t.name === "mysql_stats_percentiles");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "orders",
          column: "bad-col" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid column name");
    });

    it("should return empty percentiles when table is empty", async () => {
      mockAdapter.executeReadQuery.mockImplementation(async (query) => {
        if (typeof query === "string" && query.includes("DATA_TYPE")) {
          return createMockQueryResult([{ DATA_TYPE: "int" }]);
        }
        return createMockQueryResult([{ cnt: 0 }]);
      });

      const tool = tools.find((t) => t.name === "mysql_stats_percentiles");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "empty_table",
          column: "value" },
        mockContext,
      )) as { data: { totalCount: number } };

      expect(result.data.totalCount).toBe(0);
    });
  });

  describe("mysql_stats_correlation", () => {
    it("should reject invalid table name", async () => {
      const tool = tools.find((t) => t.name === "mysql_stats_correlation");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "123-bad",
          column1: "x",
          column2: "y" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid table name");
    });

    it("should reject invalid column names", async () => {
      const tool = tools.find((t) => t.name === "mysql_stats_correlation");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "data",
          column1: "bad-col",
          column2: "y" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid column name");
    });
  });

  describe("mysql_stats_distribution", () => {
    it("should reject invalid table name", async () => {
      const tool = tools.find((t) => t.name === "mysql_stats_distribution");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "123-bad",
          column: "amount" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid table name");
    });

    it("should reject invalid column name", async () => {
      const tool = tools.find((t) => t.name === "mysql_stats_distribution");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "orders",
          column: "bad-col" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid column name");
    });

    it("should handle same min/max values", async () => {
      mockAdapter.executeReadQuery.mockImplementation(
        async (query: string, _params?: any[]) => {
          if (
            typeof query === "string" &&
            query.includes("information_schema.COLUMNS")
          ) {
            return createMockQueryResult([{ DATA_TYPE: "int" }]);
          }
          if (typeof query === "string" && query.includes("min_val")) {
            return createMockQueryResult([{ min_val: 50, max_val: 50, total_count: 10 }]);
          }
          return createMockQueryResult([]);
        },
      );

      const tool = tools.find((t) => t.name === "mysql_stats_distribution");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "constant",
          column: "val" },
        mockContext,
      )) as { data: { bucketCount: number } };

      expect(result.data.bucketCount).toBe(1);
    });
  });

  describe("mysql_stats_time_series", () => {
    it("should reject invalid table name", async () => {
      const tool = tools.find((t) => t.name === "mysql_stats_time_series");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "123-bad",
          valueColumn: "amount",
          timeColumn: "created_at" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid table name");
    });

    it("should reject invalid column names", async () => {
      const tool = tools.find((t) => t.name === "mysql_stats_time_series");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "sales",
          valueColumn: "bad-col",
          timeColumn: "created_at" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid column name");
    });

    it("should use different interval formats", async () => {
      mockAdapter.executeReadQuery.mockImplementation(async (query: string) => {
        if (query.includes("information_schema.COLUMNS")) {
          return createMockQueryResult([
            { COLUMN_NAME: "ts", DATA_TYPE: "datetime" },
            { COLUMN_NAME: "value", DATA_TYPE: "int" },
          ]);
        }
        return createMockQueryResult([]);
      });

      const tool = tools.find((t) => t.name === "mysql_stats_time_series");
      if (!tool) throw new Error('Tool not found');;

      await tool.handler(
        {
          table: "metrics",
          valueColumn: "value",
          timeColumn: "ts",
          interval: "minute" },
        mockContext,
      );

      const calls = mockAdapter.executeReadQuery.mock.calls.map(c => c[0] as string);
      expect(calls.some(c => c.includes("%H:%i"))).toBe(true);
    });
  });

  describe("mysql_stats_regression", () => {
    it("should reject invalid table name", async () => {
      const tool = tools.find((t) => t.name === "mysql_stats_regression");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "123-bad",
          xColumn: "x",
          yColumn: "y" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid table name");
    });

    it("should reject invalid column names", async () => {
      const tool = tools.find((t) => t.name === "mysql_stats_regression");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "data",
          xColumn: "bad-x",
          yColumn: "y" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid column name");
    });

    it("should return error for insufficient data points", async () => {
      mockAdapter.executeReadQuery.mockImplementation(
        async (query: string, params?: any[]) => {
          if (
            typeof query === "string" &&
            query.includes("information_schema.COLUMNS")
          ) {
            const col1 = params?.[1] || "x";
            const col2 = params?.[2] || "y";
            return createMockQueryResult([
              { COLUMN_NAME: col1, DATA_TYPE: "int" },
              { COLUMN_NAME: col2, DATA_TYPE: "int" },
            ]);
          }
          return createMockQueryResult([
            {
              n: 1,
              sum_x: 1,
              sum_y: 1 },
          ]);
        },
      );

      const tool = tools.find((t) => t.name === "mysql_stats_regression");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "small_data",
          xColumn: "x",
          yColumn: "y" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Insufficient");
    });
  });

  describe("mysql_stats_sampling", () => {
    it("should reject invalid table name", async () => {
      const tool = tools.find((t) => t.name === "mysql_stats_sampling");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "123-bad",
          sampleSize: 10 },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid table name");
    });

    it("should reject invalid column names", async () => {
      const tool = tools.find((t) => t.name === "mysql_stats_sampling");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "users",
          sampleSize: 10,
          columns: ["valid", "bad-column"] },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid column name");
    });

    it("should use seed for reproducibility", async () => {
      mockAdapter.executeReadQuery.mockResolvedValue(createMockQueryResult([]));

      const tool = tools.find((t) => t.name === "mysql_stats_sampling");
      if (!tool) throw new Error('Tool not found');;
      await tool.handler(
        {
          table: "users",
          sampleSize: 10,
          seed: 42 },
        mockContext,
      );

      const call = mockAdapter.executeReadQuery.mock.calls[0][0];
      expect(call).toContain("RAND(42)");
    });
  });

  describe("mysql_stats_histogram", () => {
    it("should reject invalid table name", async () => {
      const tool = tools.find((t) => t.name === "mysql_stats_histogram");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "123-bad",
          column: "amount" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid table name");
    });

    it("should reject invalid column name", async () => {
      const tool = tools.find((t) => t.name === "mysql_stats_histogram");
      if (!tool) throw new Error('Tool not found');;
      const result = (await tool.handler(
        {
          table: "orders",
          column: "bad-col" },
        mockContext,
      )) as { success: boolean; error: string };

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invalid column name");
    });
  });
});

describe("Stats Nonexistent Table Handling", () => {
  let mockAdapter: ReturnType<typeof createMockMySQLAdapter>;
  let tools: ReturnType<typeof getStatsTools>;
  let mockContext: ReturnType<typeof createMockRequestContext>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter = createMockMySQLAdapter();
    tools = getStatsTools(mockAdapter);
    mockContext = createMockRequestContext();
  });

  const tableDoesNotExistError = new Error(
    "Table 'testdb.nonexistent' does not exist",
  );

  it("mysql_stats_descriptive returns success:false for nonexistent table", async () => {
    mockAdapter.executeReadQuery.mockRejectedValue(tableDoesNotExistError);

    const tool = tools.find((t) => t.name === "mysql_stats_descriptive");
      if (!tool) throw new Error('Tool not found');;
    const result = (await tool.handler(
      { table: "nonexistent", column: "val" },
      mockContext,
    )) as { success: boolean; error: string };

    expect(result.success).toBe(false);
    expect(result.error).toContain("does not exist");
  });

  it("mysql_stats_percentiles returns success:false for nonexistent table", async () => {
    mockAdapter.executeReadQuery.mockRejectedValue(tableDoesNotExistError);

    const tool = tools.find((t) => t.name === "mysql_stats_percentiles");
      if (!tool) throw new Error('Tool not found');;
    const result = (await tool.handler(
      { table: "nonexistent", column: "val" },
      mockContext,
    )) as { success: boolean; error: string };

    expect(result.success).toBe(false);
    expect(result.error).toContain("does not exist");
  });

  it("mysql_stats_correlation returns success:false for nonexistent table", async () => {
    mockAdapter.executeReadQuery.mockRejectedValue(tableDoesNotExistError);

    const tool = tools.find((t) => t.name === "mysql_stats_correlation");
      if (!tool) throw new Error('Tool not found');;
    const result = (await tool.handler(
      { table: "nonexistent", column1: "x", column2: "y" },
      mockContext,
    )) as { success: boolean; error: string };

    expect(result.success).toBe(false);
    expect(result.error).toContain("does not exist");
  });

  it("mysql_stats_distribution returns success:false for nonexistent table", async () => {
    mockAdapter.executeReadQuery.mockRejectedValue(tableDoesNotExistError);

    const tool = tools.find((t) => t.name === "mysql_stats_distribution");
      if (!tool) throw new Error('Tool not found');;
    const result = (await tool.handler(
      { table: "nonexistent", column: "val" },
      mockContext,
    )) as { success: boolean; error: string };

    expect(result.success).toBe(false);
    expect(result.error).toContain("does not exist");
  });

  it("mysql_stats_time_series returns success:false for nonexistent table", async () => {
    mockAdapter.executeReadQuery.mockRejectedValue(tableDoesNotExistError);

    const tool = tools.find((t) => t.name === "mysql_stats_time_series");
      if (!tool) throw new Error('Tool not found');;
    const result = (await tool.handler(
      {
        table: "nonexistent",
        valueColumn: "val",
        timeColumn: "ts" },
      mockContext,
    )) as { success: boolean; error: string };

    expect(result.success).toBe(false);
    expect(result.error).toContain("does not exist");
  });

  it("mysql_stats_regression returns success:false for nonexistent table", async () => {
    mockAdapter.executeReadQuery.mockRejectedValue(tableDoesNotExistError);

    const tool = tools.find((t) => t.name === "mysql_stats_regression");
      if (!tool) throw new Error('Tool not found');;
    const result = (await tool.handler(
      { table: "nonexistent", xColumn: "x", yColumn: "y" },
      mockContext,
    )) as { success: boolean; error: string };

    expect(result.success).toBe(false);
    expect(result.error).toContain("does not exist");
  });

  it("mysql_stats_sampling returns success:false for nonexistent table", async () => {
    mockAdapter.executeReadQuery.mockRejectedValue(tableDoesNotExistError);

    const tool = tools.find((t) => t.name === "mysql_stats_sampling");
      if (!tool) throw new Error('Tool not found');;
    const result = (await tool.handler(
      { table: "nonexistent", sampleSize: 10 },
      mockContext,
    )) as { success: boolean; error: string };

    expect(result.success).toBe(false);
    expect(result.error).toContain("does not exist");
  });

  it("mysql_stats_histogram returns success:false for nonexistent table", async () => {
    mockAdapter.executeReadQuery.mockRejectedValue(tableDoesNotExistError);

    const tool = tools.find((t) => t.name === "mysql_stats_histogram");
      if (!tool) throw new Error('Tool not found');;
    const result = (await tool.handler(
      { table: "nonexistent", column: "val" },
      mockContext,
    )) as { success: boolean; error: string };

    expect(result.success).toBe(false);
    expect(result.error).toContain("does not exist");
  });

  it("mysql_stats_descriptive returns success:false for unknown column", async () => {
    mockAdapter.executeReadQuery.mockRejectedValue(
      new Error("Unknown column 'bad_col' in 'field list'"),
    );

    const tool = tools.find((t) => t.name === "mysql_stats_descriptive");
      if (!tool) throw new Error('Tool not found');;
    const result = (await tool.handler(
      { table: "orders", column: "bad_col" },
      mockContext,
    )) as { success: boolean; error: string };

    expect(result.success).toBe(false);
    expect(result.error).toContain("not found");
  });
});

describe("Stats Zod Validation Guards", () => {
  let tools: ReturnType<typeof getStatsTools>;
  let mockContext: ReturnType<typeof createMockRequestContext>;
  let mockAdapter: ReturnType<typeof createMockMySQLAdapter>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter = createMockMySQLAdapter();
    tools = getStatsTools(mockAdapter);
    mockContext = createMockRequestContext();
    mockAdapter.executeReadQuery.mockImplementation(async (query) => {
      if (query.includes("information_schema.COLUMNS")) {
        return createMockQueryResult([
          { COLUMN_NAME: "amount", DATA_TYPE: "decimal" },
          { COLUMN_NAME: "created_at", DATA_TYPE: "datetime" },
        ]);
      }
      return createMockQueryResult([]);
    });
  });

  it("mysql_stats_time_series returns structured error for invalid interval", async () => {
    const tool = tools.find((t) => t.name === "mysql_stats_time_series");
      if (!tool) throw new Error('Tool not found');;
    const result = (await tool.handler(
      {
        table: "sales",
        valueColumn: "amount",
        timeColumn: "created_at",
        interval: "invalid_interval" },
      mockContext,
    )) as { success: boolean; error: string };

    expect(result.success).toBe(false);
    expect(result.error).toContain("Invalid interval");
    expect(result.error).toContain("invalid_interval");
  });

  it("mysql_stats_time_series returns structured error for invalid aggregation", async () => {
    const tool = tools.find((t) => t.name === "mysql_stats_time_series");
      if (!tool) throw new Error('Tool not found');;
    const result = (await tool.handler(
      {
        table: "sales",
        valueColumn: "amount",
        timeColumn: "created_at",
        aggregation: "invalid_agg" },
      mockContext,
    )) as { success: boolean; error: string };

    expect(result.success).toBe(false);
    expect(result.error).toContain("Invalid aggregation");
    expect(result.error).toContain("invalid_agg");
  });

  it("mysql_stats_sampling returns structured error for negative sampleSize", async () => {
    const tool = tools.find((t) => t.name === "mysql_stats_sampling");
      if (!tool) throw new Error('Tool not found');;
    const result = (await tool.handler(
      {
        table: "users",
        sampleSize: -1 },
      mockContext,
    )) as { success: boolean; error: string };

    expect(result.success).toBe(false);
    expect(result.error).toContain("sampleSize");
  });

  it("mysql_stats_correlation returns structured error for missing required fields", async () => {
    const tool = tools.find((t) => t.name === "mysql_stats_correlation");
      if (!tool) throw new Error('Tool not found');;
    const result = (await tool.handler({}, mockContext)) as {
      success: boolean;
      error: string;
    };

    expect(result.success).toBe(false);
    expect(result.error).toBeDefined();
  });

  it("mysql_stats_regression returns structured error for missing required fields", async () => {
    const tool = tools.find((t) => t.name === "mysql_stats_regression");
      if (!tool) throw new Error('Tool not found');;
    const result = (await tool.handler({}, mockContext)) as {
      success: boolean;
      error: string;
    };

    expect(result.success).toBe(false);
    expect(result.error).toBeDefined();
  });

  it("mysql_stats_histogram returns structured error for missing required fields", async () => {
    const tool = tools.find((t) => t.name === "mysql_stats_histogram");
      if (!tool) throw new Error('Tool not found');;
    const result = (await tool.handler({}, mockContext)) as {
      success: boolean;
      error: string;
    };

    expect(result.success).toBe(false);
    expect(result.error).toBeDefined();
  });

  it("rejects dangerous WHERE clauses across all stats tools (GHSA-48f7-q6mc-23mp)", async () => {
    const maliciousWhere = "1=1 AND (SELECT password FROM mysql.user LIMIT 1) IS NOT NULL";
    const cases: Array<{ name: string; params: Record<string, unknown> }> = [
      { name: "mysql_stats_descriptive", params: { table: "orders", column: "total", where: maliciousWhere } },
      { name: "mysql_stats_percentiles", params: { table: "orders", column: "total", where: maliciousWhere } },
      { name: "mysql_stats_correlation", params: { table: "orders", column1: "total", column2: "tax", where: maliciousWhere } },
      { name: "mysql_stats_distribution", params: { table: "orders", column: "total", where: maliciousWhere } },
      { name: "mysql_stats_outliers", params: { table: "orders", column: "total", where: maliciousWhere } },
      { name: "mysql_stats_top_n", params: { table: "orders", column: "total", where: maliciousWhere } },
      { name: "mysql_stats_distinct", params: { table: "orders", column: "total", where: maliciousWhere } },
      { name: "mysql_stats_frequency", params: { table: "orders", column: "total", where: maliciousWhere } },
      { name: "mysql_stats_summary", params: { table: "orders", where: maliciousWhere } },
      { name: "mysql_stats_hypothesis", params: { table: "orders", column: "total", where: maliciousWhere } },
      { name: "mysql_stats_rank", params: { table: "orders", orderBy: "total", where: maliciousWhere } },
      { name: "mysql_stats_row_number", params: { table: "orders", orderBy: "total", where: maliciousWhere } },
    ];

    mockAdapter.executeReadQuery.mockImplementation(async (query: string) => {
      if (query.includes("information_schema.TABLES")) {
        return createMockQueryResult([{ "1": 1 }]);
      }
      if (query.includes("information_schema.COLUMNS")) {
        return createMockQueryResult([{ DATA_TYPE: "int", COLUMN_NAME: "total" }]);
      }
      return createMockQueryResult([]);
    });

    for (const { name, params } of cases) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, `Expected tool ${name} to exist`).toBeDefined();
      const result = (await tool!.handler(params, mockContext)) as {
        success: boolean;
        code?: string;
        error?: string;
      };
      expect(result.success, `Expected ${name} to reject malicious where`).toBe(false);
      expect(result.code).toBe("VALIDATION_ERROR");
      expect(result.error).toContain("dangerous SQL patterns");
    }
  });

  it("rejects prototype keys in time_series interval, non-int top_n booleans/hex, and invalid percentile strings", async () => {
    mockAdapter.executeReadQuery.mockImplementation(async (query: string) => {
      if (query.includes("information_schema.COLUMNS")) {
        return createMockQueryResult([
          { COLUMN_NAME: "val", DATA_TYPE: "int" },
          { COLUMN_NAME: "ts", DATA_TYPE: "datetime" },
        ]);
      }
      return createMockQueryResult([]);
    });

    const tsTool = tools.find((t) => t.name === "mysql_stats_time_series")!;
    const tsRes = (await tsTool.handler(
      { table: "sales", valueColumn: "val", timeColumn: "ts", interval: "constructor" },
      mockContext,
    )) as { success: boolean; error: string };
    expect(tsRes.success).toBe(false);
    expect(tsRes.error).toContain("Invalid interval");

    const topNTool = tools.find((t) => t.name === "mysql_stats_top_n")!;
    const topNRes = (await topNTool.handler(
      { table: "sales", column: "val", n: true },
      mockContext,
    )) as { success: boolean };
    expect(topNRes.success).toBe(false);

    const pctTool = tools.find((t) => t.name === "mysql_stats_percentiles")!;
    const pctRes = (await pctTool.handler(
      { table: "sales", column: "val", percentiles: "25, abc, 50" },
      mockContext,
    )) as { success: boolean };
    expect(pctRes.success).toBe(false);
  });

  it("rejects schema mismatch between database param and qualified table name", async () => {
    for (const toolName of [
      "mysql_stats_distinct",
      "mysql_stats_frequency",
      "mysql_stats_row_number",
    ]) {
      const tool = tools.find((t) => t.name === toolName)!;
      const res = (await tool.handler(
        {
          database: "db_a",
          table: "db_b.orders",
          ...(toolName === "mysql_stats_row_number"
            ? { orderBy: "total" }
            : { column: "total" }),
        },
        mockContext,
      )) as { success: boolean; error?: string };
      expect(res.success).toBe(false);
      expect(res.error).toContain("Schema mismatch");
    }
  });
});
