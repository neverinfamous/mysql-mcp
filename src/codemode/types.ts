/**
 * mysql-mcp - Code Mode Types
 *
 * Type definitions for the sandboxed code execution environment.
 */

function parsePositiveIntEnv(
  raw: string | undefined,
  fallback: number,
): number {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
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
  resultBytes?: number;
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
    /\brequire\s*(?:\?\.\s*)?\(/,
    /\bimport\s*\(/,
    /\bprocess\s*(?:\?\s*)?(?:\.|\[)/,
    /\bglobal\s*(?:\?\s*)?(?:\.|\[)/,
    /\bglobalThis\s*(?:\?\s*)?(?:\.|\[)/,
    /\beval\s*(?:\?\.\s*)?\(/,
    /\bFunction\s*(?:\?\.\s*)?\(/,
    /\b__proto__\b/,
    /(?:\?\s*)?\.\s*constructor\b/,
    /\bconstructor\s*\.\s*constructor/,
    /\[['"`]constructor['"`]\]/i,
    /\[\s*['"`](?:__proto__|prototype)['"`]\s*\]/i,
    /\bWebAssembly\b/,
    /\bSharedArrayBuffer\b/,
    /\bReflect\s*(?:\?\s*)?(?:\.|\[)/i,
    /\bSymbol\b/i,
    /\bnew\s+Proxy\s*\(/i,
    /\bchild_process/,
    /\bfs\s*(?:\?\s*)?\./,
    /\bnet\s*(?:\?\s*)?\./,
    /\bhttp\s*(?:\?\s*)?\./,
    /\bhttps\s*(?:\?\s*)?\./,
    /\bfetch\s*(?:\?\.\s*)?\(/,
    /\bWebSocket\b/,
    /\bObject(?:\?\s*)?\.\s*getPrototypeOf/,
    /\bObject(?:\?\s*)?\.\s*setPrototypeOf/,
    /\b__defineGetter__/,
    /\bObject(?:\?\s*)?\.\s*defineProperty/,
    /\bObject(?:\?\s*)?\.\s*defineProperties/,
    /\bObject(?:\?\s*)?\[\s*['"`](?:getPrototypeOf|setPrototypeOf|defineProperty|defineProperties)['"`]\s*\]/,
    /\bJSON\s*\.\s*(?:parse|stringify)\s*=/,
  ],
};

export interface ValidationResult {
  valid: boolean;
  errors: string[];
  normalizedCode?: string;
}

export interface ExecutionRecord {
  id: string;
  clientId?: string | undefined;
  timestamp: Date;
  codePreview: string;
  result: SandboxResult;
  readonly: boolean;
}
