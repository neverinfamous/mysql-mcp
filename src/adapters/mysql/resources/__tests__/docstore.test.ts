import { describe, it, expect, vi, beforeEach } from "vitest";
import { createDocstoreResource } from "../docstore.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import {
  createMockMySQLAdapter,
  createMockRequestContext,
  createMockQueryResult,
} from "../../../../__tests__/mocks/index.js";

describe("createDocstoreResource", () => {
  let mockAdapter: ReturnType<typeof createMockMySQLAdapter>;
  let mockContext: ReturnType<typeof createMockRequestContext>;
  let resource: ReturnType<typeof createDocstoreResource>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAdapter = createMockMySQLAdapter();
    mockContext = createMockRequestContext();
    resource = createDocstoreResource(mockAdapter as unknown as MySQLAdapter);
  });

  it("should correctly separate handler logic", () => {
    expect(resource.name).toBe("Document Store Collections");
    expect(typeof resource.handler).toBe("function");
  });

  it("should return correct info when X Plugin is active and collections exist", async () => {
    // Mock X Plugin status & single batched information_schema.COLUMNS queries (executeReadQuery)
    mockAdapter.executeReadQuery
      .mockResolvedValueOnce(createMockQueryResult([{ PLUGIN_STATUS: "ACTIVE" }]))
      .mockResolvedValueOnce(
        createMockQueryResult([
          { TABLE_NAME: "users", COLUMN_NAME: "doc", DATA_TYPE: "json" },
          { TABLE_NAME: "users", COLUMN_NAME: "_id", DATA_TYPE: "varchar" },
          { TABLE_NAME: "settings", COLUMN_NAME: "doc", DATA_TYPE: "json" },
          { TABLE_NAME: "settings", COLUMN_NAME: "_id", DATA_TYPE: "varchar" },
        ]),
      );

    // Mock SHOW TABLE STATUS
    mockAdapter.executeQuery.mockResolvedValueOnce(
      createMockQueryResult([
        { Name: "users", Rows: 100, Data_length: 1024, Index_length: 0 },
        { Name: "settings", Rows: 5, Data_length: 512, Index_length: 0 },
      ]),
    );

    const result = await resource.handler(resource.uri, mockContext);

    expect(result).toEqual({
      xPluginEnabled: true,
      collectionCount: 2,
      collections: [
        { collection_name: "users", row_count: 100, size_bytes: 1024 },
        { collection_name: "settings", row_count: 5, size_bytes: 512 },
      ],
      note: "X Plugin is active - X Protocol available on port 33060",
    });

    expect(mockAdapter.executeReadQuery).toHaveBeenCalledTimes(2);
    expect(mockAdapter.executeQuery).toHaveBeenCalledTimes(1);
  });

  it("should return correct info when X Plugin is INACTIVE", async () => {
    // Mock X Plugin status & COLUMNS queries
    mockAdapter.executeReadQuery
      .mockResolvedValueOnce(createMockQueryResult([{ PLUGIN_STATUS: "INACTIVE" }]))
      .mockResolvedValueOnce(createMockQueryResult([]));

    // Mock SHOW TABLE STATUS (empty)
    mockAdapter.executeQuery.mockResolvedValueOnce(createMockQueryResult([]));

    const result = await resource.handler(resource.uri, mockContext);

    expect(result).toEqual({
      xPluginEnabled: false,
      collectionCount: 0,
      collections: [],
      note: "X Plugin not active - document store limited to SQL access",
    });
  });

  it("should handle undefined rows gracefully", async () => {
    // Mock X Plugin status & COLUMNS queries
    mockAdapter.executeReadQuery
      .mockResolvedValueOnce(createMockQueryResult([{ PLUGIN_STATUS: "ACTIVE" }]))
      .mockResolvedValueOnce(createMockQueryResult([]));

    // Mock SHOW TABLE STATUS returning empty rows
    mockAdapter.executeQuery.mockResolvedValueOnce(createMockQueryResult([]));

    const result = await resource.handler(resource.uri, mockContext);

    expect(result.collectionCount).toBe(0);
    expect(result.collections).toEqual([]);
  });

  it("should handle errors gracefully", async () => {
    mockAdapter.executeQuery.mockRejectedValue(
      new Error("Database unavailable"),
    );

    const result = await resource.handler(resource.uri, mockContext);

    expect(result).toEqual({
      xPluginEnabled: false,
      collectionCount: 0,
      collections: [],
      error: "Unable to retrieve document store information",
    });
  });
});
