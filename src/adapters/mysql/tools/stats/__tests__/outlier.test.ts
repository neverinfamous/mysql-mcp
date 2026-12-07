import { describe, it, expect, vi, beforeEach } from "vitest";
import { createStatsOutliersTool } from "../outlier.js";
import {
  createMockMySQLAdapter,
  createMockQueryResult,
  createMockRequestContext } from "../../../../../__tests__/mocks/index.js";

describe("Outliers Tool", () => {
  let mockAdapter: ReturnType<typeof createMockMySQLAdapter>;
  let mockContext: ReturnType<typeof createMockRequestContext>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter = createMockMySQLAdapter();
    mockContext = createMockRequestContext();
  });

  describe("createStatsOutliersTool", () => {
    let tool: ReturnType<typeof createStatsOutliersTool>;

    beforeEach(() => {
      tool = createStatsOutliersTool(mockAdapter);
    });

    it("should detect outliers using Z-score", async () => {
      mockAdapter.executeReadQuery.mockImplementation(async (query: string) => {
        if (query.includes("information_schema.TABLES")) return createMockQueryResult([{ 1: 1, DATA_TYPE: "int" }]);
        if (query.includes("DATA_TYPE")) return createMockQueryResult([{ DATA_TYPE: "int" }]);
        if (query.includes("AVG(")) {
          return createMockQueryResult([
            { mean: 10, stddev: 2, total_count: 100, outlier_value: 20 },
          ]);
        }
        return createMockQueryResult([]);
      });

      const result = await tool.handler(
        { table: "data", column: "val", method: "zscore", threshold: 3 },
        mockContext,
      );

      expect((result as Record<string, unknown>).success).toBe(true);
      const data = (result as Record<string, unknown>).data;
      expect(data.method).toBe("zscore");
      expect(data.outliers.length).toBe(1);
      expect(data.outliers[0].value).toBe(20);
      expect(data.stats.lowerBound).toBe(4);
      expect(data.stats.upperBound).toBe(16);
    });

    it("should handle z-score with zero stddev", async () => {
      mockAdapter.executeReadQuery.mockImplementation(async (query: string) => {
        if (query.includes("information_schema.TABLES")) return createMockQueryResult([{ 1: 1, DATA_TYPE: "int" }]);
        if (query.includes("DATA_TYPE")) return createMockQueryResult([{ DATA_TYPE: "int" }]);
        if (query.includes("AVG(")) {
          return createMockQueryResult([
            { mean: 10, stddev: 0, total_count: 100, outlier_value: null },
          ]);
        }
        return createMockQueryResult([]);
      });

      const result = await tool.handler(
        { table: "data", column: "val", method: "zscore", threshold: 3 },
        mockContext,
      );

      expect((result as Record<string, unknown>).success).toBe(false);
      expect((result as Record<string, unknown>).error).toContain("zero variance");
    });

    it("should detect outliers using IQR", async () => {
      mockAdapter.executeReadQuery.mockImplementation(async (query: string) => {
        if (query.includes("information_schema.TABLES")) return createMockQueryResult([{ 1: 1, DATA_TYPE: "int" }]);
        if (query.includes("DATA_TYPE")) return createMockQueryResult([{ DATA_TYPE: "int" }]);
        if (query.includes("ROW_NUMBER()")) {
          return createMockQueryResult([
            { total_count: 100, q1: 10, q3: 20, outlier_value: 40 },
          ]);
        }
        return createMockQueryResult([]);
      });

      const result = await tool.handler(
        { table: "data", column: "val", method: "iqr", threshold: 1.5 },
        mockContext,
      );

      expect((result as Record<string, unknown>).success).toBe(true);
      const data = (result as Record<string, unknown>).data;
      expect(data.method).toBe("iqr");
      expect(data.stats.q1).toBe(10);
      expect(data.stats.q3).toBe(20);
      expect(data.stats.iqr).toBe(10);
      expect(data.stats.lowerBound).toBe(-5);
      expect(data.stats.upperBound).toBe(35);
      expect(data.outliers.length).toBe(1);
      expect(data.outliers[0].value).toBe(40);
    });

    it("should handle empty tables for IQR", async () => {
      mockAdapter.executeReadQuery.mockImplementation(async (query: string) => {
        if (query.includes("information_schema.TABLES")) return createMockQueryResult([{ 1: 1, DATA_TYPE: "int" }]);
        if (query.includes("DATA_TYPE")) return createMockQueryResult([{ DATA_TYPE: "int" }]);
        if (query.includes("ROW_NUMBER()")) {
          return createMockQueryResult([{ total_count: 0, q1: null, q3: null, outlier_value: null }]);
        }
        return createMockQueryResult([]);
      });

      const result = await tool.handler(
        { table: "data", column: "val", method: "iqr" },
        mockContext,
      );

      expect((result as Record<string, unknown>).success).toBe(false);
      expect((result as Record<string, unknown>).error).toContain("Insufficient data");
    });
  });
});
