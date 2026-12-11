/**
 * mysql-mcp - Code Mode Sandbox Performance Benchmarks
 *
 * Measures VM context creation, sandbox pool lifecycle, MysqlApi binding
 * generation, isolated-vm execution, and security validation using Vitest 5.1.1 bench API.
 *
 * Run: pnpm run bench
 */

import { describe, test, beforeAll, afterAll } from "vitest";
import {
  CodeModeSandbox as CodeModeSandboxImported,
  SandboxPool as SandboxPoolImported,
} from "../../codemode/sandbox.js";
import { createSandboxPool } from "../../codemode/sandbox-factory.js";
import { CodeModeSecurityManager } from "../../codemode/security.js";
import { createMysqlApi } from "../../codemode/api/index.js";
import { MySQLAdapter } from "../../adapters/mysql/mysql-adapter/index.js";
import { logger } from "../../utils/logger.js";

const LocalCodeModeSandbox = CodeModeSandboxImported;
const LocalSandboxPool = SandboxPoolImported;
const localCreateMysqlApi = createMysqlApi;

let benchSink: unknown;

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
    await bench("CodeModeSandbox.create() wrapper allocation", () => {
      const sandbox = LocalCodeModeSandbox.create();
      benchSink = sandbox;
      sandbox.dispose();
    }).run({ iterations: 200, warmupIterations: 5 });

    await bench("CodeModeSandbox.prepareWarm() isolate+context cold start", async () => {
      const sandbox = LocalCodeModeSandbox.create();
      await sandbox.prepareWarm();
      sandbox.dispose();
    }).run({ iterations: 50, warmupIterations: 3 });

    await bench("sandbox dispose() (idempotent)", () => {
      const sandbox = LocalCodeModeSandbox.create();
      sandbox.dispose();
      sandbox.dispose();
    }).run({ iterations: 200, warmupIterations: 5 });
  });

  test("SandboxPool Lifecycle", async ({ bench }) => {
    await bench("pool initialization (minInstances=2)", async () => {
      const pool = new LocalSandboxPool(
        { minInstances: 2, maxInstances: 10, idleTimeoutMs: 60000 },
        { timeoutMs: 30000, memoryLimitMb: 128, cpuLimitMs: 10000 },
      );
      await pool.initialize();
      pool.dispose();
    }).run({ iterations: 50, warmupIterations: 3 });

    const sandboxPool = new LocalSandboxPool(
      { minInstances: 2, maxInstances: 10, idleTimeoutMs: 60000 },
      { timeoutMs: 30000, memoryLimitMb: 128, cpuLimitMs: 10000 },
    );
    await sandboxPool.initialize();
    try {
      await bench("getStats() overhead", () => {
        benchSink = sandboxPool.getStats();
      }).run({ iterations: 5000, warmupIterations: 20 });
    } finally {
      sandboxPool.dispose();
    }
  });

  test("Sandbox & Isolated-VM Execution", async ({ bench }) => {
    const sandbox = LocalCodeModeSandbox.create();
    const ivmPool = createSandboxPool(
      "isolate",
      { minInstances: 2, maxInstances: 4, idleTimeoutMs: 60000 },
      { timeoutMs: 30000, memoryLimitMb: 128, cpuLimitMs: 10000 },
    );
    await ivmPool.initialize();

    try {
      const preflight = await sandbox.execute("return 42;", {});
      if (!preflight.success || preflight.result !== 42) {
        throw new Error("Sandbox preflight failed");
      }

      await bench('trivial code execution ("return 42")', async () => {
        const res = await sandbox.execute("return 42;", {});
        if (!res.success) throw new Error(res.error ?? "Sandbox execution failed");
        benchSink = res.result;
      }).run({ iterations: 100, warmupIterations: 10, time: 5000 });

      await bench("MysqlApi.createSandboxBindings() generation", () => {
        const api = localCreateMysqlApi(adapter, true);
        benchSink = api.createSandboxBindings();
      }).run({ iterations: 500, warmupIterations: 10 });

      const apiBindings = localCreateMysqlApi(adapter, true).createSandboxBindings();

      const livePreflight = await sandbox.execute(
        "const info = await mysql.core.help(); return typeof info;",
        apiBindings,
      );
      if (!livePreflight.success) {
        throw new Error(livePreflight.error ?? "Live bindings preflight failed");
      }

      await bench("CodeModeSandbox execute with live MysqlApi bindings", async () => {
        const res = await sandbox.execute(
          "const info = await mysql.core.help(); return typeof info;",
          apiBindings,
        );
        if (!res.success) throw new Error(res.error ?? "Execute failed");
        benchSink = res.result;
      }).run({ iterations: 50, warmupIterations: 5, time: 5000 });

      await bench("isolated-vm pool execute with live MysqlApi bindings", async () => {
        const res = await ivmPool.execute(
          "const info = await mysql.core.help(); return typeof info;",
          apiBindings,
        );
        if (!res.success) throw new Error(res.error ?? "Pool execute failed");
        benchSink = res.result;
      }).run({ iterations: 50, warmupIterations: 5, time: 5000 });

      let uncachedSeq = 0;
      const uncachedScripts = Array.from(
        { length: 100 },
        (_, i) => `const v${String(i)} = ${String(i)}; return v${String(i)};`,
      );
      await bench("CodeModeSandbox execute uncached code (rotating)", async () => {
        const script = uncachedScripts[uncachedSeq++ % uncachedScripts.length] ?? "return 0;";
        const res = await sandbox.execute(script, {});
        if (!res.success) throw new Error(res.error ?? "Uncached execute failed");
        benchSink = res.result;
      }).run({ iterations: 100, warmupIterations: 5, time: 5000 });

      await bench("console output capture", async () => {
        const res = await sandbox.execute(
          'console.log("test output"); console.warn("warning");',
          {},
        );
        if (!res.success) throw new Error(res.error ?? "Console execute failed");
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
    const uncachedShortVariants = Array.from(
      { length: 600 },
      (_, i) => `const r = await mysql.core.readQuery("SELECT ${String(i)}");`,
    );
    let shortIdx = 0;

    const medium = {
      data: Array.from({ length: 100 }, (_, i) => ({
        id: i,
        name: `user_${String(i)}`,
        email: `user${String(i)}@example.com`,
      })),
    };

    const cachedShort = 'const result = await mysql.core.readQuery("SELECT 1");';
    if (!security.validateCode(cachedShort).valid) {
      throw new Error("validateCode preflight failed");
    }
    if (!security.validateCode(largeCode).valid) {
      throw new Error("validateCode largeCode preflight failed");
    }
    if (security.validateCode('require("fs").readFileSync("/etc/passwd")').valid) {
      throw new Error("validateCode blocked preflight failed");
    }
    const sanitizedPreflight = security.sanitizeResult({ users: [{ id: 1, name: "test" }] });
    if (sanitizedPreflight === undefined) {
      throw new Error("sanitizeResult preflight failed");
    }

    await bench("validateCode() safe short code (cached)", () => {
      benchSink = security.validateCode(cachedShort);
    }).run({ iterations: 5000, warmupIterations: 50 });

    await bench("validateCode() safe short code (uncached)", () => {
      const code = uncachedShortVariants[shortIdx++ % uncachedShortVariants.length] ?? cachedShort;
      benchSink = security.validateCode(code);
    }).run({ iterations: 600, warmupIterations: 20 });

    await bench("validateCode() safe large code (~16KB cached)", () => {
      benchSink = security.validateCode(largeCode);
    }).run({ iterations: 1000, warmupIterations: 10 });

    await bench("validateCode() blocked code (early rejection)", () => {
      benchSink = security.validateCode('require("fs").readFileSync("/etc/passwd")');
    }).run({ iterations: 2000, warmupIterations: 20 });

    let rlSeq = 0;
    await bench("checkRateLimit() throughput", async () => {
      const res = await rateLimitSecManager.checkRateLimit(
        `client-${String(rlSeq++ % 64)}`,
      );
      if (!res) throw new Error("Rate limit unexpectedly rejected");
      benchSink = res;
    }).run({ iterations: 2000, warmupIterations: 20 });

    await bench("sanitizeResult() small payload", () => {
      benchSink = security.sanitizeResult({ users: [{ id: 1, name: "test" }] });
    }).run({ iterations: 3000, warmupIterations: 30 });

    const mediumWithSecret = {
      data: Array.from({ length: 100 }, (_, i) => ({
        id: i,
        name: `user_${String(i)}`,
        apiKey: i === 50 ? "sk_live_secret_value" : "none",
      })),
    };
    const mediumJsonBytes = Buffer.byteLength(JSON.stringify(medium), "utf8");
    const mediumSecretBytes = Buffer.byteLength(JSON.stringify(mediumWithSecret), "utf8");

    await bench("sanitizeResult() medium payload (100 rows)", () => {
      benchSink = security.sanitizeResult(medium);
    }).run({ iterations: 1000, warmupIterations: 10 });

    await bench("sanitizeResultWithBytes() production JSON path (100 rows)", () => {
      benchSink = security.sanitizeResultWithBytes(medium, true, mediumJsonBytes);
    }).run({ iterations: 1000, warmupIterations: 10 });

    await bench("sanitizeResultWithBytes() redacted CoW path (100 rows)", () => {
      benchSink = security.sanitizeResultWithBytes(mediumWithSecret, true, mediumSecretBytes);
    }).run({ iterations: 1000, warmupIterations: 10 });

    void benchSink;
  });
});
