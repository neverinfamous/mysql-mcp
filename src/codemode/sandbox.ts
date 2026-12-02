/**
 * mysql-mcp - Code Mode Sandbox & Pool
 *
 * Sandboxed execution environment using isolated-vm with AST validation.
 */

import { createHash } from "node:crypto";
import type ivm from "isolated-vm";
import * as acorn from "acorn";
import {
  DEFAULT_SANDBOX_OPTIONS,
  DEFAULT_POOL_OPTIONS,
  type SandboxOptions,
  type PoolOptions,
  type SandboxResult,
} from "./types.js";
import { logger } from "../utils/logger.js";
import { isRecord } from "../utils/type-guards.js";
import { ValidationError, PoolError } from "../types/modules/errors.js";
import { executeMysqlIsolate } from "./sandbox-ivm.js";

const GROUP_NAME_REGEX = /^[a-zA-Z0-9_]+$/;
const astHashCache = new Set<string>();
const MAX_AST_CACHE_SIZE = 500;
const MAX_ACCUMULATED_LOGS = 2000;

const FORBIDDEN_IDENTIFIERS = new Set([
  "process",
  "require",
  "global",
  "globalThis",
  "eval",
  "Function",
  "Proxy",
  "Reflect",
  "WebAssembly",
  "SharedArrayBuffer",
  "Symbol",
  "import",
]);

const FORBIDDEN_MEMBER_PROPS = new Set([
  "constructor",
  "__proto__",
  "prototype",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

function checkObjectPatternProps(n: Record<string, unknown>): void {
  const properties = n["properties"];
  if (!Array.isArray(properties)) return;
  for (const prop of properties) {
    if (!isRecord(prop)) continue;
    const p = prop;
    if (p["type"] !== "Property") continue;
    const key = p["key"];
    if (!isRecord(key)) continue;
    const k = key;
    const computed = p["computed"] === true;
    let name: string | null = null;
    if (!computed && k["type"] === "Identifier" && typeof k["name"] === "string") {
      name = k["name"];
    } else if (k["type"] === "Literal" && typeof k["value"] === "string") {
      name = k["value"];
    } else if (computed && k["type"] === "TemplateLiteral") {
      const quasis = k["quasis"];
      const exprs = k["expressions"];
      if (
        Array.isArray(exprs) &&
        exprs.length === 0 &&
        Array.isArray(quasis) &&
        quasis.length === 1
      ) {
        const q: unknown = quasis[0];
        const qValue = isRecord(q) ? q["value"] : undefined;
        const cooked = isRecord(qValue) ? qValue["cooked"] : undefined;
        if (typeof cooked === "string") name = cooked;
      }
    }
    if (name !== null && FORBIDDEN_MEMBER_PROPS.has(name)) {
      throw new ValidationError(`Property access to '${name}' is forbidden.`);
    }
  }
}

function checkMemberProperty(n: Record<string, unknown>): void {
  const prop = n["property"];
  if (!isRecord(prop)) return;
  const computed = n["computed"] === true;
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
  if (computed && prop["type"] === "TemplateLiteral") {
    const quasis = prop["quasis"];
    const exprs = prop["expressions"];
    if (
      Array.isArray(exprs) &&
      exprs.length === 0 &&
      Array.isArray(quasis) &&
      quasis.length === 1
    ) {
      const q: unknown = quasis[0];
      const qValue = isRecord(q) ? q["value"] : undefined;
      const val = isRecord(qValue) ? qValue["cooked"] : undefined;
      if (typeof val === "string" && FORBIDDEN_MEMBER_PROPS.has(val)) {
        throw new ValidationError(`Property access to '${val}' is forbidden.`);
      }
    }
  }
}

function validateAstNode(
  node: unknown,
  parentType?: string,
  parentKey?: string,
  parentComputed?: boolean,
): void {
  if (!isRecord(node)) {
    return;
  }
  const n = node;
  const nodeType = typeof n["type"] === "string" ? n["type"] : "";

  if (
    nodeType === "WithStatement" ||
    nodeType === "ImportExpression" ||
    nodeType === "MetaProperty"
  ) {
    const label =
      nodeType === "WithStatement"
        ? "with"
        : nodeType === "ImportExpression"
          ? "import()"
          : "import.meta";
    throw new ValidationError(`'${label}' is forbidden in sandbox code.`);
  }

  if (nodeType === "MemberExpression") {
    checkMemberProperty(n);
  } else if (nodeType === "ObjectPattern") {
    checkObjectPatternProps(n);
  }

  const isNonComputedPropertyKey =
    (parentComputed !== true &&
      ((parentType === "MemberExpression" && parentKey === "property") ||
        (parentType === "Property" && parentKey === "key") ||
        (parentType === "MethodDefinition" && parentKey === "key")));

  if (
    nodeType === "Identifier" &&
    !isNonComputedPropertyKey &&
    typeof n["name"] === "string" &&
    FORBIDDEN_IDENTIFIERS.has(n["name"])
  ) {
    throw new ValidationError(`Access to '${n["name"]}' is forbidden.`);
  }

  const ownComputed = n["computed"] === true;
  for (const [key, value] of Object.entries(n)) {
    if (key !== "loc" && key !== "start" && key !== "end") {
      if (Array.isArray(value)) {
        for (const item of value) {
          validateAstNode(item, nodeType, key, ownComputed);
        }
      } else {
        validateAstNode(value, nodeType, key, ownComputed);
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

  private validateApiBindings(apiBindings: Record<string, unknown>): SandboxResult | null {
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
    return null;
  }

  private validateAstOrError(code: string): SandboxResult | null {
    try {
      const wrappedCode = `async function __wrapper() { ${code} }`;
      const codeHash = createHash("sha256").update(wrappedCode, "utf8").digest("hex");
      if (!astHashCache.has(codeHash)) {
        const ast = acorn.parse(wrappedCode, { ecmaVersion: "latest", sourceType: "script" });
        validateAstNode(ast);
        if (astHashCache.size >= MAX_AST_CACHE_SIZE) {
          const firstKey = astHashCache.values().next().value;
          if (firstKey !== undefined) astHashCache.delete(firstKey);
        }
        astHashCache.add(codeHash);
      }
      return null;
    } catch (e: unknown) {
      return {
        success: false,
        error: "Code validation failed: " + (e instanceof Error ? e.message : String(e)),
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: false,
        metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
      };
    }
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

    this.accumulatedLogs = [];
    const bindingError = this.validateApiBindings(apiBindings);
    if (bindingError) return bindingError;

    const astError = this.validateAstOrError(code);
    if (astError) return astError;

    const requestedTimeout = timeoutMs ?? this.options.timeoutMs;
    const finiteTimeout = Number.isFinite(requestedTimeout)
      ? Math.trunc(requestedTimeout)
      : this.options.timeoutMs;
    const effectiveTimeout = Math.min(Math.max(1, finiteTimeout), this.options.timeoutMs);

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
      ivmLib, code, apiBindings, effectiveTimeout, this.options.memoryLimitMb,
    );

    const remaining = Math.max(0, MAX_ACCUMULATED_LOGS - this.accumulatedLogs.length);
    if (remaining > 0) {
      this.accumulatedLogs.push(...rawResult.logs.slice(0, remaining));
    }
    return { ...rawResult, logs: [...this.accumulatedLogs] };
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
  private disposed = false;
  private readonly idlePool: CodeModeSandbox[] = [];
  private static ivmPromise: Promise<typeof ivm | null> | null = null;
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
  }

  async execute(
    code: string,
    apiBindings: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<SandboxResult> {
    if (this.disposed) {
      throw new PoolError("Sandbox pool has been disposed");
    }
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
      if (!this.disposed && this.idlePool.length < 4 && sandbox.isHealthy()) {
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
    this.disposed = true;
    this.cleanup();
  }
}
