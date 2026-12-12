import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanCliFlag } from "../cli/args/cli-options.js";
import { loadEnvConfig } from "../cli/args/load-env-config.js";
import { loadConfigFile } from "../cli/args/load-config-file.js";
import { parseArgs } from "../cli/args/parse-args.js";
import { parseMySQLConnectionString } from "../server/mcp-server/config.js";
import { stripJsCommentsPreserveStrings } from "../codemode/js-comment-stripper.js";
import { sanitizeResultWithBytes } from "../codemode/sanitize.js";
import { POSITIONAL_PARAM_MAP } from "../codemode/api/constants/positional.js";
import { parseDocFilter } from "../adapters/mysql/tools/docstore/helpers.js";
import { createReplicationResource } from "../adapters/mysql/resources/replication.js";
import { stripControlCharsDeep } from "../utils/control-char-sanitizer.js";
import { BackupManager } from "../audit/backup-manager/manager.js";
import type { MySQLAdapter } from "../adapters/mysql/mysql-adapter/index.js";
import type { RequestContext } from "../types/index.js";

const ENV_KEYS = [
  "OAUTH_ENABLED",
  "OAUTH_ISSUER",
  "OAUTH_AUDIENCE",
  "OAUTH_JWKS_URI",
  "OAUTH_CLOCK_TOLERANCE",
  "TRUST_PROXY",
  "MCP_ENABLE_HSTS",
] as const;

const savedEnv: Record<string, string | undefined> = {};
for (const k of ENV_KEYS) {
  savedEnv[k] = process.env[k];
}

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = savedEnv[k];
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Code Quality Audit Pass 146 Regressions", () => {
  it("M1: scanCliFlag handles combined short-flag clusters and skips string flag values", () => {
    expect(scanCliFlag(["-oh"], "--help", "-h")).toEqual({ present: true });
    expect(scanCliFlag(["-om", "--help"], "--help", "-h")).toEqual({
      present: false,
    });
    expect(scanCliFlag(["-om", "--help"], "--mysql", "-m")).toEqual({
      present: true,
      value: "--help",
    });
    expect(scanCliFlag(["-omfoo", "-h"], "--help", "-h")).toEqual({
      present: true,
    });
  });

  it("M2: loadEnvConfig collects OAUTH_* overrides without OAUTH_ENABLED=true and honors falsy booleans", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mysql-mcp-p146-"));
    tempDirs.push(dir);
    const cfgPath = join(dir, "config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        trustProxy: true,
        enableHSTS: true,
        oauth: { enabled: true, issuer: "https://a.example", audience: "a" },
      }),
    );

    process.env["TRUST_PROXY"] = "false";
    process.env["MCP_ENABLE_HSTS"] = "0";
    process.env["OAUTH_AUDIENCE"] = "b";

    const envRes = loadEnvConfig({ connectionLimit: 10 });
    expect(envRes.config.trustProxy).toBe(false);
    expect(envRes.config.enableHSTS).toBe(false);
    expect(envRes.oauth).toEqual({ audience: "b" });

    const parsed = await parseArgs(["--config", cfgPath]);
    expect(parsed.config.trustProxy).toBe(false);
    expect(parsed.config.enableHSTS).toBe(false);
    expect(parsed.oauth?.enabled).toBe(true);
    expect(parsed.oauth?.audience).toBe("b");
  });

  it("M3: loadConfigFile accepts allowedHosts/corsOrigins/jwksCacheTtl and rejects blank host/name", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mysql-mcp-p146-cfg-"));
    tempDirs.push(dir);
    const validPath = join(dir, "valid.json");
    writeFileSync(
      validPath,
      JSON.stringify({
        name: "my-server",
        host: "127.0.0.1",
        allowedHosts: ["api.internal"],
        corsOrigins: ["https://app.example"],
        corsAllowCredentials: true,
        publicPaths: ["/health"],
        oauth: {
          enabled: true,
          authorizationServerUrl: "https://idp.example",
          jwksCacheTtl: 600,
        },
      }),
    );
    const loaded = await loadConfigFile(validPath);
    expect(loaded.allowedHosts).toEqual(["api.internal"]);
    expect(loaded.oauth?.jwksCacheTtl).toBe(600);

    const blankHostPath = join(dir, "blank-host.json");
    writeFileSync(blankHostPath, JSON.stringify({ host: "   " }));
    await expect(loadConfigFile(blankHostPath)).rejects.toThrow();
  });

  it("M5: stripJsCommentsPreserveStrings flushes plain tokens before template braces", () => {
    const code = "`${(() => { if (x) { return 1 } /a/.test(s) })()}`";
    const stripped = stripJsCommentsPreserveStrings(code);
    expect(stripped).toBe(code);

    const tpl = "const x = `${foo}`; // c";
    expect(stripJsCommentsPreserveStrings(tpl)).toBe("const x = `${foo}`; ");

    const evalProp = "const x = `${(a).eval}`; // c";
    expect(stripJsCommentsPreserveStrings(evalProp)).toBe("const x = `${(a).eval}`; ");
  });

  it("M6: sanitizeResultWithBytes preserves __proto__ as own data property on parsed JSON", () => {
    const parsed: unknown = JSON.parse('{"__proto__":{"password":"secret"}}');
    const res = sanitizeResultWithBytes(parsed, 10240, true);
    expect(Object.getPrototypeOf(res.value)).toBe(Object.prototype);
    expect(Object.hasOwn(res.value as object, "__proto__")).toBe(true);
    const desc = Object.getOwnPropertyDescriptor(res.value, "__proto__");
    expect(desc?.value).toEqual({ password: "[REDACTED]" });
  });

  it("M7: parseDocFilter preserves leading-zero/hex/exponent strings", () => {
    expect(parseDocFilter('{"zip":"00123"}')).toEqual({
      where: "JSON_UNQUOTE(JSON_EXTRACT(doc, ?)) = ?",
      params: ["$.zip", "00123"],
    });
    expect(parseDocFilter('code="0x10"')).toEqual({
      where: "JSON_UNQUOTE(JSON_EXTRACT(doc, ?)) = ?",
      params: ["$.code", "0x10"],
    });
    expect(parseDocFilter("age=42")).toEqual({
      where: "JSON_UNQUOTE(JSON_EXTRACT(doc, ?)) = ?",
      params: ["$.age", "42"],
    });
  });

  it("M8: replication resource returns fresh warning payload instead of expired cached data", async () => {
    let shouldFail = false;
    const executeReadQuery = vi.fn(async () => {
      if (!shouldFail) {
        return { rows: [{ Seconds_Behind_Source: 0 }] };
      }
      throw new Error("replication query failed");
    });
    const fakeAdapter = {
      executeReadQuery,
      executeQuery: executeReadQuery,
    } as unknown as MySQLAdapter;
    const resource = createReplicationResource(fakeAdapter);
    const ctx: RequestContext = { timestamp: new Date(), requestId: "r1" };

    const nowSpy = vi.spyOn(Date, "now");
    nowSpy.mockReturnValue(1000);
    const first = (await resource.handler("mysql://replication", ctx)) as Record<
      string,
      unknown
    >;
    expect(first["warnings"]).toBeUndefined();

    shouldFail = true;
    nowSpy.mockReturnValue(20_000);
    const second = (await resource.handler("mysql://replication", ctx)) as Record<
      string,
      unknown
    >;
    expect(Array.isArray(second["warnings"])).toBe(true);
    expect((second["warnings"] as unknown[]).length).toBeGreaterThan(0);
  });

  it("L1, L2, L4, L5: positional map overrides, strict port 0, cycle sanitizer, and Object.hasOwn", () => {
    expect(POSITIONAL_PARAM_MAP["proxysql.status"]).toBe("summary");
    expect(POSITIONAL_PARAM_MAP["migration.rollback"]).toBe("version");
    expect(POSITIONAL_PARAM_MAP["spatial.contains"]).toEqual([
      "table",
      "spatialColumn",
      "polygon",
    ]);

    expect(() => parseMySQLConnectionString("mysql://u:p@h:0/db")).toThrow(
      /Invalid MySQL connection string port/,
    );

    const cyclic: Record<string, unknown> = { a: "ok\u0007" };
    cyclic["self"] = cyclic;
    const cleaned = stripControlCharsDeep(cyclic) as Record<string, unknown>;
    expect(cleaned["a"]).toBe("ok");
    expect(cleaned["self"]).toBe("[Circular]");

    const bm = new BackupManager(
      { enabled: true, includeData: false, maxAgeDays: 1, maxCount: 1, maxDataSizeBytes: 0 },
      join(tmpdir(), "audit.jsonl"),
      false,
    );
    expect(bm.shouldSnapshot("toString")).toBe(false);
    expect(bm.shouldSnapshot("mysql_drop_table")).toBe(true);
  });
});
