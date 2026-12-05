/**
 * mysql-mcp - update-badges Unit Tests
 *
 * Tests CLI argument parsing, badge colors, content replacement/anchor insertion,
 * partial Playwright run detection, and end-to-end badge updates in isolated temp dirs.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  parseCliArgs,
  getBadgeColor,
  applyBadgesToContent,
  isPartialPlaywrightRun,
  updateBadges,
} from "../../scripts/update-badges.js";

describe("scripts/update-badges", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), `mysql-mcp-badges-${crypto.randomUUID()}-`),
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("parses supported CLI flags and rejects unknown or blank args", () => {
    expect(parseCliArgs(["--no-commit", "--coverage-only"])).toEqual({
      ok: true,
      strict: false,
      noCommit: true,
      coverageOnly: true,
      e2eOnly: false,
      allowPartial: false,
    });
    expect(parseCliArgs(["--strict", "--e2e-only", "--allow-partial"])).toEqual(
      {
        ok: true,
        strict: true,
        noCommit: false,
        coverageOnly: false,
        e2eOnly: true,
        allowPartial: true,
      },
    );
    expect(parseCliArgs([""]).ok).toBe(false);
    expect(parseCliArgs(["--bogus"]).ok).toBe(false);
  });

  it("maps coverage percentages to shields.io colors", () => {
    expect(getBadgeColor(96)).toBe("brightgreen");
    expect(getBadgeColor(85)).toBe("green");
    expect(getBadgeColor(75)).toBe("yellowgreen");
    expect(getBadgeColor(65)).toBe("yellow");
    expect(getBadgeColor(50)).toBe("orange");
    expect(getBadgeColor(49)).toBe("red");
  });

  it("replaces existing badges and inserts missing badges after License anchor", () => {
    const covBadge =
      "![Coverage](https://img.shields.io/badge/Coverage-88.5%25-green.svg)";
    const e2eBadge =
      "![E2E](https://img.shields.io/badge/E2E-343%20passing%20%C2%B7%200%20skipped-blue.svg)";

    const existingDoc =
      "[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE) ![Coverage](https://img.shields.io/badge/Coverage-80%25-yellowgreen.svg)\n";
    const updated = applyBadgesToContent(existingDoc, {
      coverageBadge: covBadge,
      e2eBadge,
    });
    expect(updated.changed).toBe(true);
    expect(updated.missingCoverageAnchor).toBe(false);
    expect(updated.content).toContain(covBadge);
    expect(updated.content).toContain(e2eBadge);

    const noAnchor = applyBadgesToContent("# No license badge", {
      coverageBadge: covBadge,
    });
    expect(noAnchor.changed).toBe(false);
    expect(noAnchor.missingCoverageAnchor).toBe(true);
  });

  it("detects partial Playwright runs and honors --allow-partial", () => {
    const e2eDir = path.join(tmpDir, "tests", "e2e");
    fs.mkdirSync(e2eDir, { recursive: true });
    fs.writeFileSync(path.join(e2eDir, "a.spec.ts"), "", "utf8");
    fs.writeFileSync(path.join(e2eDir, "b.spec.ts"), "", "utf8");

    expect(
      isPartialPlaywrightRun({ suites: [{}] }, tmpDir, []),
    ).toBe(true);
    expect(
      isPartialPlaywrightRun({ suites: [{}] }, tmpDir, ["--allow-partial"]),
    ).toBe(false);
    expect(
      isPartialPlaywrightRun(
        { suites: [{}, {}], config: { grep: "auth" } },
        tmpDir,
        [],
      ),
    ).toBe(true);
    expect(
      isPartialPlaywrightRun({ suites: [{}, {}] }, tmpDir, []),
    ).toBe(false);
  });

  it("updates README.md and DOCKER_README.md in isolated temp dir and skips release branches", () => {
    const covDir = path.join(tmpDir, ".test-output", "coverage");
    const e2eDir = path.join(tmpDir, "tests", "e2e");
    fs.mkdirSync(covDir, { recursive: true });
    fs.mkdirSync(e2eDir, { recursive: true });
    fs.writeFileSync(path.join(e2eDir, "a.spec.ts"), "", "utf8");

    fs.writeFileSync(
      path.join(covDir, "coverage-summary.json"),
      JSON.stringify({ total: { lines: { pct: 86.44 } } }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".test-output", "playwright-results.json"),
      JSON.stringify({ suites: [{}], stats: { expected: 343, skipped: 0 } }),
      "utf8",
    );

    const baseDoc =
      "[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE) ![Coverage](https://img.shields.io/badge/Coverage-80%25-yellowgreen.svg) ![E2E](https://img.shields.io/badge/E2E-100%20passing%20%C2%B7%200%20skipped-blue.svg)\r\n";
    fs.writeFileSync(path.join(tmpDir, "README.md"), baseDoc, "utf8");
    fs.writeFileSync(path.join(tmpDir, "DOCKER_README.md"), baseDoc, "utf8");

    vi.spyOn(console, "log").mockImplementation(() => {});

    // Release branch skips updates
    const releaseExit = updateBadges({
      rootDir: tmpDir,
      argv: ["--no-commit"],
      env: { GITHUB_HEAD_REF: "release/v5" },
    });
    expect(releaseExit).toBe(0);
    expect(fs.readFileSync(path.join(tmpDir, "README.md"), "utf8")).toBe(
      baseDoc,
    );

    // Normal run updates both README.md and DOCKER_README.md preserving CRLF
    const exitCode = updateBadges({
      rootDir: tmpDir,
      argv: ["--no-commit"],
      env: {},
    });
    expect(exitCode).toBe(0);

    const updatedReadme = fs.readFileSync(
      path.join(tmpDir, "README.md"),
      "utf8",
    );
    expect(updatedReadme).toContain("Coverage-86.4%25-green.svg");
    expect(updatedReadme).toContain("E2E-343%20passing%20%C2%B7%200%20skipped");
    expect(updatedReadme.endsWith("\r\n")).toBe(true);
  });
});
