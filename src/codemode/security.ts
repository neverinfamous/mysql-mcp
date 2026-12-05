/**
 * mysql-mcp - Code Mode Security
 *
 * Input validation, rate limiting, and audit logging for code execution.
 */

import * as crypto from "node:crypto";
import { logger } from "../utils/logger.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { metrics } from "../observability/metrics/index.js";
import { sanitizeResultWithBytes } from "./sanitize.js";
import {
  DEFAULT_SECURITY_CONFIG,
  type SecurityConfig,
  type ValidationResult,
  type ExecutionRecord,
  type SandboxResult,
} from "./types.js";
import { createClient, type RedisClientType } from "redis";

import {
  stripJsCommentsAndLiterals,
  stripJsCommentsForValidation,
} from "./js-comment-stripper.js";
import { validateAstOrError } from "./ast-validator.js";

const UNICODE_ESCAPE_RE = /\\u[0-9a-fA-F]{4}|\\u\{[0-9a-fA-F]+\}|\\x[0-9a-fA-F]{2}/i;

const REDIS_RL_LUA_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return current
`;

const SENSITIVE_KEY_PATTERN = /password|secret|token|key|auth|cred/i;
const MAX_RATE_LIMIT_ENTRIES = 10000;
const MAX_VALIDATED_CODE_CACHE = 500;
const DEFAULT_BLOCKED_CS_RE = new RegExp(
  DEFAULT_SECURITY_CONFIG.blockedPatterns
    .filter((p) => !p.ignoreCase)
    .map((p) => `(?:${p.source})`)
    .join("|"),
);
const DEFAULT_BLOCKED_CI_RE = new RegExp(
  DEFAULT_SECURITY_CONFIG.blockedPatterns
    .filter((p) => p.ignoreCase)
    .map((p) => `(?:${p.source})`)
    .join("|"),
  "i",
);

/**
 * Security manager for Code Mode executions
 */
export class CodeModeSecurityManager {
  private readonly config: SecurityConfig;
  private readonly rateLimitMap = new Map<
    string,
    { count: number; resetTime: number }
  >();
  private readonly validatedCodeCache = new Map<string, string>();
  private redisClient: RedisClientType | undefined;
  private readonly windowMs: number;
  private intervalHandle: NodeJS.Timeout | undefined;

  constructor(
    config?: Partial<SecurityConfig> & { redisUrl?: string; windowMs?: number },
  ) {
    this.config = { ...DEFAULT_SECURITY_CONFIG, ...config };
    this.windowMs = config?.windowMs ?? 60000;
    const redisUrl = config?.redisUrl ?? process.env["REDIS_URL"];

    this.intervalHandle = setInterval(
      () => this.cleanupRateLimits(),
      5 * 60 * 1000,
    ).unref();
    if (redisUrl) {
      this.redisClient = createClient({
        url: redisUrl,
        disableOfflineQueue: true,
      });
      this.redisClient.connect().catch((err: unknown) => {
        logger.error("Redis connection failed in CodeModeSecurityManager", {
          error: err instanceof Error ? err : new Error(String(err)),
        });
      });
      this.redisClient.on("ready", () => metrics.setRedisConnected(true));
      this.redisClient.on("error", () => metrics.setRedisConnected(false));
      this.redisClient.on("end", () => metrics.setRedisConnected(false));
    }
  }

  /**
   * Validate code before execution
   */
  validateCode(code: string): ValidationResult {
    const errors: string[] = [];

    if (!code || typeof code !== "string") {
      errors.push("Code must be a non-empty string");
      return { valid: false, errors };
    }

    if (code.length > this.config.maxCodeLength) {
      errors.push(
        `Code exceeds maximum length of ${String(this.config.maxCodeLength)} bytes`,
      );
      return { valid: false, errors };
    }

    const useDefaultPatterns =
      this.config.blockedPatterns === DEFAULT_SECURITY_CONFIG.blockedPatterns;
    if (useDefaultPatterns) {
      const cachedNormalized = this.validatedCodeCache.get(code);
      if (cachedNormalized !== undefined) {
        this.validatedCodeCache.delete(code);
        this.validatedCodeCache.set(code, cachedNormalized);
        return {
          valid: true,
          errors: [],
          normalizedCode: cachedNormalized,
        };
      }
    }

    const normalizedCode = code.normalize("NFKC");
    const { preserveStrings: strippedCode, hasNonLiteralBackslash } =
      stripJsCommentsForValidation(normalizedCode);
    const hasUnicodeEscapes =
      hasNonLiteralBackslash &&
      UNICODE_ESCAPE_RE.test(stripJsCommentsAndLiterals(normalizedCode));
    if (hasUnicodeEscapes) {
      errors.push("Unicode escape sequences in identifiers are not allowed");
      return { valid: false, errors };
    }

    if (this.config.blockedPatterns === DEFAULT_SECURITY_CONFIG.blockedPatterns) {
      if (DEFAULT_BLOCKED_CS_RE.test(strippedCode) || DEFAULT_BLOCKED_CI_RE.test(strippedCode)) {
        for (const pattern of this.config.blockedPatterns) {
          if (pattern.test(strippedCode)) {
            errors.push(`Blocked pattern detected: ${pattern.source}`);
            break;
          }
        }
      }
    } else {
      for (const pattern of this.config.blockedPatterns) {
        if (pattern.test(strippedCode)) {
          errors.push(`Blocked pattern detected: ${pattern.source}`);
          break;
        }
      }
    }

    if (errors.length === 0) {
      const astErr = validateAstOrError(normalizedCode);
      if (astErr !== null) {
        errors.push(astErr.error ?? "AST validation failed");
      }
    }

    if (errors.length === 0 && useDefaultPatterns) {
      if (this.validatedCodeCache.size >= MAX_VALIDATED_CODE_CACHE) {
        const oldestKey = this.validatedCodeCache.keys().next().value;
        if (oldestKey !== undefined) {
          this.validatedCodeCache.delete(oldestKey);
        }
      }
      this.validatedCodeCache.set(code, normalizedCode);
    }

    return {
      valid: errors.length === 0,
      errors,
      ...(errors.length === 0 ? { normalizedCode } : {}),
    };
  }

  /**
   * Check rate limit for a client
   */
  async checkRateLimit(clientId: string): Promise<boolean> {
    if (this.redisClient?.isOpen) {
      try {
        const key = `codemode:rl:${clientId}`;
        const evalStart = performance.now();
        const evalResult: unknown = await this.redisClient.eval(REDIS_RL_LUA_SCRIPT, {
          keys: [key],
          arguments: [this.windowMs.toString()],
        });
        const current = typeof evalResult === "number" ? evalResult : Number(evalResult);

        metrics.recordRedisLuaEvalLatency(performance.now() - evalStart);
        const allowed = current <= this.config.maxExecutionsPerMinute;
        if (!allowed) {
          metrics.recordRedisRateLimitExceeded();
        }
        return allowed;
      } catch (err) {
        logger.error("Redis rate limit error, falling back to memory", {
          error: err instanceof Error ? err : new Error(String(err)),
        });
        metrics.recordRedisFallback();
      }
    }

    const now = Date.now();
    const existing = this.rateLimitMap.get(clientId);

    if (!existing || now >= existing.resetTime) {
      if (!existing && this.rateLimitMap.size >= MAX_RATE_LIMIT_ENTRIES) {
        const firstKey = this.rateLimitMap.keys().next().value;
        if (firstKey !== undefined) this.rateLimitMap.delete(firstKey);
      }
      this.rateLimitMap.set(clientId, {
        count: 1,
        resetTime: now + this.windowMs,
      });
      return true;
    }

    if (existing.count >= this.config.maxExecutionsPerMinute) {
      metrics.recordRedisRateLimitExceeded();
      return false;
    }

    existing.count++;
    return true;
  }

  /**
   * Get remaining rate limit for a client
   */
  async getRateLimitRemaining(clientId: string): Promise<number> {
    if (this.redisClient?.isOpen) {
      try {
        const key = `codemode:rl:${clientId}`;
        const current = await this.redisClient.get(key);
        const count = current ? parseInt(current, 10) : 0;
        return Math.max(0, this.config.maxExecutionsPerMinute - count);
      } catch {
        metrics.recordRedisFallback();
      }
    }

    const existing = this.rateLimitMap.get(clientId);
    if (!existing || Date.now() >= existing.resetTime) {
      return this.config.maxExecutionsPerMinute;
    }
    return Math.max(0, this.config.maxExecutionsPerMinute - existing.count);
  }

  /**
   * Sanitize, redact credentials/secrets, and truncate result if too large
   * (supports BigInt & Error values).
   */
  sanitizeResultWithBytes(
    result: unknown,
    fromParsedJson = false,
    knownByteLength?: number,
  ): { value: unknown; byteLength: number } {
    return sanitizeResultWithBytes(result, this.config.maxResultSize, fromParsedJson, knownByteLength);
  }

  sanitizeResult(result: unknown): unknown {
    return this.sanitizeResultWithBytes(result).value;
  }

  private redactCode(code: string): string {
    if (SENSITIVE_KEY_PATTERN.test(code)) {
      return "<REDACTED DUE TO SENSITIVE PATTERN MATCH>";
    }
    return sanitizeLogText(code);
  }

  /**
   * Log execution for audit purposes
   */
  auditLog(execution: ExecutionRecord): void {
    const { id, clientId, codePreview, result, readonly } = execution;

    const logContext = {
      module: "CODEMODE" as const,
      operation: "execute",
      entityId: id,
      clientId: clientId ?? "anonymous",
      readonly,
      success: result.success,
      wallTimeMs: result.metrics.wallTimeMs,
      memoryUsedMb: result.metrics.memoryUsedMb,
    };

    // codePreview was already redacted in createExecutionRecord when created via it; avoid duplicate work when unchanged
    const redactedPreview = codePreview;

    if (result.success) {
      logger.info(
        `Code execution completed: ${redactedPreview.substring(0, 50)}...`,
        logContext,
      );
    } else {
      const safeError =
        result.error !== undefined ? sanitizeLogText(result.error) : undefined;
      const safeStack =
        result.stack !== undefined ? sanitizeLogText(result.stack) : undefined;
      const errorContext = {
        ...logContext,
        ...(safeError !== undefined ? { error: safeError } : {}),
        ...(safeStack !== undefined ? { stack: safeStack } : {}),
      };
      logger.warning(
        `Code execution failed: ${safeError ?? "unknown error"}`,
        errorContext,
      );
    }
  }

  createExecutionRecord(
    code: string,
    result: SandboxResult,
    readonly: boolean,
    clientId?: string,
  ): ExecutionRecord {
    return {
      id: crypto.randomUUID(),
      clientId,
      timestamp: new Date(),
      codePreview: this.redactCode(
        code.length > 200 ? code.substring(0, 200) + "..." : code,
      ),
      result,
      readonly,
    };
  }

  cleanupRateLimits(): void {
    const now = Date.now();
    for (const [clientId, entry] of this.rateLimitMap) {
      if (now >= entry.resetTime) {
        this.rateLimitMap.delete(clientId);
      }
    }
  }

  dispose(): void {
    this.destroy();
  }

  destroy(): void {
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = undefined;
    }
    if (this.redisClient !== undefined) {
      const client = this.redisClient;
      this.redisClient = undefined;
      if (client.isOpen) {
        void client.quit().catch(() => {
          try {
            client.destroy();
          } catch {
            /* ignore */
          }
        });
      } else {
        try {
          client.destroy();
        } catch {
          /* ignore */
        }
      }
    }
  }
}
