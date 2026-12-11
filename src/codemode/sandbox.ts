/**
 * mysql-mcp - Code Mode Sandbox & Pool
 *
 * Sandboxed execution environment using isolated-vm with AST validation.
 */

import type ivm from "isolated-vm";
import {
  DEFAULT_SANDBOX_OPTIONS as DEFAULT_SANDBOX_OPTIONS_IMPORTED,
  DEFAULT_POOL_OPTIONS as DEFAULT_POOL_OPTIONS_IMPORTED,
  type SandboxOptions,
  type PoolOptions,
  type SandboxResult,
} from "./types.js";

const localDefaultSandboxOptions = DEFAULT_SANDBOX_OPTIONS_IMPORTED;
const localDefaultPoolOptions = DEFAULT_POOL_OPTIONS_IMPORTED;
import type { SandboxExecuteOptions } from "./sandbox-factory.js";
import { logger } from "../utils/logger.js";
import { PoolError } from "../types/modules/errors.js";
import { executeMysqlIsolate } from "./sandbox-ivm.js";
import {
  disposeWarmIsolateEnv,
  prewarmIsolateEnv,
  type WarmIsolateEnv,
} from "./sandbox-ivm-runner.js";
import { validateAstOrError } from "./ast-validator.js";

const GROUP_NAME_REGEX = /^[a-zA-Z0-9_]+$/;
const MAX_ACCUMULATED_LOGS = 2000;

const validatedFrozenBindings = new WeakSet();

export class CodeModeSandbox {
  private readonly options: Required<SandboxOptions>;
  private disposed = false;
  private accumulatedLogs: string[] = [];
  private warmEnvPromise: Promise<WarmIsolateEnv | null> | null = null;
  private prewarmTimer: ReturnType<typeof setImmediate> | null = null;
  private prewarmResolve: ((env: WarmIsolateEnv | null) => void) | null = null;

  private constructor(options: Required<SandboxOptions>) {
    this.options = options;
  }

  static create(options?: SandboxOptions): CodeModeSandbox {
    const opts: Required<SandboxOptions> = {
      ...localDefaultSandboxOptions,
      ...options,
    };
    return new CodeModeSandbox(opts);
  }

  private validateApiBindings(apiBindings: Record<string, unknown>): SandboxResult | null {
    const frozen = Object.isFrozen(apiBindings);
    if (frozen && validatedFrozenBindings.has(apiBindings)) {
      return null;
    }
    for (const groupName in apiBindings) {
      if (!Object.hasOwn(apiBindings, groupName)) continue;
      if (
        !GROUP_NAME_REGEX.test(groupName) ||
        groupName === "__proto__" ||
        groupName === "constructor" ||
        groupName === "prototype"
      ) {
        return {
          success: false,
          error: `Security Error: Invalid tool group name '${groupName}'`,
          code: "VALIDATION_ERROR",
          category: "validation",
          recoverable: false,
          metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
        };
      }
    }
    if (frozen) {
      validatedFrozenBindings.add(apiBindings);
    }
    return null;
  }

  async execute(
    code: string,
    apiBindings: Record<string, unknown>,
    timeoutMs?: number,
    options?: SandboxExecuteOptions,
  ): Promise<SandboxResult> {
    if (this.disposed) {
      return {
        success: false,
        error: "Sandbox has been disposed",
        code: "INTERNAL_ERROR",
        category: "internal",
        recoverable: false,
        metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
      };
    }

    this.accumulatedLogs = [];
    const bindingError = this.validateApiBindings(apiBindings);
    if (bindingError) return bindingError;

    if (options?.skipAstValidation !== true) {
      const astError = validateAstOrError(code);
      if (astError) return astError;
    }

    const requestedTimeout = timeoutMs ?? this.options.timeoutMs;
    const finiteTimeout = Number.isFinite(requestedTimeout)
      ? Math.trunc(requestedTimeout)
      : this.options.timeoutMs;
    const effectiveTimeout = Math.min(Math.max(1, finiteTimeout), this.options.timeoutMs);

    let ivmLib: typeof ivm | null = null;
    try {
      if (!SandboxPool.hasLoadedIvmLib()) {
        await SandboxPool.initialize();
      }
      ivmLib = SandboxPool.getIvmLib();
    } catch {
      // isolated-vm unavailable
    }

    if (!ivmLib) {
      return {
        success: false,
        error:
          "Security Error: isolated-vm native bindings failed to load. Code Mode strict isolation is enabled and node:vm fallback is prohibited.",
        code: "INTERNAL_ERROR",
        category: "internal",
        recoverable: false,
        metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
      };
    }

    // [INVARIANT]: Clear warmEnvPromise before executeMysqlIsolate (which disposes the isolate in finally) to prevent double-dispose or concurrent reuse.
    let warmEnv = this.warmEnvPromise;
    this.warmEnvPromise = null;
    if (this.prewarmTimer !== null) {
      clearImmediate(this.prewarmTimer);
      this.prewarmTimer = null;
      const resolvePending = this.prewarmResolve;
      this.prewarmResolve = null;
      if (resolvePending !== null) resolvePending(null);
      warmEnv = null;
    }

    const rawResult = await executeMysqlIsolate(
      ivmLib,
      code,
      apiBindings,
      effectiveTimeout,
      this.options.memoryLimitMb,
      undefined,
      this.options.cpuLimitMs,
      warmEnv,
    );

    const nextLogs =
      rawResult.logs.length > MAX_ACCUMULATED_LOGS
        ? rawResult.logs.slice(0, MAX_ACCUMULATED_LOGS)
        : rawResult.logs;
    this.accumulatedLogs = nextLogs;
    return { ...rawResult, logs: nextLogs };
  }

  prewarm(): void {
    if (this.disposed || this.warmEnvPromise !== null || !SandboxPool.hasLoadedIvmLib()) {
      return;
    }
    const ivmLib = SandboxPool.getIvmLib();
    let resolveDeferred: (env: WarmIsolateEnv | null) => void = () => undefined;
    this.warmEnvPromise = new Promise<WarmIsolateEnv | null>((resolve) => {
      resolveDeferred = resolve;
    });
    this.prewarmResolve = resolveDeferred;
    // [INVARIANT]: Defer synchronous new ivmLib.Isolate() off the caller's finally/settlement path.
    this.prewarmTimer = setImmediate(() => {
      this.prewarmTimer = null;
      this.prewarmResolve = null;
      if (this.disposed) {
        resolveDeferred(null);
        return;
      }
      prewarmIsolateEnv(ivmLib, this.options.memoryLimitMb)
        .then((env) => {
          if (this.disposed && env !== null) {
            disposeWarmIsolateEnv(env);
            resolveDeferred(null);
            return;
          }
          resolveDeferred(env);
        })
        .catch(() => {
          resolveDeferred(null);
        });
    });
    this.prewarmTimer.unref();
  }

  async prepareWarm(): Promise<void> {
    if (this.disposed) return;
    if (!SandboxPool.hasLoadedIvmLib()) {
      await SandboxPool.initialize();
    }
    if (this.prewarmTimer !== null) {
      clearImmediate(this.prewarmTimer);
      this.prewarmTimer = null;
      const resolvePending = this.prewarmResolve;
      this.prewarmResolve = null;
      if (resolvePending !== null) resolvePending(null);
      this.warmEnvPromise = null;
    }
    if (this.warmEnvPromise === null) {
      const ivmLib = SandboxPool.getIvmLib();
      this.warmEnvPromise = prewarmIsolateEnv(ivmLib, this.options.memoryLimitMb)
        .then((env) => {
          if (this.disposed && env !== null) {
            disposeWarmIsolateEnv(env);
            return null;
          }
          return env;
        })
        .catch(() => null);
    }
    await this.warmEnvPromise;
  }

  getConsoleOutput(): string[] {
    return [...this.accumulatedLogs];
  }

  clearConsoleOutput(): void {
    this.accumulatedLogs = [];
  }

  isHealthy(): boolean {
    return !this.disposed;
  }

  dispose(): void {
    this.disposed = true;
    this.accumulatedLogs = [];
    if (this.prewarmTimer !== null) {
      clearImmediate(this.prewarmTimer);
      this.prewarmTimer = null;
    }
    if (this.prewarmResolve !== null) {
      const resolvePending = this.prewarmResolve;
      this.prewarmResolve = null;
      resolvePending(null);
    }
    const pending = this.warmEnvPromise;
    this.warmEnvPromise = null;
    if (pending !== null) {
      void pending.then((env) => {
        if (env !== null) {
          disposeWarmIsolateEnv(env);
        }
      });
    }
  }
}

export class SandboxPool {
  private readonly options: Required<PoolOptions>;
  private readonly sandboxOptions: Required<SandboxOptions>;
  private inUseCount = 0;
  private disposed = false;
  private readonly idlePool: CodeModeSandbox[] = [];
  private readonly idleTimers = new Map<CodeModeSandbox, NodeJS.Timeout>();
  private static ivmPromise: Promise<typeof ivm | null> | null = null;
  private static cachedIvmLib: typeof ivm | null = null;

  constructor(poolOptions?: PoolOptions, sandboxOptions?: SandboxOptions) {
    this.options = { ...localDefaultPoolOptions, ...poolOptions };
    this.sandboxOptions = { ...localDefaultSandboxOptions, ...sandboxOptions };
  }

  private clearIdleTimer(sandbox: CodeModeSandbox): void {
    const timer = this.idleTimers.get(sandbox);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.idleTimers.delete(sandbox);
    }
  }

  private scheduleIdleEviction(sandbox: CodeModeSandbox): void {
    this.clearIdleTimer(sandbox);
    if (this.options.idleTimeoutMs <= 0 || this.idlePool.length <= this.options.minInstances) {
      return;
    }
    const timer = setTimeout(() => {
      this.idleTimers.delete(sandbox);
      if (this.disposed || this.idlePool.length <= this.options.minInstances) {
        return;
      }
      const idx = this.idlePool.indexOf(sandbox);
      if (idx !== -1) {
        this.idlePool.splice(idx, 1);
        sandbox.dispose();
      }
    }, this.options.idleTimeoutMs);
    timer.unref();
    this.idleTimers.set(sandbox, timer);
  }

  static hasLoadedIvmLib(): boolean {
    return SandboxPool.cachedIvmLib !== null;
  }

  static getIvmLib(): typeof ivm {
    if (!SandboxPool.cachedIvmLib) {
      throw new Error("ivmLib not initialized");
    }
    return SandboxPool.cachedIvmLib;
  }

  static async initialize(): Promise<void> {
    SandboxPool.ivmPromise ??= import("isolated-vm")
      .then((m) => m.default)
      .catch((err: unknown) => {
        logger.error("Failed to load isolated-vm native bindings", {
          error: err instanceof Error ? err : new Error(String(err)),
        });
        SandboxPool.ivmPromise = null;
        return null;
      });
    const lib = await SandboxPool.ivmPromise;
    if (lib !== null) {
      SandboxPool.cachedIvmLib = lib;
    }
  }

  async initialize(): Promise<void> {
    this.disposed = false;
    await SandboxPool.initialize();
    if (this.disposed) {
      return;
    }
    const warmTarget = Math.min(this.options.minInstances, this.options.maxInstances);
    const newlyWarmed: CodeModeSandbox[] = [];
    while (this.idlePool.length < warmTarget) {
      const sb = CodeModeSandbox.create(this.sandboxOptions);
      this.idlePool.push(sb);
      newlyWarmed.push(sb);
    }
    if (newlyWarmed.length > 0) {
      await Promise.all(newlyWarmed.map((sb) => sb.prepareWarm()));
    }
  }

  async execute(
    code: string,
    apiBindings: Record<string, unknown>,
    timeoutMs?: number,
    options?: SandboxExecuteOptions,
  ): Promise<SandboxResult> {
    if (this.disposed) {
      throw new PoolError("Sandbox pool has been disposed");
    }
    if (!SandboxPool.cachedIvmLib) {
      await SandboxPool.initialize();
      if (this.disposed) {
        throw new PoolError("Sandbox pool has been disposed");
      }
    }

    if (this.inUseCount >= this.options.maxInstances) {
      throw new PoolError(
        `Sandbox pool exhausted (max ${this.options.maxInstances})`,
      );
    }

    this.inUseCount++;
    let sandbox = this.idlePool.shift();

    if (sandbox === undefined) {
      sandbox = CodeModeSandbox.create(this.sandboxOptions);
    } else {
      this.clearIdleTimer(sandbox);
      sandbox.clearConsoleOutput();
    }

    try {
      return await sandbox.execute(code, apiBindings, timeoutMs, options);
    } finally {
      this.inUseCount--;
      sandbox.clearConsoleOutput();
      const maxIdle = Math.max(this.options.minInstances, Math.min(this.options.maxInstances, 4));
      if (!this.disposed && this.idlePool.length < maxIdle && sandbox.isHealthy()) {
        sandbox.prewarm();
        this.idlePool.push(sandbox);
        this.scheduleIdleEviction(sandbox);
      } else {
        sandbox.dispose();
      }
    }
  }

  cleanup(): void {
    for (const timer of this.idleTimers.values()) {
      clearTimeout(timer);
    }
    this.idleTimers.clear();
    for (const sandbox of this.idlePool) {
      sandbox.dispose();
    }
    this.idlePool.length = 0;
  }

  getStats(): { available: number; inUse: number; max: number; idle: number } {
    return {
      available: Math.max(0, this.options.maxInstances - this.inUseCount),
      inUse: this.inUseCount,
      max: this.options.maxInstances,
      idle: this.idlePool.length,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.cleanup();
  }
}
