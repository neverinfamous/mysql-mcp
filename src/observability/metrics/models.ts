/**
 * mysql-mcp — Metric Model Classes
 *
 * In-memory streaming aggregators for tools, resources, cache, and Redis.
 * Uses a zero-dependency circular buffer to estimate latency percentiles
 * (p50, p95, p99) without memory bloat.
 *
 * These models are OTel-free — OpenTelemetry recording is handled by the
 * MetricsRegistry orchestrator, keeping these classes as pure data aggregators.
 */

import { MAX_SAMPLES } from "./types.js";
import type { MetricSummary, ResourceMetricSummary } from "./types.js";

// ---------------------------------------------------------------------------
// ToolMetric
// ---------------------------------------------------------------------------

export class ToolMetric {
  public calls = 0;
  public errors: Record<string, number> = {};
  public errorCategories: Record<string, number> = {};
  public tokens = 0;
  public completionTokens = 0;
  public version = 0;
  // Circular buffer for latency samples (grown lazily up to MAX_SAMPLES)
  private samples: number[] = [];
  private sampleIndex = 0;
  private sampleCount = 0;
  private cachedPercentiles: {
    sampleIndex: number;
    sampleCount: number;
    p50: number;
    p95: number;
    p99: number;
  } | null = null;

  /** True if this process has recorded at least one tool call into the buffer. */
  hasLocalActivity(): boolean {
    return this.sampleCount > 0;
  }

  record(
    durationMs: number,
    success: boolean,
    tokens = 0,
    completionTokens = 0,
    errorType?: string,
    errorCategory?: string,
  ): void {
    this.calls++;
    if (!success) {
      const type = errorType ?? "unknown";
      this.errors[type] = (this.errors[type] ?? 0) + 1;
      const cat = errorCategory ?? "unknown";
      this.errorCategories[cat] = (this.errorCategories[cat] ?? 0) + 1;
    }
    this.tokens += tokens;
    this.completionTokens += completionTokens;
    this.version++;

    if (this.samples.length < MAX_SAMPLES) {
      this.samples.push(durationMs);
    } else {
      this.samples[this.sampleIndex] = durationMs;
    }
    this.sampleIndex = (this.sampleIndex + 1) % MAX_SAMPLES;
    if (this.sampleCount < MAX_SAMPLES) {
      this.sampleCount++;
    }
    this.cachedPercentiles = null;
  }

  // Historical loaded percentiles for stdio-based background export
  public loaded_p50 = 0;
  public loaded_p95 = 0;
  public loaded_p99 = 0;

  getSummary(): MetricSummary {
    if (this.sampleCount === 0) {
      return {
        calls: this.calls,
        errors: this.errors,
        tokens: this.tokens,
        completionTokens: this.completionTokens,
        p50: this.loaded_p50,
        p95: this.loaded_p95,
        p99: this.loaded_p99,
      };
    }

    if (
      this.cachedPercentiles !== null &&
      this.cachedPercentiles.sampleIndex === this.sampleIndex &&
      this.cachedPercentiles.sampleCount === this.sampleCount
    ) {
      return {
        calls: this.calls,
        errors: this.errors,
        tokens: this.tokens,
        completionTokens: this.completionTokens,
        p50: this.cachedPercentiles.p50,
        p95: this.cachedPercentiles.p95,
        p99: this.cachedPercentiles.p99,
      };
    }

    // Sort active samples to calculate percentiles
    const activeSamples = this.samples
      .slice(0, this.sampleCount)
      .sort((a, b) => a - b);

    const p50 = this.getPercentile(activeSamples, 0.5);
    const p95 = this.getPercentile(activeSamples, 0.95);
    const p99 = this.getPercentile(activeSamples, 0.99);
    this.cachedPercentiles = {
      sampleIndex: this.sampleIndex,
      sampleCount: this.sampleCount,
      p50,
      p95,
      p99,
    };

    return {
      calls: this.calls,
      errors: this.errors,
      tokens: this.tokens,
      completionTokens: this.completionTokens,
      p50,
      p95,
      p99,
    };
  }

  private getPercentile(sorted: number[], p: number): number {
    if (sorted.length === 0) return 0;
    const idx = (sorted.length - 1) * p;
    const base = Math.floor(idx);
    const rest = idx - base;
    const v0 = sorted[base] ?? 0;
    const v1 = sorted[base + 1];

    if (v1 !== undefined) {
      return Math.round(v0 + rest * (v1 - v0));
    } else {
      return v0;
    }
  }
}

// ---------------------------------------------------------------------------
// ResourceMetric
// ---------------------------------------------------------------------------

export class ResourceMetric {
  public reads = 0;
  public readBytes = 0;
  public version = 0;
  private localReads = 0;

  record(bytes = 0): void {
    this.reads++;
    this.readBytes += bytes;
    this.localReads++;
    this.version++;
  }

  hasLocalActivity(): boolean {
    return this.localReads > 0;
  }

  getSummary(): ResourceMetricSummary {
    return { reads: this.reads, readBytes: this.readBytes };
  }
}

// ---------------------------------------------------------------------------
// CacheMetric
// ---------------------------------------------------------------------------

export class CacheMetric {
  public hits = 0;
  public misses = 0;
  public items = 0;
  public evictions = 0;
  public version = 0;

  recordHit(): void {
    this.hits++;
    this.version++;
  }

  recordMiss(): void {
    this.misses++;
    this.version++;
  }

  getSummary(): { hits: number; misses: number; items: number; evictions: number } {
    return { hits: this.hits, misses: this.misses, items: this.items, evictions: this.evictions };
  }
}

// ---------------------------------------------------------------------------
// RedisMetric
// ---------------------------------------------------------------------------

export class RedisMetric {
  public rateLimitExceeded = 0;
  public fallbackToMemory = 0;
  public connected = false;

  // Circular buffer for Lua eval latency samples (grown lazily up to MAX_SAMPLES)
  private samples: number[] = [];
  private sampleIndex = 0;
  private sampleCount = 0;
  private cachedP95 = 0;
  private dirtyP95 = false;

  recordRateLimitExceeded(): void {
    this.rateLimitExceeded++;
  }

  recordFallback(): void {
    this.fallbackToMemory++;
  }

  recordLuaEvalLatency(durationMs: number): void {
    if (this.samples.length < MAX_SAMPLES) {
      this.samples.push(durationMs);
    } else {
      this.samples[this.sampleIndex] = durationMs;
    }
    this.sampleIndex = (this.sampleIndex + 1) % MAX_SAMPLES;
    if (this.sampleCount < MAX_SAMPLES) {
      this.sampleCount++;
    }
    this.dirtyP95 = true;
  }

  setConnected(state: boolean): void {
    this.connected = state;
  }

  getLuaEvalP95(): number {
    if (this.sampleCount === 0) return 0;
    if (this.dirtyP95) {
      const active = this.samples
        .slice(0, this.sampleCount)
        .sort((a, b) => a - b);
      const idx = Math.floor((active.length - 1) * 0.95);
      this.cachedP95 = active[idx] ?? 0;
      this.dirtyP95 = false;
    }
    return this.cachedP95;
  }

  getSummary(): {
    rateLimitExceeded: number;
    fallbackToMemory: number;
    connected: boolean;
    luaEvalP95: number;
  } {
    return {
      rateLimitExceeded: this.rateLimitExceeded,
      fallbackToMemory: this.fallbackToMemory,
      connected: this.connected,
      luaEvalP95: this.getLuaEvalP95(),
    };
  }
}
