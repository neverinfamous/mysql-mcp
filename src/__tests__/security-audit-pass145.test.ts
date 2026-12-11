/**
 * Security Audit Pass 145 Regression & Invariant Tests
 *
 * Covers M1–M4 and L1–L8 + Minor Low fixes from the Pass 145 adversarial security audit.
 */

import { describe, it, expect } from "vitest";
import {
  copyWithoutAliases,
  setOwnProp,
} from "../adapters/mysql/schemas/preprocess/core.js";
import { preprocessDocIndexParams } from "../adapters/mysql/schemas/preprocess/json-doc.js";
import { VectorOptimizeSchema } from "../adapters/mysql/schemas/vector.js";
import { getRequiredScope } from "../auth/scope-map.js";
import { SCOPES, isPlaceholderAuthToken } from "../auth/scopes.js";
import { authorizeToolCallScope } from "../auth/scope-enforcement.js";
import { createVectorOptimizeTool } from "../adapters/mysql/tools/vector/management.js";
import {
  formatErrorToolResult,
  formatSuccessToolResult,
} from "../adapters/database-adapter/tool-formatting.js";
import { sanitizeValueCow } from "../codemode/sanitize.js";
import { isHtmlCloseCommentAt } from "../codemode/js-lexer-helpers.js";
import { transformAutoReturn } from "../codemode/auto-return.js";
import { StatsRankSchema } from "../adapters/mysql/tools/stats/window/schemas.js";
import { PolygonSchema } from "../adapters/mysql/schemas/spatial/operations-geom.js";
import { deepCleanTrace } from "../adapters/mysql/tools/performance/optimizer-trace-helpers.js";
import { createMockMySQLAdapter } from "./mocks/index.js";
import type { MySQLAdapter } from "../adapters/mysql/mysql-adapter/index.js";

describe("Security Audit Pass 145 Regressions & Invariants", () => {
  describe("M2: __proto__ own-property preservation in preprocessors", () => {
    it("preserves __proto__ as an own property without mutating Object.prototype", () => {
      const parsed = JSON.parse('{"table":"users","__proto__":{"polluted":true}}') as Record<
        string,
        unknown
      >;
      const copied = copyWithoutAliases(parsed, new Set(["tableName"]));
      expect(Object.hasOwn(copied, "__proto__")).toBe(true);
      expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();

      const out: Record<string, unknown> = {};
      setOwnProp(out, "__proto__", { admin: true });
      expect(Object.hasOwn(out, "__proto__")).toBe(true);
      expect(({} as Record<string, unknown>)["admin"]).toBeUndefined();
    });

    it("rejects __proto__ via .strict() on schemas using copyWithoutAliases", () => {
      const payload = JSON.parse('{"table":"vec_tbl","__proto__":{"schema":"mysql"}}');
      expect(() => VectorOptimizeSchema.parse(payload)).toThrow();
    });

    it("preserves __proto__ as own property inside preprocessDocIndexParams fields", () => {
      const payload = JSON.parse(
        '{"collection":"c","name":"idx","fields":[{"path":"$.a","__proto__":{"x":1}}]}',
      );
      const processed = preprocessDocIndexParams(payload) as {
        fields: Array<Record<string, unknown>>;
      };
      expect(Object.hasOwn(processed.fields[0]!, "__proto__")).toBe(true);
    });
  });

  describe("M3 & M4: Scope escalation & RESTRICTED_WITHOUT_SQL_PARSER parity", () => {
    it("requires admin scope for mysql_vector_optimize in tool def and scope-map", () => {
      const adapter = createMockMySQLAdapter() as unknown as MySQLAdapter;
      const tool = createVectorOptimizeTool(adapter);
      expect(tool.requiredScopes).toEqual(["admin"]);
      expect(getRequiredScope("mysql_vector_optimize")).toBe(SCOPES.ADMIN);

      const writeDenied = authorizeToolCallScope(["write"], "mysql_vector_optimize", { table: "t" });
      expect(writeDenied.allowed).toBe(false);
    });

    it("restricts mysql_pool_stats from db-scoped and table-scoped tokens", () => {
      const dbScoped = authorizeToolCallScope(["read", "db:appdb"], "mysql_pool_stats", {}, "appdb");
      expect(dbScoped.allowed).toBe(false);

      const tableScoped = authorizeToolCallScope(["read", "table:appdb:t"], "mysql_pool_stats", {}, "appdb");
      expect(tableScoped.allowed).toBe(false);
    });
  });

  describe("L1, L6, L8 & Minor Low: sanitization, depth cap, window array cap, placeholders", () => {
    it("sanitizes suggestion in formatErrorToolResult and non-record results in formatSuccessToolResult", () => {
      const errRes = formatErrorToolResult(
        "Access denied",
        true,
        "INSUFFICIENT_SCOPE",
        "authorization",
        "Request scope\x1b[31m\nINJECTED",
      );
      const parsedErr = JSON.parse(errRes.content[0]!.type === "text" ? errRes.content[0]!.text : "{}") as {
        suggestion?: string;
      };
      expect(parsedErr.suggestion).not.toContain("\x1b");
      expect(parsedErr.suggestion).not.toContain("\n");

      const okRes = formatSuccessToolResult("hello\x1b[31m\x00world", false, false);
      const okText = okRes.content[0]!.type === "text" ? okRes.content[0]!.text : "";
      expect(okText).not.toContain("\x1b");
      expect(okText).not.toContain("\x00");
    });

    it("bounds recursion depth in sanitizeValueCow without throwing RangeError", () => {
      let nested: unknown = "leaf";
      for (let i = 0; i < 200; i++) {
        nested = [nested];
      }
      const res = sanitizeValueCow(nested, new Set());
      expect(JSON.stringify(res.value)).toContain("[MaxDepth]");
    });

    it("rejects oversized orderBy arrays in window schemas without joining", () => {
      const huge = Array.from({ length: 100 }, (_, i) => `c${String(i)}`);
      expect(() =>
        StatsRankSchema.parse({ table: "t", orderBy: huge }),
      ).toThrow();
    });

    it("handles Annex B multi-line block comment before --> and HTML comments in template literals", () => {
      expect(isHtmlCloseCommentAt("foo(); /*\n*/ --> bar", 13)).toBe(true);
      expect(isHtmlCloseCommentAt("foo(); /* */ --> bar", 13)).toBe(false);

      const code = "const a = `${1\n<!-- } `\n};`;\na";
      const transformed = transformAutoReturn(code);
      expect(transformed.endsWith("\nreturn a")).toBe(true);
    });

    it("flags known placeholder bearer tokens while allowing test fixtures", () => {
      expect(isPlaceholderAuthToken("changeme")).toBe(true);
      expect(isPlaceholderAuthToken("YOUR-TOKEN-HERE")).toBe(true);
      expect(isPlaceholderAuthToken("secret-token")).toBe(false);
      expect(isPlaceholderAuthToken("test-token")).toBe(false);
    });

    it("bounds spatial PolygonSchema JSON preprocessing and preserves __proto__ in deepCleanTrace", () => {
      const hugeJson = `[${"0".repeat(1_048_577)}]`;
      expect(() => PolygonSchema.parse({ coordinates: hugeJson })).toThrow();

      const parsedTrace = JSON.parse('{"table":"t","__proto__":{"polluted":true}}') as Record<string, unknown>;
      const cleaned = deepCleanTrace(parsedTrace) as Record<string, unknown>;
      expect(Object.hasOwn(cleaned, "__proto__")).toBe(true);
      expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    });
  });
});
