import {
  createSandboxPool,
  getDefaultSandboxMode,
  type ISandboxPool,
} from "../../../../codemode/sandbox-factory.js";
import { CodeModeSecurityManager } from "../../../../codemode/security.js";
import { logger } from "../../../../utils/logger.js";

let sandboxPool: ISandboxPool | null = null;
let securityManager: CodeModeSecurityManager | null = null;
let poolInitPromise: Promise<ISandboxPool> | null = null;
let cleanupGeneration = 0;

function getIsolationMode(): string {
  const envMode = process.env["CODEMODE_ISOLATION"];
  if (envMode && envMode !== "isolate") {
    logger.warning(`Unsupported CODEMODE_ISOLATION=${envMode}. Using default 'isolate' mode.`, {
      module: "CODEMODE" as const,
    });
  }
  return getDefaultSandboxMode();
}

export function getSecurityManager(): CodeModeSecurityManager {
  securityManager ??= new CodeModeSecurityManager();
  return securityManager;
}

/**
 * [INVARIANT] Capture `initPromise` identity so an older `.finally()` after
 * `cleanupCodeMode()` never clears a newer concurrent initialization's promise,
 * and dispose any redundant pool if `sandboxPool` was already populated.
 */
export async function ensureSandboxPool(): Promise<ISandboxPool> {
  if (sandboxPool) {
    return sandboxPool;
  }
  if (poolInitPromise) {
    return poolInitPromise;
  }
  const gen = cleanupGeneration;
  const initPromise = (async () => {
    const pool = createSandboxPool(getIsolationMode());
    await pool.initialize();
    if (gen !== cleanupGeneration) {
      pool.dispose();
      throw new Error("Code Mode sandbox pool cleaned up during initialization");
    }
    if (sandboxPool !== null) {
      pool.dispose();
      return sandboxPool;
    }
    sandboxPool = pool;
    return pool;
  })().finally(() => {
    if (poolInitPromise === initPromise) {
      poolInitPromise = null;
    }
  });
  poolInitPromise = initPromise;
  return initPromise;
}

/** Cleanup Code Mode resources (call on server shutdown). */
export function cleanupCodeMode(): void {
  cleanupGeneration++;
  poolInitPromise = null;
  if (sandboxPool) {
    sandboxPool.dispose();
    sandboxPool = null;
  }
  if (securityManager) {
    securityManager.destroy();
    securityManager = null;
  }
}
