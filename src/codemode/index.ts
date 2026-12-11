/**
 * mysql-mcp - Code Mode Module
 *
 * Exports for the sandboxed code execution environment.
 */

export type {
  SandboxOptions,
  PoolOptions,
  SandboxResult,
  ExecutionMetrics,
  SecurityConfig,
  ValidationResult,
  ExecutionRecord,
} from "./types.js";

export {
  DEFAULT_SANDBOX_OPTIONS,
  DEFAULT_POOL_OPTIONS,
  DEFAULT_SECURITY_CONFIG,
} from "./types.js";

export { CodeModeSandbox, SandboxPool } from "./sandbox.js";

export {
  setDefaultSandboxMode,
  getDefaultSandboxMode,
  getAvailableSandboxModes,
  createSandbox,
  createSandboxPool,
  getSandboxModeInfo,
  type SandboxMode,
  type ISandbox,
  type ISandboxPool,
  type SandboxModeInfo,
} from "./sandbox-factory.js";

export { CodeModeSecurityManager } from "./security.js";

export { MysqlApi, createMysqlApi } from "./api/index.js";
