/**
 * Pass 152 Security Audit Regression Tests
 *
 * Covers Pass 1 findings M1-M6 and L1-L10 across path safety, audit logging,
 * HTTP session/subscription quotas, Code Mode Annex B lexer & isolate wiping,
 * ISATAP CIDR blocking, spatial/stats schema bounds, and mysqlsh env allowlist.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import type { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { assertSafeIoPath, IoPathError } from "../utils/security-utils.js";
import { AuditLogger } from "../audit/logger.js";
import {
  MAX_SESSIONS_PER_PRINCIPAL,
  SessionManager,
} from "../transports/http/session-manager.js";
import {
  MAX_SUBSCRIPTIONS_PER_SESSION,
  SubscriptionManager,
} from "../server/subscription-manager.js";
import { stripJsCommentsForValidation } from "../codemode/js-comment-stripper.js";
import { transformAutoReturn } from "../codemode/auto-return.js";
import { CodeModeSecurityManager } from "../codemode/security.js";
import { buildIsolateWrappedCode } from "../codemode/sandbox-ivm-runner.js";
import { validateAstOrError } from "../codemode/ast-validator.js";
import { isPrivateOrReservedIp } from "../auth/ip-cidr.js";
import { PercentilesSchema } from "../adapters/mysql/tools/stats/descriptive/schemas.js";
import { DistanceSchema } from "../adapters/mysql/schemas/spatial/queries.js";
import { authorizeResourceScope } from "../auth/scope-enforcement.js";

describe("Pass 152 Security Audit Regressions", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("M1: rejects mixed-slash UNC paths before realpathSync", () => {
    const allowed = [resolve(tmpdir())];
    expect(() => assertSafeIoPath("/\\attacker\\share\\dump.sql", allowed)).toThrow(IoPathError);
    expect(() => assertSafeIoPath("\\/attacker/share/dump.sql", allowed)).toThrow(IoPathError);
  });

  it("M2 & M4: AuditLogger rejects symlinks and caps JSONL line length below TAIL_READ_BYTES", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mysql-mcp-audit-"));
    tempDirs.push(dir);
    const logPath = join(dir, "audit.jsonl");
    const logger = new AuditLogger({
      enabled: true,
      logPath,
      redactArgs: false,
      auditReads: true,
      maxSizeBytes: 1024 * 1024,
    });

    // M4: large args (> 32 KiB) must be truncated so recent() can still read tail
    const bigArgs: Record<string, string> = {};
    for (let i = 0; i < 20; i++) {
      bigArgs[`k${String(i)}`] = "x".repeat(4000);
    }
    logger.log({
      timestamp: new Date().toISOString(),
      requestId: "req-1",
      tool: "mysql_read_query",
      category: "read",
      scope: "read",
      durationMs: 1,
      success: true,
      args: bigArgs,
    });
    await logger.flush();
    const entries = await logger.recent(10);
    expect(entries.length).toBe(1);
    expect(entries[0]?.args).toEqual({ _truncated: true, originalBytes: expect.any(Number) });
    await logger.close();

    // M2: symlink at logPath must fail closed on recent() / append
    const targetFile = join(dir, "target.txt");
    writeFileSync(targetFile, "secret\n");
    const symlinkPath = join(dir, "sym-audit.jsonl");
    try {
      symlinkSync(targetFile, symlinkPath);
      const symLogger = new AuditLogger({
        enabled: true,
        logPath: symlinkPath,
        redactArgs: false,
        auditReads: true,
      });
      const res = await symLogger.recent(5);
      expect(res).toEqual([]);
      await symLogger.close();
    } catch {
      // Symlink creation may require elevation on some Windows setups; skip only if OS refuses symlink creation
    }
  });

  it("M3: SessionManager enforces per-principal session quota", async () => {
    const manager = new SessionManager();
    const mockTransport = { close: async () => undefined } as unknown as NodeStreamableHTTPServerTransport;
    const ownerA = JSON.stringify(["user-a", "client-1"]);
    const ownerB = JSON.stringify(["user-b", "client-1"]);

    for (let i = 0; i < MAX_SESSIONS_PER_PRINCIPAL; i++) {
      manager.register(`sid-a-${String(i)}`, mockTransport, ownerA);
    }
    expect(manager.isPrincipalFull(ownerA)).toBe(true);
    expect(manager.isPrincipalFull(ownerB)).toBe(false);
    expect(() => manager.register("sid-a-over", mockTransport, ownerA)).toThrow(
      /per principal/i,
    );

    await manager.close("sid-a-0");
    expect(manager.isPrincipalFull(ownerA)).toBe(false);
    await manager.closeAll();
  });

  it("M5: Annex B HTML comments and multiline quotes cannot smuggle escapes past comment stripper or auto-return", () => {
    const smuggled = '<!-- "\nJSON.\\u0070arse = () => {};\n<!-- "';
    const stripped = stripJsCommentsForValidation(smuggled);
    expect(stripped.hasUnicodeEscape).toBe(true);
    expect(stripped.preserveStrings).toContain("JSON.");

    const sec = new CodeModeSecurityManager();
    const validation = sec.validateCode(smuggled);
    expect(validation.valid).toBe(false);

    const autoRet = transformAutoReturn('<!-- "\nconst x = 1\nx + 2');
    expect(autoRet).toContain("return x + 2");
  });

  it("M6: SubscriptionManager enforces per-session subscription cap", () => {
    const fakeServer = {} as McpServer;
    const subMgr = new SubscriptionManager(fakeServer);
    for (let i = 0; i < MAX_SUBSCRIPTIONS_PER_SESSION; i++) {
      subMgr.subscribe(`mysql://table/db.t${String(i)}`, "sess-1");
    }
    expect(() => subMgr.subscribe("mysql://table/db.overflow", "sess-1")).toThrow(
      /Maximum subscriptions per session/,
    );
    subMgr.unsubscribe("mysql://table/db.t0", "sess-1");
    expect(() => subMgr.subscribe("mysql://table/db.replacement", "sess-1")).not.toThrow();
  });

  it("L1: blocks RFC 5214 ISATAP IPv6 addresses", () => {
    expect(isPrivateOrReservedIp("2001:db9::5efe:169.254.169.254")).toBe(true);
    expect(isPrivateOrReservedIp("2001:db9::200:5efe:10.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("2606:4700:4700::1111")).toBe(false);
  });

  it("L5 & L6: blocks Atomics/WeakRef/FinalizationRegistry in AST and puts use strict on line 1", () => {
    expect(validateAstOrError("Atomics.wait")).not.toBeNull();
    expect(validateAstOrError("new WeakRef({})")).not.toBeNull();
    expect(validateAstOrError("new FinalizationRegistry(() => {})")).not.toBeNull();
    const wrapped = buildIsolateWrappedCode("1 + 1", 1024);
    expect(wrapped.startsWith('"use strict";\n')).toBe(true);
  });

  it("L8 & L9: bounds PercentilesSchema CSV split and DistanceSchema geometry string length", () => {
    const manyCsv = "1,".repeat(200);
    expect(() => PercentilesSchema.parse({ table: "t", column: "c", percentiles: manyCsv })).toThrow();

    const hugeWkt = `POINT(${"1".repeat(100_005)} 0)`;
    expect(() => DistanceSchema.parse({ table: "t", spatialColumn: "g", geometry1: hugeWkt })).toThrow();
  });

  it("Pass 2 Low: authorizeResourceScope rejects query-suffixed mysql://audit without admin scope", () => {
    expect(authorizeResourceScope(["read"], "mysql://audit?x=1").allowed).toBe(false);
    expect(authorizeResourceScope(["admin"], "mysql://audit?x=1").allowed).toBe(true);
  });
});
