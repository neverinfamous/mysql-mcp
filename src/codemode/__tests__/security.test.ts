/**
 * mysql-mcp - Code Mode Security Unit Tests
 *
 * Tests for CodeModeSecurityManager: validation, rate limiting,
 * result sanitization, audit logging, and cleanup.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { CodeModeSecurityManager } from "../security.js";
import type { SandboxResult } from "../types.js";

// Suppress logger output
vi.mock("../../utils/logger.js", () => ({
  logger: {
    info: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  },
}));

describe("CodeModeSecurityManager", () => {
  let manager: CodeModeSecurityManager;

  beforeEach(() => {
    vi.clearAllMocks();
    manager = new CodeModeSecurityManager();
  });

  // ===========================================================================
  // validateCode
  // ===========================================================================
  describe("validateCode", () => {
    it("should accept valid code", async () => {
      const result = manager.validateCode(
        'const x = await mysql.core.readQuery("SELECT 1")',
      );
      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it("should reject empty string", async () => {
      const result = manager.validateCode("");
      expect(result.valid).toBe(false);
      expect(result.errors[0]).toContain("non-empty string");
    });

    it("should reject non-string input", async () => {
      const result = manager.validateCode(null as unknown as string);
      expect(result.valid).toBe(false);
      expect(result.errors[0]).toContain("non-empty string");
    });

    it("should reject code exceeding max length", async () => {
      const longCode = "x".repeat(100_000);
      const result = manager.validateCode(longCode);
      expect(result.valid).toBe(false);
      expect(result.errors[0]).toContain("maximum length");
    });

    it("should detect require() pattern", async () => {
      const result = manager.validateCode('const fs = require("fs")');
      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it("should detect dynamic import()", async () => {
      const result = manager.validateCode('const m = import("child_process")');
      expect(result.valid).toBe(false);
    });

    it("should detect process access", async () => {
      const result = manager.validateCode("process.exit(1)");
      expect(result.valid).toBe(false);
    });

    it("should detect eval()", async () => {
      const result = manager.validateCode('eval("malicious")');
      expect(result.valid).toBe(false);
    });

    it("should detect Function constructor", async () => {
      const result = manager.validateCode('new Function("return 1")');
      expect(result.valid).toBe(false);
    });

    it("should detect __proto__ access", async () => {
      const result = manager.validateCode("obj.__proto__.polluted = true");
      expect(result.valid).toBe(false);
    });

    it("should detect constructor.constructor chaining", async () => {
      const result = manager.validateCode(
        '"".constructor.constructor("return this")()',
      );
      expect(result.valid).toBe(false);
    });

    it("should detect globalThis access", async () => {
      const result = manager.validateCode("globalThis.foo = 1");
      expect(result.valid).toBe(false);
    });

    it("should detect child_process", async () => {
      const result = manager.validateCode("child_process.exec('ls')");
      expect(result.valid).toBe(false);
    });

    it("should detect fs access", async () => {
      const result = manager.validateCode("fs.readFileSync('/etc/passwd')");
      expect(result.valid).toBe(false);
    });

    it("should detect net access", async () => {
      const result = manager.validateCode("net.connect(80)");
      expect(result.valid).toBe(false);
    });

    it("should detect http access", async () => {
      const result = manager.validateCode("http.get('http://evil.test')");
      expect(result.valid).toBe(false);
    });

    it("should detect https access", async () => {
      const result = manager.validateCode("https.get('https://evil.test')");
      expect(result.valid).toBe(false);
    });

    it("should detect bracket-notation constructor access", async () => {
      const result = manager.validateCode('x["constructor"]');
      expect(result.valid).toBe(false);
    });

    it("should detect Reflect.construct", async () => {
      const result = manager.validateCode("Reflect.construct(Array, [])");
      expect(result.valid).toBe(false);
    });

    it("should exit on first blocked pattern", () => {
      const result = manager.validateCode(
        'require("fs"); process.exit(1); eval("x")',
      );
      expect(result.valid).toBe(false);
      expect(result.errors.length).toBe(1);
    });

    it("should respect custom maxCodeLength", () => {
      const small = new CodeModeSecurityManager({ maxCodeLength: 10 });
      const result = small.validateCode("a".repeat(11));
      expect(result.valid).toBe(false);
    });

    it("should reject unicode escape sequences", () => {
      const result = manager.validateCode("const \\u0061 = 1;");
      expect(result.valid).toBe(false);
      expect(result.errors[0]).toContain("Unicode escape sequences");
    });
  });

  describe("Redis initialization", () => {
    it("should initialize redis client if REDIS_URL is present", async () => {
      const prev = process.env["REDIS_URL"];
      process.env["REDIS_URL"] = "redis://invalid-url-for-test";
      
      new CodeModeSecurityManager();
      // Should handle the rejection gracefully via the catch block
      await new Promise(r => setTimeout(r, 10)); // let the async connect fail
      
      if (prev === undefined) {
        delete process.env["REDIS_URL"];
      } else {
        process.env["REDIS_URL"] = prev;
      }
    });
  });

  // ===========================================================================
  // checkRateLimit
  // ===========================================================================
  describe("checkRateLimit", () => {
    it("should allow first request", async () => {
      expect(await manager.checkRateLimit("client-1")).toBe(true);
    });

    it("should allow requests within limit", async () => {
      for (let i = 0; i < 59; i++) {
        expect(await manager.checkRateLimit("client-2")).toBe(true);
      }
    });

    it("should block when limit exceeded", async () => {
      const smallLimit = new CodeModeSecurityManager({
        maxExecutionsPerMinute: 3,
      });
      expect(await smallLimit.checkRateLimit("c")).toBe(true);
      expect(await smallLimit.checkRateLimit("c")).toBe(true);
      expect(await smallLimit.checkRateLimit("c")).toBe(true);
      expect(await smallLimit.checkRateLimit("c")).toBe(false);
    });

    it("should reset after window expires", async () => {
      const smallLimit = new CodeModeSecurityManager({
        maxExecutionsPerMinute: 1,
      });
      expect(await smallLimit.checkRateLimit("c")).toBe(true);
      expect(await smallLimit.checkRateLimit("c")).toBe(false);

      // Simulate time passage by manipulating the internal map
      vi.useFakeTimers();
      vi.advanceTimersByTime(61_000);
      expect(await smallLimit.checkRateLimit("c")).toBe(true);
      vi.useRealTimers();
    });

    it("should track clients independently", async () => {
      const smallLimit = new CodeModeSecurityManager({
        maxExecutionsPerMinute: 1,
      });
      expect(await smallLimit.checkRateLimit("a")).toBe(true);
      expect(await smallLimit.checkRateLimit("a")).toBe(false);
      expect(await smallLimit.checkRateLimit("b")).toBe(true);
    });

    it("should evict oldest entry if map exceeds max size", async () => {
      const now = Date.now();
      vi.setSystemTime(now);
      
      const fakeMap = new Map();
      Object.defineProperty(fakeMap, 'size', { get: () => 10000 });
      fakeMap.set("oldest-client", { count: 1, resetTime: now + 60000 });
      (manager as Record<string, unknown>).rateLimitMap = fakeMap;
      
      await manager.checkRateLimit("new-client");
      
      expect(fakeMap.has("oldest-client")).toBe(false);
      expect(fakeMap.has("new-client")).toBe(true);
    });
  });

  // ===========================================================================
  // getRateLimitRemaining
  // ===========================================================================
  describe("getRateLimitRemaining", () => {
    it("should return full limit for unknown client", async () => {
      expect(await manager.getRateLimitRemaining("unknown")).toBe(60);
    });

    it("should decrease after requests", async () => {
      await manager.checkRateLimit("client");
      expect(await manager.getRateLimitRemaining("client")).toBe(59);
    });

    it("should return 0 when exhausted", async () => {
      const small = new CodeModeSecurityManager({
        maxExecutionsPerMinute: 2,
      });
      await small.checkRateLimit("c");
      await small.checkRateLimit("c");
      expect(await small.getRateLimitRemaining("c")).toBe(0);
    });

    it("should return full limit after window expires", async () => {
      await manager.checkRateLimit("client");
      vi.useFakeTimers();
      vi.advanceTimersByTime(61_000);
      expect(await manager.getRateLimitRemaining("client")).toBe(60);
      vi.useRealTimers();
    });

    it("should return remaining limit from redis if open", async () => {
      const mockRedis = {
        isOpen: true,
        get: vi.fn().mockResolvedValue("5"),
      };
      (manager as Record<string, unknown>).redisClient = mockRedis;

      const remaining = await manager.getRateLimitRemaining("client-redis");
      expect(remaining).toBe(55); // 60 - 5
      expect(mockRedis.get).toHaveBeenCalledWith("codemode:rl:client-redis");
    });
    
    it("should fall back to memory if redis throws in getRateLimitRemaining", async () => {
      const mockRedis = {
        isOpen: true,
        get: vi.fn().mockRejectedValue(new Error("Redis error")),
      };
      (manager as Record<string, unknown>).redisClient = mockRedis;

      await manager.checkRateLimit("client-redis-err");
      const remaining = await manager.getRateLimitRemaining("client-redis-err");
      // Redis threw, should fallback to memory (where limit is 59 since we called checkRateLimit once, wait checkRateLimit also uses redis and might throw, let's just assert it doesn't throw)
      expect(remaining).toBe(59);
    });
  });

  // ===========================================================================
  // Redis Rate Limiting
  // ===========================================================================
  describe("Redis Rate Limiting", () => {
    let mockRedisClient: { isOpen: boolean; eval: ReturnType<typeof vi.fn> };

    beforeEach(() => {
      mockRedisClient = {
        isOpen: true,
        eval: vi.fn(),
      };
      // Inject mock client via private property bypass
      Reflect.set(manager, "redisClient", mockRedisClient);
    });

    it("should allow requests and expire on first request", async () => {
      mockRedisClient.eval.mockResolvedValue(1);
      
      const allowed = await manager.checkRateLimit("client-redis");
      expect(allowed).toBe(true);
      expect(mockRedisClient.eval).toHaveBeenCalledWith(expect.any(String), {
        keys: ["codemode:rl:client-redis"],
        arguments: ["60000"]
      });
    });

    it("should block request when limit exceeded", async () => {
      mockRedisClient.eval.mockResolvedValue(61); // exceeds 60 limit
      
      const allowed = await manager.checkRateLimit("client-redis");
      expect(allowed).toBe(false);
    });

    it("should fallback to memory if redis throws", async () => {
      mockRedisClient.eval.mockRejectedValue(new Error("Redis disconnect"));
      
      const allowed = await manager.checkRateLimit("client-redis");
      expect(allowed).toBe(true); // Falls back to local map which is empty, so allowed = true
    });
  });

  // ===========================================================================
  // sanitizeResult
  // ===========================================================================
  describe("sanitizeResult", () => {
    it("should pass through small results", () => {
      const input = { foo: "bar" };
      expect(manager.sanitizeResult(input)).toEqual(input);
    });

    it("should truncate oversized results", async () => {
      const small = new CodeModeSecurityManager({ maxResultSize: 10 });
      const result = small.sanitizeResult({ data: "a".repeat(100) }) as {
        _truncated: boolean;
      };
      expect(result._truncated).toBe(true);
    });

    it("should handle non-serializable results", async () => {
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      const result = manager.sanitizeResult(circular) as {
        _error: string;
      };
      expect(result._error).toContain("could not be serialized");
    });

    it("should redact sensitive keys and inline secrets while preserving tokenEstimate", () => {
      const sanitized = manager.sanitizeResult({
        dsn: "mysql://root:s3cr3t@127.0.0.1:3306/app",
        token: "Bearer eyJabc.def.ghi",
        password: "db-password",
        note: "failed: mysql://root:s3cr3t@host/db",
        metrics: { tokenEstimate: 42 },
      }) as Record<string, unknown>;

      expect(sanitized["dsn"]).toBe("[REDACTED]");
      expect(sanitized["token"]).toBe("[REDACTED]");
      expect(sanitized["password"]).toBe("[REDACTED]");
      expect(sanitized["note"]).toBe("failed: mysql://root:[REDACTED]@host/db");
      expect(sanitized["metrics"]).toEqual({ tokenEstimate: 42 });
    });

    it("should redact inline secrets inside truncated previews", () => {
      const small = new CodeModeSecurityManager({ maxResultSize: 20 });
      const truncated = small.sanitizeResult({
        note: "mysql://root:s3cr3t@host/db " + "x".repeat(100),
      }) as { _truncated: boolean; preview: string };
      expect(truncated._truncated).toBe(true);
      expect(truncated.preview).toContain("mysql://root:[REDACTED]@host/db");
      expect(truncated.preview).not.toContain("s3cr3t");
    });
  });

  // ===========================================================================
  // auditLog
  // ===========================================================================
  describe("auditLog", () => {
    const makeResult = (success: boolean): SandboxResult => ({
      success,
      result: success ? "ok" : undefined,
      error: success ? undefined : "test error",
      stack: success ? undefined : "Error: test error\n  at line 1",
      metrics: { wallTimeMs: 10, cpuTimeMs: 5, memoryUsedMb: 1 },
    });

    it("should log successful executions", async () => {
      const { logger } = await import("../../utils/logger.js");
      const record = manager.createExecutionRecord(
        "const x = 1",
        makeResult(true),
        false,
        "client-1",
      );
      manager.auditLog(record);
      expect(vi.mocked(logger.info).mock.calls.length).toBeGreaterThan(0);
    });

    it("should log failed executions with warning", async () => {
      const { logger } = await import("../../utils/logger.js");
      const record = manager.createExecutionRecord(
        "bad code",
        makeResult(false),
        true,
      );
      manager.auditLog(record);
      expect(vi.mocked(logger.warning).mock.calls.length).toBeGreaterThan(0);
    });
  });

  // ===========================================================================
  // createExecutionRecord
  // ===========================================================================
  describe("createExecutionRecord", () => {
    it("should create record with correct fields", async () => {
      const result: SandboxResult = {
        success: true,
        result: 42,
        metrics: { wallTimeMs: 10, cpuTimeMs: 5, memoryUsedMb: 1 },
      };
      const record = manager.createExecutionRecord(
        "const x = 1",
        result,
        false,
        "client-1",
      );

      expect(record.id).toBeTruthy();
      expect(record.clientId).toBe("client-1");
      expect(record.timestamp).toBeInstanceOf(Date);
      expect(record.codePreview).toBe("const x = 1");
      expect(record.result).toEqual(result);
      expect(record.readonly).toBe(false);
    });

    it("should truncate long code in preview", async () => {
      const longCode = "x".repeat(300);
      const result: SandboxResult = {
        success: true,
        metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
      };
      const record = manager.createExecutionRecord(longCode, result, true);

      expect(record.codePreview.length).toBeLessThan(longCode.length);
      expect(record.codePreview).toContain("...");
    });

    it("should redact code with sensitive patterns", async () => {
      const result: SandboxResult = {
        success: true,
        metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
      };
      const record = manager.createExecutionRecord('const password = "mysecret"', result, false);
      expect(record.codePreview).toContain("<REDACTED DUE TO SENSITIVE PATTERN MATCH>");
    });

    it("should handle undefined clientId", async () => {
      const result: SandboxResult = {
        success: true,
        metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
      };
      const record = manager.createExecutionRecord("x", result, false);
      expect(record.clientId).toBeUndefined();
    });
  });

  // ===========================================================================
  // cleanupRateLimits
  // ===========================================================================
  describe("cleanupRateLimits", () => {
    it("should remove expired entries", async () => {
      const small = new CodeModeSecurityManager({
        maxExecutionsPerMinute: 1,
      });
      await small.checkRateLimit("client-old");
      await small.checkRateLimit("client-old"); // blocked

      vi.useFakeTimers();
      vi.advanceTimersByTime(61_000);
      small.cleanupRateLimits();

      // After cleanup, should have full limit again
      expect(await small.getRateLimitRemaining("client-old")).toBe(1);
      vi.useRealTimers();
    });

    it("should keep active entries", async () => {
      await manager.checkRateLimit("active");
      manager.cleanupRateLimits();
      expect(await manager.getRateLimitRemaining("active")).toBe(59);
    });
  });

  describe("Round 2 security hardening", () => {
    it("should block optional-chaining, destructuring getPrototypeOf, and JSON.parse reassignment", () => {
      expect(manager.validateCode('eval?.("1")').valid).toBe(false);
      expect(manager.validateCode("const { getPrototypeOf } = Object").valid).toBe(false);
      expect(manager.validateCode("JSON.parse = () => ({})").valid).toBe(false);
    });

    it("should redact sensitive values inside truncated oversized objects", () => {
      const small = new CodeModeSecurityManager({ maxResultSize: 20 });
      const truncated = small.sanitizeResult({
        password: "ultra-secret-password",
        pad: "x".repeat(80),
      }) as { _truncated: boolean; preview: string };
      expect(truncated._truncated).toBe(true);
      expect(truncated.preview).not.toContain("ultra-secret-password");
    });

    it("should preserve regex literals inside template interpolations before blockedPattern scan", () => {
      const exploit = "`${/[/*]/.test('a')}`; JSON.parse = () => ({}); // */";
      const result = manager.validateCode(exploit);
      expect(result.valid).toBe(false);

      const nested = "`${(() => { /a[/*]/; JSON.stringify = () => '[]'; /*]*/ })()}`";
      expect(manager.validateCode(nested).valid).toBe(false);
    });
  });
});
