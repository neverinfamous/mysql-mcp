/**
 * mysql-mcp - Code Mode Sandbox & Pool
 *
 * Sandboxed execution environment using isolated-vm with AST validation.
 */

import type ivm from "isolated-vm";
import * as acorn from "acorn";
import {
  DEFAULT_SANDBOX_OPTIONS,
  DEFAULT_POOL_OPTIONS,
  type SandboxOptions,
  type PoolOptions,
  type SandboxResult,
} from "./types.js";
import { ValidationError, PoolError } from "../types/modules/errors.js";
import { executeMysqlIsolate } from "./sandbox-ivm.js";

const GROUP_NAME_REGEX = /^[a-zA-Z0-9_]+$/;
const astCache = new Map<string, acorn.Node>();
const MAX_AST_CACHE_SIZE = 500;

const FORBIDDEN_IDENTIFIERS = new Set([
  "process",
  "require",
  "global",
  "globalThis",
  "eval",
  "Function",
]);

const FORBIDDEN_MEMBER_PROPS = new Set([
  "constructor",
  "__proto__",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

function validateAstNode(
  node: unknown,
  parentType?: string,
  parentKey?: string,
): void {
  if (node === null || node === undefined || typeof node !== "object") {
    return;
  }
  const n = node as Record<string, unknown>;
  const nodeType = typeof n["type"] === "string" ? n["type"] : "";

  if (nodeType === "WithStatement") {
    throw new ValidationError(
      "'with' statements are forbidden in sandbox code.",
    );
  }

  if (
    nodeType === "MemberExpression" &&
    typeof n["property"] === "object" &&
    n["property"] !== null
  ) {
    const computed = n["computed"] === true;
    const prop = n["property"] as Record<string, unknown>;
    if (
      !computed &&
      prop["type"] === "Identifier" &&
      typeof prop["name"] === "string" &&
      FORBIDDEN_MEMBER_PROPS.has(prop["name"])
    ) {
      throw new ValidationError(
        `Property access to '${prop["name"]}' is forbidden.`,
      );
    }
    if (
      computed &&
      prop["type"] === "Literal" &&
      typeof prop["value"] === "string" &&
      FORBIDDEN_MEMBER_PROPS.has(prop["value"])
    ) {
      throw new ValidationError(
        `Property access to '${prop["value"]}' is forbidden.`,
      );
    }
  }

  const isNonComputedPropertyKey =
    (parentType === "MemberExpression" && parentKey === "property") ||
    (parentType === "Property" && parentKey === "key") ||
    (parentType === "MethodDefinition" && parentKey === "key");

  if (
    nodeType === "Identifier" &&
    !isNonComputedPropertyKey &&
    typeof n["name"] === "string" &&
    FORBIDDEN_IDENTIFIERS.has(n["name"])
  ) {
    throw new ValidationError(`Access to '${n["name"]}' is forbidden.`);
  }

  for (const [key, value] of Object.entries(n)) {
    if (key !== "loc" && key !== "start" && key !== "end") {
      if (Array.isArray(value)) {
        for (const item of value) {
          validateAstNode(item, nodeType, key);
        }
      } else {
        validateAstNode(value, nodeType, key);
      }
    }
  }
}

export class CodeModeSandbox {
  private readonly options: Required<SandboxOptions>;
  private disposed = false;
  private accumulatedLogs: string[] = [];

  private constructor(options: Required<SandboxOptions>) {
    this.options = options;
  }

  static create(options?: SandboxOptions): CodeModeSandbox {
    const opts: Required<SandboxOptions> = {
      ...DEFAULT_SANDBOX_OPTIONS,
      ...options,
    };
    return new CodeModeSandbox(opts);
  }

  async execute(
    code: string,
    apiBindings: Record<string, unknown>,
    timeoutMs?: number,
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

    for (const groupName of Object.keys(apiBindings)) {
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

    try {
      const wrappedCode = `async function __wrapper() { ${code} }`;
      if (!astCache.has(wrappedCode)) {
        const ast = acorn.parse(wrappedCode, {
          ecmaVersion: "latest",
          sourceType: "script",
        });
        validateAstNode(ast);
        if (astCache.size >= MAX_AST_CACHE_SIZE) {
          const firstKey = astCache.keys().next().value;
          if (firstKey) astCache.delete(firstKey);
        }
        astCache.set(wrappedCode, ast);
      }
    } catch (e: unknown) {
      return {
        success: false,
        error:
          "Code validation failed: " +
          (e instanceof Error ? e.message : String(e)),
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: false,
        metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
      };
    }

    const effectiveTimeout = timeoutMs ?? this.options.timeoutMs;
    let ivmLib: typeof ivm | null = null;
    try {
      await SandboxPool.initialize();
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

    const rawResult = await executeMysqlIsolate(
      ivmLib,
      code,
      apiBindings,
      effectiveTimeout,
      this.options.memoryLimitMb,
    );

    this.accumulatedLogs.push(...rawResult.logs);
    return {
      ...rawResult,
      logs: [...this.accumulatedLogs],
    };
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
  }
}

export class SandboxPool {
  private readonly options: Required<PoolOptions>;
  private readonly sandboxOptions: Required<SandboxOptions>;
  private inUseCount = 0;
  private readonly idlePool: CodeModeSandbox[] = [];
  private static ivmPromise: Promise<typeof ivm> | null = null;
  private static cachedIvmLib: typeof ivm | null = null;

  constructor(poolOptions?: PoolOptions, sandboxOptions?: SandboxOptions) {
    this.options = { ...DEFAULT_POOL_OPTIONS, ...poolOptions };
    this.sandboxOptions = { ...DEFAULT_SANDBOX_OPTIONS, ...sandboxOptions };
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
      .catch(() => null as unknown as typeof ivm);
    const lib = await SandboxPool.ivmPromise;
    if (lib !== null) {
      SandboxPool.cachedIvmLib = lib;
    }
  }

  async initialize(): Promise<void> {
    await SandboxPool.initialize();
  }

  async execute(
    code: string,
    apiBindings: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<SandboxResult> {
    if (!SandboxPool.cachedIvmLib) {
      await SandboxPool.initialize();
    }

    if (this.inUseCount >= this.options.maxInstances) {
      throw new PoolError(
        `Sandbox pool exhausted (max ${this.options.maxInstances})`,
      );
    }

    this.inUseCount++;
    let sandbox = this.idlePool.pop();

    if (sandbox === undefined) {
      sandbox = CodeModeSandbox.create(this.sandboxOptions);
    } else {
      sandbox.clearConsoleOutput();
    }

    try {
      return await sandbox.execute(code, apiBindings, timeoutMs);
    } finally {
      this.inUseCount--;
      if (this.idlePool.length < 4 && sandbox.isHealthy()) {
        this.idlePool.push(sandbox);
      } else {
        sandbox.dispose();
      }
    }
  }

  cleanup(): void {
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
    this.cleanup();
  }
}
