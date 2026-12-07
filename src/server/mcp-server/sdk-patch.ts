import { McpServer as SdkMcpServer } from "@modelcontextprotocol/server";
import { ErrorCategory } from "../../types/modules/error-types.js";
import {
  escapeSinglePercent,
  sanitizeLogText,
} from "../../utils/log-sanitizer.js";

let isPatched = false;

interface ToolErrorResult {
  content: { type: string; text: string }[];
  isError: boolean;
}

type CreateToolErrorFn = (
  this: SdkMcpServer,
  errorMessage: string,
) => ToolErrorResult;

function isCreateToolErrorFn(val: unknown): val is CreateToolErrorFn {
  return typeof val === "function";
}

/**
 * Monkey-patch McpServer to return structured JSON errors for validation failures.
 * This ensures that SDK-level Zod validation errors match the handler error format
 * expected by clients ({ success: false, error: "..." }).
 */
// [SIDE-EFFECT]: Idempotently mutates SdkMcpServer.prototype.createToolError globally to rewrite only Zod "Input validation error" payloads.
export function applySdkPatch(): void {
  if (isPatched) return;

  const proto: object = SdkMcpServer.prototype;
  const original: unknown = Reflect.get(proto, "createToolError");

  if (isCreateToolErrorFn(original)) {
    const originalCreateToolError = original;
    const patchedFn = function (this: SdkMcpServer, errorMessage: string): { content: { type: string; text: string }[]; isError: boolean } {
      const result = originalCreateToolError.call(this, errorMessage);
      if (result.content?.[0]?.type === "text") {
        const rawError = result.content[0].text;
        // Only intercept Zod validation failures from the SDK.
        // We must ignore "Tool not found" and other raw SDK errors so they propagate properly
        // (isError: true) so callers and test suites observe standard MCP error responses.
        if (rawError.includes("Input validation error")) {
          // Strip out the MCP error prefix to match handler validation error formatting
          let cleanError = rawError.replace(
            /^MCP error -32602: Input validation error: /,
            "",
          );

          // The SDK error in v2 is already a nice string: "Invalid arguments for tool ...: [message] at path [path]"
          // Or just "Input validation error: [message] at path [path]"
          // Redact inline secrets, strip control chars, and escape single % before returning.
          cleanError = escapeSinglePercent(
            sanitizeLogText("Validation error: " + cleanError),
          );
          const finalObj = {
            success: false,
            error: cleanError,
            code: "VALIDATION_ERROR",
            category: ErrorCategory.VALIDATION,
            suggestion:
              "Check parameter names, types, and required fields against the tool schema.",
            recoverable: false,
            metrics: { tokenEstimate: 0 },
            _meta: { tokenEstimate: 0 },
          };
          const compact = JSON.stringify(finalObj);
          const tokenEstimate = Math.ceil(Buffer.byteLength(compact, "utf8") / 4);
          const tailNeedle = '"metrics":{"tokenEstimate":0},"_meta":{"tokenEstimate":0}';
          const tailIdx = compact.lastIndexOf(tailNeedle);
          if (tailIdx !== -1) {
            const estStr = String(tokenEstimate);
            result.content[0].text = `${compact.slice(0, tailIdx)}"metrics":{"tokenEstimate":${estStr}},"_meta":{"tokenEstimate":${estStr}}${compact.slice(tailIdx + tailNeedle.length)}`;
          } else {
            finalObj.metrics.tokenEstimate = tokenEstimate;
            finalObj._meta.tokenEstimate = tokenEstimate;
            result.content[0].text = JSON.stringify(finalObj);
          }
          result.isError = true;
        }
      }
      return result;
    };
    Reflect.set(proto, "createToolError", patchedFn);
    isPatched = true;
  }
}
