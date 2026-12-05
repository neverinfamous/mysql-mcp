/**
 * mysql-mcp - Code Mode Sandbox Performance Benchmarks
 *
 * Measures VM context creation, sandbox pool lifecycle, MysqlApi binding
 * generation, isolated-vm execution, and security validation using Vitest 5.1.1 bench API.
 *
 * Run: pnpm run bench
 */

import { describe, test, beforeAll, afterAll } from "vitest";
import { CodeModeSandbox, SandboxPool } from "../../codemode/sandbox.js";
import { createSandboxPool } from "../../codemode/sandbox-factory.js";
import { CodeModeSecurityManager } from "../../codemode/security.js";
import { createMysqlApi } from "../../codemode/api/index.js";
import { MySQLAdapter } from "../../adapters/mysql/mysql-adapter/index.js";
import { logger } from "../../utils/logger.js";

describe("Code Mode Benchmarks", () => {
  const security = new CodeModeSecurityManager();
  const rateLimitSecManager = new CodeModeSecurityManager({
    maxExecutionsPerMinute: 100000,
  });
  const adapter = new MySQLAdapter();

  beforeAll(() => {
    logger.setLevel("error");
  });

  afterAll(() => {
    security.destroy();
    rateLimitSecManager.destroy();
  });

  test("Sandbox Creation", async ({ bench }) => {
    await bench("CodeModeSandbox.create() cold start", () => {
      const sandbox = CodeModeSandbox.create();
      sandbox.dispose();
    }).run({ iterations: 200, warmupIterations: 5 });

    await bench("sandbox dispose() (idempotent)", () => {
      const sandbox = CodeModeSandbox.create();
      sandbox.dispose();
      sandbox.dispose();
    }).run({ iterations: 200, warmupIterations: 5 });
  });

  test("SandboxPool Lifecycle", async ({ bench }) => {
    await bench("pool initialization (minInstances=2)", () => {
      const pool = new SandboxPool(
        { minInstances: 2, maxInstances: 10, idleTimeoutMs: 60000 },
        { timeoutMs: 30000, memoryLimitMb: 128, cpuLimitMs: 10000 },
      );
      pool.initialize();
      pool.dispose();
    }).run({ iterations: 100, warmupIterations: 3 });

    const sandboxPool = new SandboxPool(
      { minInstances: 2, maxInstances: 10, idleTimeoutMs: 60000 },
      { timeoutMs: 30000, memoryLimitMb: 128, cpuLimitMs: 10000 },
    );
    sandboxPool.initialize();
    try {
      await bench("getStats() overhead", () => {
        sandboxPool.getStats();
      }).run({ iterations: 5000, warmupIterations: 20 });
    } finally {
      sandboxPool.dispose();
    }
  });

  test("Sandbox & Isolated-VM Execution", async ({ bench }) => {
    const sandbox = CodeModeSandbox.create();
    const ivmPool = createSandboxPool(
      "isolate",
      { minInstances: 1, maxInstances: 4, idleTimeoutMs: 60000 },
      { timeoutMs: 30000, memoryLimitMb: 128, cpuLimitMs: 10000 },
    );
    await ivmPool.initialize();

    try {
      await bench('trivial code execution ("return 42")', async () => {
        await sandbox.execute("return 42;", {});
      }).run({ iterations: 100, warmupIterations: 10, time: 5000 });

      await bench("MysqlApi.createSandboxBindings() generation", () => {
        const api = createMysqlApi(adapter, true);
        void api.createSandboxBindings();
      }).run({ iterations: 500, warmupIterations: 10 });

      const apiBindings = createMysqlApi(adapter, true).createSandboxBindings();

      await bench("CodeModeSandbox execute with live MysqlApi bindings", async () => {
        await sandbox.execute(
          "const info = mysql.core.help(); return typeof info;",
          apiBindings,
        );
      }).run({ iterations: 50, warmupIterations: 5, time: 5000 });

      await bench("isolated-vm pool execute with live MysqlApi bindings", async () => {
        await ivmPool.execute(
          "const info = mysql.core.help(); return typeof info;",
          apiBindings,
        );
      }).run({ iterations: 50, warmupIterations: 5, time: 5000 });

      await bench("console output capture", async () => {
        await sandbox.execute(
          'console.log("test output"); console.warn("warning");',
          {},
        );
        sandbox.clearConsoleOutput();
      }).run({ iterations: 100, warmupIterations: 10, time: 5000 });
    } finally {
      ivmPool.dispose();
      sandbox.dispose();
    }
  });

  test("Security Validation", async ({ bench }) => {
    const lines: string[] = [];
    for (let i = 0; i < 200; i++) {
      lines.push(
        `const result${String(i)} = await mysql.core.readQuery("SELECT * FROM table${String(i)} LIMIT 10");`,
      );
    }
    const largeCode = lines.join("\n");

    const medium = {
      data: Array.from({ length: 100 }, (_, i) => ({
        id: i,
        name: `user_${String(i)}`,
        email: `user${String(i)}@example.com`,
      })),
    };

    await bench("validateCode() safe short code (50 chars)", () => {
      security.validateCode(
        'const result = await mysql.core.readQuery("SELECT 1");',
      );
    }).run({ iterations: 5000, warmupIterations: 50 });

    await bench("validateCode() safe large code (10KB)", () => {
      security.validateCode(largeCode);
    }).run({ iterations: 1000, warmupIterations: 10 });

    await bench("validateCode() blocked code (early rejection)", () => {
      security.validateCode('require("fs").readFileSync("/etc/passwd")');
    }).run({ iterations: 5000, warmupIterations: 50 });

    await bench("checkRateLimit() throughput", () => {
      rateLimitSecManager.checkRateLimit("client-1");
    }).run({ iterations: 5000, warmupIterations: 50 });

    await bench("sanitizeResult() small payload", () => {
      security.sanitizeResult({ users: [{ id: 1, name: "test" }] });
    }).run({ iterations: 3000, warmupIterations: 30 });

    await bench("sanitizeResult() medium payload (100 rows)", () => {
      security.sanitizeResult(medium);
    }).run({ iterations: 1000, warmupIterations: 10 });
  });
});
