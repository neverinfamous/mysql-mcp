/**
 * mysql-mcp - run-checks Unit Tests
 *
 * Tests CLI argument parsing, buffer line counting, 500-line file-length
 * enforcement, and health-status loading for scripts/run-checks.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  parseCliArgs,
  countBufferLines,
  checkFileLengths,
  loadHealthStatus,
} from "../../scripts/run-checks.js";

describe("scripts/run-checks", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), `mysql-mcp-checks-${crypto.randomUUID()}-`),
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  describe("parseCliArgs", () => {
    it("accepts empty args, lint, typecheck, and --no-cache", () => {
      expect(parseCliArgs([])).toEqual({
        ok: true,
        target: undefined,
        noCache: false,
      });
      expect(parseCliArgs(["lint"])).toEqual({
        ok: true,
        target: "lint",
        noCache: false,
      });
      expect(parseCliArgs(["typecheck"])).toEqual({
        ok: true,
        target: "typecheck",
        noCache: false,
      });
      expect(parseCliArgs(["lint", "--no-cache"])).toEqual({
        ok: true,
        target: "lint",
        noCache: true,
      });
      expect(parseCliArgs(["--no-cache"])).toEqual({
        ok: true,
        target: undefined,
        noCache: true,
      });
    });

    it("rejects blank, duplicate, unknown, and typecheck+--no-cache combinations", () => {
      expect(parseCliArgs([""]).ok).toBe(false);
      expect(parseCliArgs(["--unknown"]).ok).toBe(false);
      expect(parseCliArgs(["build"]).ok).toBe(false);
      expect(parseCliArgs(["lint", "typecheck"]).ok).toBe(false);
      expect(parseCliArgs(["typecheck", "--no-cache"]).ok).toBe(false);
    });
  });

  describe("countBufferLines", () => {
    it("counts empty, LF, CRLF, and trailing-newline buffers accurately", () => {
      expect(countBufferLines(Buffer.alloc(0))).toBe(0);
      expect(countBufferLines(Buffer.from("a"))).toBe(1);
      expect(countBufferLines(Buffer.from("a\n"))).toBe(1);
      expect(countBufferLines(Buffer.from("a\nb\nc"))).toBe(3);
      expect(countBufferLines(Buffer.from("a\r\nb\r\nc\r\n"))).toBe(3);
    });
  });

  describe("checkFileLengths", () => {
    it("passes <= 450 lines, warns 451-500, fails > 500, and skips test/spec files", () => {
      const srcDir = path.join(tmpDir, "src");
      const skillsDir = path.join(tmpDir, "skills", "mysql");
      fs.mkdirSync(srcDir, { recursive: true });
      fs.mkdirSync(skillsDir, { recursive: true });

      const mkLines = (n: number): string =>
        Array.from({ length: n }, (_, i) => `const x${i} = ${i};`).join("\n");

      fs.writeFileSync(path.join(srcDir, "ok.ts"), mkLines(200), "utf8");
      fs.writeFileSync(path.join(srcDir, "warn.ts"), mkLines(475), "utf8");
      fs.writeFileSync(path.join(srcDir, "too-long.ts"), mkLines(501), "utf8");
      fs.writeFileSync(path.join(srcDir, "ignored.test.ts"), mkLines(700), "utf8");
      fs.writeFileSync(path.join(skillsDir, "SKILL.md"), mkLines(460), "utf8");

      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const result = checkFileLengths(tmpDir);

      expect(result.ok).toBe(false);
      expect(result.scanned).toBe(4);
      expect(result.warnings.length).toBe(2);
      expect(result.violations.length).toBe(1);
      expect(result.violations[0]?.lines).toBe(501);
      expect(logSpy).toHaveBeenCalled();
      expect(errSpy).toHaveBeenCalled();
    });
  });

  describe("loadHealthStatus", () => {
    it("returns defaults on missing or invalid JSON and preserves valid flags", () => {
      const missingPath = path.join(tmpDir, "missing.json");
      expect(loadHealthStatus(missingPath)).toEqual({
        lintOk: true,
        typecheckOk: true,
      });

      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const badPath = path.join(tmpDir, "bad.json");
      fs.writeFileSync(badPath, "{bad json", "utf8");
      expect(loadHealthStatus(badPath)).toEqual({
        lintOk: true,
        typecheckOk: true,
      });
      expect(warnSpy).toHaveBeenCalled();

      const validPath = path.join(tmpDir, "valid.json");
      fs.writeFileSync(
        validPath,
        JSON.stringify({ lintOk: false, typecheckOk: true }),
        "utf8",
      );
      expect(loadHealthStatus(validPath)).toEqual({
        lintOk: false,
        typecheckOk: true,
      });
    });
  });
});
