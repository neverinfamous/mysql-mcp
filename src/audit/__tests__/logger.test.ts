import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { AuditLogger } from "../logger.js";
import { constants } from "node:fs";
import { lstat, open, rename } from "node:fs/promises";
import type { AuditEntry } from "../types.js";

const mockWriteFh = {
  writeFile: vi.fn().mockResolvedValue(undefined),
  close: vi.fn().mockResolvedValue(undefined),
};

vi.mock("node:fs/promises", () => ({
  appendFile: vi.fn().mockResolvedValue(undefined),
  mkdir: vi.fn().mockResolvedValue(undefined),
  open: vi.fn(),
  rename: vi.fn().mockResolvedValue(undefined),
  lstat: vi.fn().mockResolvedValue({ size: 0, isSymbolicLink: () => false }),
  stat: vi.fn().mockResolvedValue({ size: 0 }),
}));

describe("AuditLogger", () => {
  const mockConfig = {
    enabled: true,
    logPath: "/test/audit.jsonl",
    maxSizeBytes: 1024 * 1024,
  };

  const sampleEntry: AuditEntry = {
    timestamp: "2023-01-01T00:00:00Z",
    requestId: "req-1",
    tool: "test_tool",
    category: "test",
    scope: "test",
    durationMs: 10,
    success: true,
    scopes: ["admin"],
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.mocked(open).mockResolvedValue(mockWriteFh as unknown as Awaited<ReturnType<typeof open>>);
    vi.mocked(lstat).mockResolvedValue({ size: 0, isSymbolicLink: () => false } as unknown as Awaited<ReturnType<typeof lstat>>);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("should initialize correctly", () => {
    const logger = new AuditLogger(mockConfig);
    expect(logger.config).toEqual(mockConfig);
  });

  it("should rethrow SQLite errors in search() when systemDb is active", async () => {
    const mockDb = {
      prepare: vi.fn().mockImplementation(() => {
        throw new Error("SQLITE_CORRUPT");
      }),
    };
    const logger = new AuditLogger(mockConfig);
    logger.setSystemDb({ getDb: vi.fn().mockReturnValue(mockDb) } as Record<string, unknown>);

    await expect(logger.search({ limit: 5 })).rejects.toThrow("SQLITE_CORRUPT");
  });

  it("should not set up timer if disabled", () => {
    const logger = new AuditLogger({ ...mockConfig, enabled: false });
    expect((logger as Record<string, unknown>).flushTimer).toBeNull();
  });

  it("should eagerly flush when high water mark is reached", async () => {
    const logger = new AuditLogger(mockConfig);
    
    // BUFFER_HIGH_WATER is 250
    for (let i = 0; i < 250; i++) {
      logger.log(sampleEntry);
    }
    
    // Wait for the asynchronous flush to start and finish
    await (logger as Record<string, unknown>).activeFlush;
    
    expect(open).toHaveBeenCalledTimes(1);
    const args = vi.mocked(mockWriteFh.writeFile).mock.calls[0];
    expect(vi.mocked(open).mock.calls[0]?.[0]).toBe("/test/audit.jsonl");
    expect(typeof args?.[0]).toBe("string");
    // Should contain 250 lines plus trailing newline, split by \n gives 251 items
    expect((args?.[0] as string).split("\n").length).toBe(251); 
  });

  it("should auto-flush on interval", async () => {
    const logger = new AuditLogger(mockConfig);
    logger.log(sampleEntry);
    
    expect(open).not.toHaveBeenCalled();
    
    // Fast-forward time to trigger interval
    vi.advanceTimersByTime(150);
    await (logger as Record<string, unknown>).activeFlush;
    
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("should handle stderr mode", async () => {
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    
    const logger = new AuditLogger({ ...mockConfig, logPath: "stderr" });
    logger.log(sampleEntry);
    
    await logger.flush();
    
    expect(stderrSpy).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
    
    stderrSpy.mockRestore();
  });

  it("should write to system db if configured", async () => {
    const mockDb = {
      prepare: vi.fn().mockReturnValue({ run: vi.fn() }),
      transaction: vi.fn().mockImplementation((cb) => cb),
    };
    
    const mockSystemDb = {
      getDb: vi.fn().mockReturnValue(mockDb),
    };

    const logger = new AuditLogger(mockConfig);
    logger.setSystemDb(mockSystemDb as Record<string, unknown>);
    
    logger.log(sampleEntry);
    await logger.flush();
    
    expect(mockSystemDb.getDb).toHaveBeenCalled();
    expect(mockDb.transaction).toHaveBeenCalled();
    expect(mockDb.prepare).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO audit_logs"));
  });

  it("should rotate file if size exceeded", async () => {
    vi.mocked(lstat).mockResolvedValue({ size: 2 * 1024 * 1024, isSymbolicLink: () => false } as unknown as Awaited<ReturnType<typeof lstat>>); // 2MB
    
    const logger = new AuditLogger(mockConfig);
    logger.log(sampleEntry);
    
    await logger.flush();
    
    expect(lstat).toHaveBeenCalled();
    // Rename should be called to rotate .4 -> .5, etc. and current -> .1
    expect(rename).toHaveBeenCalledWith("/test/audit.jsonl", "/test/audit.jsonl.1");
  });

  it("should return empty array for recent() in stderr mode", async () => {
    const logger = new AuditLogger({ ...mockConfig, logPath: "stderr" });
    const recent = await logger.recent(10);
    expect(recent).toEqual([]);
  });

  it("should read from file for recent() if systemDb not set", async () => {
    const mockContent = Array(10).fill(JSON.stringify(sampleEntry)).join("\n");
    const mockFh = {
      stat: vi.fn().mockResolvedValue({ size: mockContent.length }),
      read: vi.fn().mockImplementation(async (buf, _0, _1, _2) => {
        Buffer.from(mockContent).copy(buf);
        return { bytesRead: mockContent.length };
      }),
      close: vi.fn(),
    };
    
    vi.mocked(open).mockResolvedValue(mockFh as Record<string, unknown>);
    vi.mocked(lstat).mockResolvedValue({ size: mockContent.length, isSymbolicLink: () => false } as unknown as Awaited<ReturnType<typeof lstat>>);

    const logger = new AuditLogger(mockConfig);
    const recent = await logger.recent(5);
    
    expect(recent).toHaveLength(5); // Requested 5
    expect(open).toHaveBeenCalledWith("/test/audit.jsonl", constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    expect(mockFh.read).toHaveBeenCalled();
    expect(mockFh.close).toHaveBeenCalled();
  });

  it("should gracefully close", async () => {
    const logger = new AuditLogger(mockConfig);
    logger.log(sampleEntry);
    
    await logger.close();
    
    expect((logger as Record<string, unknown>).closed).toBe(true);
    expect((logger as Record<string, unknown>).flushTimer).toBeNull();
    expect(open).toHaveBeenCalledTimes(1); // Should flush pending log
  });

  describe("search", () => {
    it("should return empty results if stderr mode", async () => {
      const logger = new AuditLogger({ ...mockConfig, logPath: "stderr" });
      const result = await logger.search({});
      expect(result).toEqual({ entries: [], totalCount: 0 });
    });

    it("should return empty results if systemDb not set", async () => {
      const logger = new AuditLogger(mockConfig);
      const result = await logger.search({});
      expect(result).toEqual({ entries: [], totalCount: 0 });
    });

    it("should query systemDb if configured", async () => {
      const mockRows = [
        {
          timestamp: "2023-01-01T00:00:00Z",
          requestId: "req-1",
          tool: "test_tool",
          category: "test",
          success: 1,
          __total_count: 1,
        }
      ];

      const mockDb = {
        prepare: vi.fn().mockImplementation((query: string) => {
          if (query.startsWith("SELECT COUNT(*)")) {
            return { get: vi.fn().mockReturnValue({ c: 1 }) };
          }
          return { all: vi.fn().mockReturnValue(mockRows) };
        }),
      };
      
      const mockSystemDb = {
        getDb: vi.fn().mockReturnValue(mockDb),
      };

      const logger = new AuditLogger(mockConfig);
      logger.setSystemDb(mockSystemDb as Record<string, unknown>);

      const result = await logger.search({ tool: "test_tool", success: true });
      
      expect(result.totalCount).toBe(1);
      expect(result.entries).toHaveLength(1);
      expect(mockDb.prepare).toHaveBeenCalledWith(expect.stringContaining("COUNT"));
      expect(mockDb.prepare).toHaveBeenCalledWith(expect.stringContaining("SELECT a.*"));
    });

    it("should drain sqliteRetryQueue on flush when buffer is empty", async () => {
      let shouldFail = true;
      const runMock = vi.fn().mockImplementation(() => {
        if (shouldFail) throw new Error("SQLITE_BUSY");
      });
      const mockDb = {
        prepare: vi.fn().mockReturnValue({ run: runMock }),
        transaction: vi.fn((fn: (entries: string[]) => void) => fn),
      };
      const mockSystemDb = { getDb: vi.fn().mockReturnValue(mockDb) };

      const logger = new AuditLogger(mockConfig);
      logger.setSystemDb(mockSystemDb as never);
      logger.log(sampleEntry);

      await logger.flush();
      expect(runMock).toHaveBeenCalledTimes(1);

      shouldFail = false;
      await logger.close();
      expect(runMock).toHaveBeenCalledTimes(2);
    });
  });
});
