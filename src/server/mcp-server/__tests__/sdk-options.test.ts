import { describe, it, expect, vi, beforeEach, afterEach, expectTypeOf } from "vitest";
import { z } from "zod";
import {
  SDK_LOGGER,
  MAX_SDK_LOG_ARGS,
  MAX_SDK_LOG_CHARS,
  buildSdkServerOptions,
} from "../sdk-options.js";
import { DEFAULT_CONFIG } from "../config.js";
import { logger } from "../../../utils/logger.js";
import { defineTool, type TypedToolDefinition } from "../../../types/index.js";
import { ErrorCategory, type ErrorResponse } from "../../../types/modules/error-types.js";

describe("SDK_LOGGER", () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  const originalLevel = logger.getLevel();

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    logger.setLevel(originalLevel);
    consoleErrorSpy.mockRestore();
  });

  it("is a frozen module-level singleton", () => {
    expect(Object.isFrozen(SDK_LOGGER)).toBe(true);
  });

  it("routes warn diagnostics to stderr with SERVER module and MCP_SDK code", () => {
    logger.setLevel("warning");
    SDK_LOGGER.warn?.("Protocol warning", { code: 42 });

    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    const line = String(consoleErrorSpy.mock.calls[0]?.[0] ?? "");
    expect(line).toContain("[WARNING]");
    expect(line).toContain("[SERVER]");
    expect(line).toContain("[MCP_SDK]");
    expect(line).toContain("Protocol warning");
    expect(line).toContain('"code":42');
  });

  it("short-circuits debug diagnostics when debug level is disabled", () => {
    logger.setLevel("info");
    const expensive = {
      toJSON: vi.fn(() => ({ heavy: true })),
    };

    SDK_LOGGER.debug?.("ignored", expensive);

    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(expensive.toJSON).not.toHaveBeenCalled();
  });

  it("emits debug diagnostics when debug level is enabled", () => {
    logger.setLevel("debug");
    SDK_LOGGER.debug?.("trace event", 123, true);

    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    const line = String(consoleErrorSpy.mock.calls[0]?.[0] ?? "");
    expect(line).toContain("[DEBUG]");
    expect(line).toContain("[MCP_SDK]");
    expect(line).toContain("trace event 123 true");
  });

  it("redacts inline credentials and strips C0/C1 control characters", () => {
    logger.setLevel("warning");
    SDK_LOGGER.warn?.(
      "connect mysql://root:supersecret@db.internal:3306/app\r\n\x1b[31mBearer tok_12345\x00",
    );

    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    const line = String(consoleErrorSpy.mock.calls[0]?.[0] ?? "");
    expect(line).not.toContain("supersecret");
    expect(line).not.toContain("tok_12345");
    expect(line).not.toContain("\r");
    expect(line).not.toContain("\n");
    expect(line).not.toContain("\x1b");
    expect(line).not.toContain("\x00");
  });

  it("formats Error instances without raw stacks and handles circular objects", () => {
    logger.setLevel("warning");
    const err = new TypeError("bad frame");
    const circular: Record<string, unknown> = { ok: true };
    circular["self"] = circular;

    SDK_LOGGER.warn?.(err, circular);

    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    const line = String(consoleErrorSpy.mock.calls[0]?.[0] ?? "");
    expect(line).toContain("TypeError: bad frame");
    expect(line).not.toContain("at ");
    expect(line).toContain("[Circular]");
  });

  it("caps argument count and truncates oversized diagnostic lines", () => {
    logger.setLevel("warning");
    const manyArgs = Array.from({ length: MAX_SDK_LOG_ARGS + 5 }, (_, i) => `a${String(i)}`);
    SDK_LOGGER.warn?.(...manyArgs);

    const firstLine = String(consoleErrorSpy.mock.calls[0]?.[0] ?? "");
    expect(firstLine).toContain("[+5 more args]");

    consoleErrorSpy.mockClear();
    SDK_LOGGER.warn?.("x".repeat(MAX_SDK_LOG_CHARS + 500));
    const truncatedLine = String(consoleErrorSpy.mock.calls[0]?.[0] ?? "");
    expect(truncatedLine).toContain("...[truncated]");
    expect(truncatedLine.length).toBeLessThan(MAX_SDK_LOG_CHARS + 128);
  });
});

describe("buildSdkServerOptions", () => {
  it("attaches SDK_LOGGER and omits openTelemetry by default", () => {
    const opts = buildSdkServerOptions(DEFAULT_CONFIG, "help text");
    expect(opts.logger).toBe(SDK_LOGGER);
    expect(opts.instructions).toBe("help text");
    expect(opts.capabilities).toEqual({
      logging: {},
      resources: { subscribe: true },
    });
    expect("openTelemetry" in opts).toBe(false);
  });

  it("disables resource subscriptions in stateless mode and enables opt-in openTelemetry", () => {
    const opts = buildSdkServerOptions(
      { ...DEFAULT_CONFIG, openTelemetry: true },
      "help text",
      { stateless: true },
    );
    expect(opts.logger).toBe(SDK_LOGGER);
    expect(opts.capabilities).toEqual({
      logging: {},
      resources: {},
    });
    expect(opts.openTelemetry).toBe(true);
  });
});

describe("defineTool", () => {
  it("preserves runtime ToolDefinition shape and enforces outputSchema return typing", async () => {
    const inputSchema = z.object({ id: z.number() });
    const outputSchema = z.object({ ok: z.literal(true), count: z.number() });

    const tool = defineTool({
      name: "mysql_test_typed",
      description: "Test typed tool",
      group: "core",
      inputSchema,
      outputSchema,
      handler: async (params: unknown) => {
        const parsed = inputSchema.safeParse(params);
        if (!parsed.success) {
          return {
            success: false,
            error: "invalid",
            code: "VALIDATION_ERROR",
            category: ErrorCategory.VALIDATION,
            recoverable: false,
          };
        }
        return { ok: true as const, count: parsed.data.id };
      },
    });

    type ExpectedHandler = TypedToolDefinition<typeof outputSchema>["handler"];
    expectTypeOf<Awaited<ReturnType<ExpectedHandler>>>().toEqualTypeOf<
      { ok: true; count: number } | ErrorResponse
    >();

    expect(tool.name).toBe("mysql_test_typed");
    expect(tool.outputSchema).toBe(outputSchema);
    const res = await tool.handler({ id: 7 }, { timestamp: new Date(), requestId: "req-1" });
    expect(res).toEqual({ ok: true, count: 7 });
  });
});
