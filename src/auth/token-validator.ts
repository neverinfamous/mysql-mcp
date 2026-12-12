/**
 * mysql-mcp - Token Validator
 *
 * JWT token validation with JWKS support.
 */

import { createHash } from "node:crypto";
import * as jose from "jose";
import type {
  TokenValidatorConfig,
  TokenValidationResult,
  TokenClaims,
} from "./types.js";
import { JwksFetchError } from "./errors.js";
import { parseScopes } from "./scopes.js";
import { logger } from "../utils/logger.js";
import {
  ALLOWED_JWT_TYPS,
  createGuardedFetch,
  isLoopbackHost,
  validateOutboundUrlSyntax,
} from "./outbound-fetch.js";

const MAX_VERIFIED_TOKEN_CACHE = 1000;
const DEFAULT_TOKEN_CACHE_TTL_MS = 60_000;

interface CachedTokenEntry {
  claims: TokenClaims;
  expiresAtMs: number;
}

/**
 * JWT Token Validator with JWKS support
 */
export class TokenValidator {
  private readonly config: TokenValidatorConfig;
  private jwksCache: jose.JWTVerifyGetKey | null = null;
  private verifiedTokenCache = new Map<string, CachedTokenEntry>();
  private inflightValidations = new Map<string, Promise<TokenValidationResult>>();

  constructor(config: TokenValidatorConfig) {
    this.config = {
      ...config,
      clockTolerance: config.clockTolerance ?? 60,
      jwksCacheTtl: config.jwksCacheTtl ?? 3600,
      algorithms: config.algorithms ?? [
        "RS256",
        "RS384",
        "RS512",
        "ES256",
        "ES384",
        "ES512",
      ],
    };
  }

  /**
   * Validate a JWT token
   */
  async validate(token: string): Promise<TokenValidationResult> {
    const tokenKey = createHash("sha256").update(token, "utf8").digest("hex");
    const now = Date.now();
    const cached = this.verifiedTokenCache.get(tokenKey);
    if (cached !== undefined) {
      if (cached.expiresAtMs > now) {
        this.verifiedTokenCache.delete(tokenKey);
        this.verifiedTokenCache.set(tokenKey, cached);
        return { valid: true, claims: cached.claims };
      }
      this.verifiedTokenCache.delete(tokenKey);
    }

    const pending = this.inflightValidations.get(tokenKey);
    if (pending !== undefined) {
      return pending;
    }

    const validationPromise = this.verifyAndCacheToken(token, tokenKey, now).finally(() => {
      this.inflightValidations.delete(tokenKey);
    });
    this.inflightValidations.set(tokenKey, validationPromise);
    return validationPromise;
  }

  private extractValidatedClaims(
    payload: jose.JWTPayload,
    protectedHeader: jose.JWSHeaderParameters | undefined,
  ): { ok: true; claims: TokenClaims } | { ok: false; result: TokenValidationResult } {
    const headerTyp = protectedHeader?.typ;
    if (
      typeof headerTyp === "string" &&
      !ALLOWED_JWT_TYPS.has(headerTyp.toLowerCase())
    ) {
      return {
        ok: false,
        result: {
          valid: false,
          error: `Unsupported JWT typ header: ${headerTyp}`,
          errorCode: "INVALID_CLAIMS",
        },
      };
    }

    const rawSub = typeof payload.sub === "string" ? payload.sub.trim() : "";
    const rawClientId =
      typeof payload["client_id"] === "string"
        ? payload["client_id"].trim()
        : "";
    if (rawSub === "" && rawClientId === "") {
      return {
        ok: false,
        result: {
          valid: false,
          error: "Token missing required sub or client_id claim",
          errorCode: "INVALID_CLAIMS",
        },
      };
    }

    return {
      ok: true,
      claims: {
        sub: rawSub,
        scopes: parseScopes(typeof payload["scope"] === "string" ? payload["scope"] : undefined),
        exp: payload.exp ?? 0,
        iat: payload.iat ?? 0,
        iss: payload.iss,
        aud: payload.aud,
        nbf: payload.nbf,
        jti: payload.jti,
        client_id: rawClientId !== "" ? rawClientId : undefined,
      },
    };
  }

  private async verifyAndCacheToken(
    token: string,
    tokenKey: string,
    now: number,
  ): Promise<TokenValidationResult> {
    try {
      const jwks = this.getJWKS();
      const { payload, protectedHeader } = await jose.jwtVerify(token, jwks, {
        ...(this.config.issuer !== undefined ? { issuer: this.config.issuer } : {}),
        ...(this.config.audience !== undefined ? { audience: this.config.audience } : {}),
        ...(this.config.clockTolerance !== undefined
          ? { clockTolerance: this.config.clockTolerance }
          : {}),
        ...(this.config.algorithms !== undefined
          ? { algorithms: this.config.algorithms }
          : {}),
        requiredClaims: ["exp"],
      });

      const extracted = this.extractValidatedClaims(payload, protectedHeader);
      if (!extracted.ok) {
        return extracted.result;
      }
      const { claims } = extracted;

      const toleranceMs = (this.config.clockTolerance ?? 60) * 1000;
      // [INVARIANT]: Subtract (not add) clockTolerance so near-expiry tokens evict early instead of serving past exp.
      const maxValidUntilMs = claims.exp * 1000 - toleranceMs;
      const cacheExpiryMs = Math.min(now + DEFAULT_TOKEN_CACHE_TTL_MS, maxValidUntilMs);
      if (cacheExpiryMs > now) {
        if (this.verifiedTokenCache.size >= MAX_VERIFIED_TOKEN_CACHE) {
          const oldest = this.verifiedTokenCache.keys().next().value;
          if (oldest !== undefined) this.verifiedTokenCache.delete(oldest);
        }
        this.verifiedTokenCache.set(tokenKey, {
          claims,
          expiresAtMs: cacheExpiryMs,
        });
      }

      logger.debug("Token validated successfully", { sub: claims.sub });

      return { valid: true, claims };
    } catch (error) {
      return this.handleValidationError(error);
    }
  }

  /**
   * Get or refresh JWKS cache
   */
  private getJWKS(): jose.JWTVerifyGetKey {
    if (this.jwksCache) {
      return this.jwksCache;
    }

    const cacheTtlMs = (this.config.jwksCacheTtl ?? 3600) * 1000;
    try {
      const parsedJwksUrl = new URL(this.config.jwksUri);
      const allowLoopback = isLoopbackHost(parsedJwksUrl.hostname);
      validateOutboundUrlSyntax(this.config.jwksUri, allowLoopback);

      // Reuse jose's built-in RemoteJWKSet cache & cooldown until invalidateCache() is called
      this.jwksCache = jose.createRemoteJWKSet(parsedJwksUrl, {
        cacheMaxAge: cacheTtlMs,
        timeoutDuration: 5000,
        [jose.customFetch]: createGuardedFetch({ allowLoopback }),
      });

      logger.debug("JWKS cache refreshed", { uri: this.config.jwksUri });

      return this.jwksCache;
    } catch (error) {
      logger.error("Failed to fetch JWKS", {
        uri: this.config.jwksUri,
        error: String(error),
      });
      throw new JwksFetchError(
        `Failed to fetch JWKS from ${this.config.jwksUri}`,
      );
    }
  }

  /**
   * Handle validation errors
   */
  private handleValidationError(error: unknown): TokenValidationResult {
    if (error instanceof jose.errors.JWTExpired) {
      return {
        valid: false,
        error: "Token has expired",
        errorCode: "TOKEN_EXPIRED",
      };
    }

    if (error instanceof jose.errors.JWSSignatureVerificationFailed) {
      return {
        valid: false,
        error: "Invalid token signature",
        errorCode: "INVALID_SIGNATURE",
      };
    }

    if (error instanceof jose.errors.JWTClaimValidationFailed) {
      return {
        valid: false,
        error: `Claim validation failed: ${error.message}`,
        errorCode: "INVALID_CLAIMS",
      };
    }

    // Generic error
    return {
      valid: false,
      error: error instanceof Error ? error.message : "Token validation failed",
      errorCode: "INVALID_TOKEN",
    };
  }

  /**
   * Invalidate JWKS, verified-token, and in-flight validation caches (for testing or forced refresh)
   */
  invalidateCache(): void {
    this.jwksCache = null;
    this.verifiedTokenCache.clear();
    this.inflightValidations.clear();
  }
}

/**
 * Create a token validator instance
 */
export function createTokenValidator(
  config: TokenValidatorConfig,
): TokenValidator {
  return new TokenValidator(config);
}
