/**
 * mysql-mcp - Code Mode Types
 *
 * Type definitions for the sandboxed code execution environment.
 */

import type { ToolGroup } from "../types/index.js";

function parsePositiveIntEnv(
  raw: string | undefined,
  fallback: number,
): number {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return parsed > 0 ? parsed : fallback;
}

/**
 * Options for sandbox execution
 */
export interface SandboxOptions {
  /** Memory limit in MB (default: 128) */
  memoryLimitMb?: number;
  /** Execution timeout in milliseconds (default: 30000) */
  timeoutMs?: number;
  /** CPU time limit in milliseconds (default: 10000) */
  cpuLimitMs?: number;
}

/**
 * Options for the sandbox pool
 */
export interface PoolOptions {
  /** Minimum instances to keep warm (default: 2) */
  minInstances?: number;
  /** Maximum instances in pool (default: 10) */
  maxInstances?: number;
  /** Idle timeout before disposing instance (default: 60000ms) */
  idleTimeoutMs?: number;
}

export const DEFAULT_SANDBOX_OPTIONS: Required<SandboxOptions> = {
  memoryLimitMb: 128,
  timeoutMs: 30000,
  cpuLimitMs: 10000,
};

export const DEFAULT_POOL_OPTIONS: Required<PoolOptions> = {
  minInstances: 2,
  maxInstances: 10,
  idleTimeoutMs: 60000,
};

export interface ExecutionMetrics {
  /** Wall clock time in milliseconds */
  wallTimeMs: number;
  /** CPU time consumed in milliseconds */
  cpuTimeMs: number;
  /** Peak memory usage in MB */
  memoryUsedMb: number;
}

export interface SandboxResult {
  success: boolean;
  result?: unknown;
  error?: string | undefined;
  code?: string | undefined;
  category?: string | undefined;
  recoverable?: boolean | undefined;
  stack?: string | undefined;
  logs?: string[];
  metrics: ExecutionMetrics;
}

export interface SecurityConfig {
  maxCodeLength: number;
  maxExecutionsPerMinute: number;
  maxResultSize: number;
  blockedPatterns: RegExp[];
}

export const DEFAULT_SECURITY_CONFIG: SecurityConfig = {
  maxCodeLength: 50 * 1024,
  maxExecutionsPerMinute: parsePositiveIntEnv(
    process.env["CODEMODE_RATE_LIMIT_MAX"],
    60,
  ),
  maxResultSize: parsePositiveIntEnv(
    process.env["CODEMODE_MAX_RESULT_SIZE"],
    100 * 1024,
  ),
  blockedPatterns: [
    /\brequire\s*\(/,
    /\bimport\s*\(/,
    /\bprocess(?:\s*\.|\s*\[)/,
    /\bglobal(?:\s*\.|\s*\[)/,
    /\bglobalThis(?:\s*\.|\s*\[)/,
    /\beval\s*\(/,
    /\bFunction\s*\(/,
    /\b__proto__\b/,
    /\.\s*constructor\b/,
    /\bconstructor\s*\.\s*constructor/,
    /\[['"`]constructor['"`]\]/i,
    /\[.*(?:constructor|proto).*\]/i,
    /\bWebAssembly\b/,
    /\bSharedArrayBuffer\b/,
    /\bReflect\s*(?:\.|\[)/i,
    /\bSymbol\b/i,
    /\bnew\s+Proxy\s*\(/i,
    /\bchild_process/,
    /\bfs\./,
    /\bnet\./,
    /\bhttp\./,
    /\bhttps\./,
    /\bfetch\s*\(/,
    /\bWebSocket\b/,
    /\bObject\.getPrototypeOf/,
    /\bObject\.setPrototypeOf/,
    /\b__defineGetter__/,
    /\bObject\.defineProperty/,
    /\bObject\.defineProperties/,
  ],
};

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

export interface ExecutionRecord {
  id: string;
  clientId?: string | undefined;
  timestamp: Date;
  codePreview: string;
  result: SandboxResult;
  readonly: boolean;
}

export interface GroupApi {
  readonly groupName: ToolGroup;
}

export interface ExecuteCodeOptions {
  code: string;
  timeout?: number;
  readonly?: boolean;
}

export interface ExecuteCodeResult {
  success: boolean;
  result?: unknown;
  error?: string;
  code?: string;
  category?: string;
  recoverable?: boolean;
  logs?: string[];
  metrics: ExecutionMetrics;
}
