import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, expect } from "vitest";
import { McpServer, InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";
import {
  resolveBundledSkillsDir,
  loadBundledSkillCatalog,
} from "../bundled-skills.js";
import { CLI_OPTIONS } from "../../../cli/args/cli-options.js";

const EXPECTED_SKILLS = [
  "mysql-mcp",
  "mysql-mcp-infrastructure",
  "mysql",
  "mysql-router",
  "mysqlsh",
  "proxysql",
  "opentelemetry",
  "datadog",
];

describe("Bundled SEP-2640 Skills over MCP", () => {
  it("resolves the bundled skills directory containing mysql-mcp/SKILL.md", async () => {
    const dir = await resolveBundledSkillsDir();
    expect(dir).toBeDefined();
    expect(dir).toMatch(/skills$/);
  });

  it("degrades gracefully when given a nonexistent skills directory", async () => {
    const catalog = await loadBundledSkillCatalog("/nonexistent/skills/directory/path");
    expect(catalog).toBeUndefined();
  });

  it("loads every bundled skill without warnings", async () => {
    const dir = await resolveBundledSkillsDir();
    expect(dir).toBeDefined();
    if (dir === undefined) return;
    const warnings: string[] = [];
    const catalog = await loadSkills(dir, {
      onWarning: (w) => warnings.push(`${w.path}: ${w.message}`),
    });
    expect(warnings).toEqual([]);
    const uris = catalog.entries.map((e) => e.uri);
    for (const name of EXPECTED_SKILLS) {
      expect(uris).toContain(`skill://${name}/SKILL.md`);
    }
    for (const entry of catalog.entries) {
      expect(entry.frontmatter.description.length).toBeLessThanOrEqual(1024);
    }
  });

  it("serves skills/list, skills/get, and verified skill:// reads via SkillsClient", async () => {
    const catalog = await loadBundledSkillCatalog();
    expect(catalog).toBeDefined();
    if (catalog === undefined) return;

    const server = new McpServer(
      { name: "mysql-mcp", version: "1.0.0" },
      { capabilities: { resources: { subscribe: true } } },
    );
    catalog.attach(server);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-skills-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const skillsClient = new SkillsClient(client);
      expect(skillsClient.supported).toBe(true);

      const listing = await skillsClient.list();
      expect(listing.invalid).toEqual([]);
      const skill = listing.skills.find((s) => s.uri === "skill://mysql-mcp/SKILL.md");
      expect(skill).toBeDefined();
      if (skill === undefined) return;

      const fetched = await skillsClient.get("skill://mysql-mcp/SKILL.md");
      expect(fetched.skill.frontmatter.name).toBe("mysql-mcp");

      const file = await skillsClient.read(skill);
      expect(file.verified).toBe(true);
      expect(file.body.length).toBeGreaterThan(0);

      const resources = await client.listResources();
      expect(resources.resources.map((r) => r.uri)).toContain("skill://mysql-mcp/SKILL.md");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("lists every bundled top-level skill explicitly in package.json files (no blanket skills/)", async () => {
    const dir = await resolveBundledSkillsDir();
    expect(dir).toBeDefined();
    if (dir === undefined) return;
    const pkg = JSON.parse(
      fs.readFileSync(path.join(path.dirname(dir), "package.json"), "utf8"),
    ) as { files?: string[] };
    const files = pkg.files ?? [];
    expect(files).not.toContain("skills/");
    expect(files).not.toContain("skills");
    const skillDirs = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    expect(skillDirs.length).toBeGreaterThanOrEqual(EXPECTED_SKILLS.length);
    for (const name of skillDirs) {
      expect(files).toContain(`skills/${name}/`);
    }
  });

  it("keeps every bundled skill file free of machine-local paths", async () => {
    const dir = await resolveBundledSkillsDir();
    expect(dir).toBeDefined();
    if (dir === undefined) return;
    const forbidden = /[A-Za-z]:\\Users\\|\/Users\/(?!me\/)[a-z]|\/home\/[a-z]|\/mnt\/[a-z]\/Users\//i;
    const offenders: string[] = [];
    const walk = (current: string): void => {
      for (const item of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, item.name);
        if (item.isDirectory()) {
          walk(full);
        } else if (/\.(md|py|json|ya?ml|txt|csv)$/i.test(item.name)) {
          if (forbidden.test(fs.readFileSync(full, "utf8"))) offenders.push(full);
        }
      }
    };
    walk(dir);
    expect(offenders).toEqual([]);
  });

  it("keeps every bundled skill file free of private workspace tooling tokens", async () => {
    const dir = await resolveBundledSkillsDir();
    expect(dir).toBeDefined();
    if (dir === undefined) return;
    const forbidden =
      /\b(?:agent-exec|lib-agent-exec|lib-git-history|memory-journal-mcp)\b|\badamic\b(?!\.tech)|commit\.ts\b[^\n]*--journal-project/i;
    const offenders: string[] = [];
    const walk = (current: string): void => {
      for (const item of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, item.name);
        if (item.isDirectory()) {
          walk(full);
        } else if (/\.(md|py|json|ya?ml|txt|csv)$/i.test(item.name)) {
          if (forbidden.test(fs.readFileSync(full, "utf8"))) offenders.push(full);
        }
      }
    };
    walk(dir);
    const templateLibDir = path.resolve(dir, "..", "test-server", "scripts", "lib");
    if (fs.existsSync(templateLibDir)) {
      for (const item of fs.readdirSync(templateLibDir, { withFileTypes: true })) {
        if (item.isFile() && item.name.endsWith(".ts")) {
          const full = path.join(templateLibDir, item.name);
          if (forbidden.test(fs.readFileSync(full, "utf8"))) offenders.push(full);
        }
      }
    }
    const walkPublicDir = (rootDir: string): void => {
      if (!fs.existsSync(rootDir)) return;
      for (const item of fs.readdirSync(rootDir, { withFileTypes: true })) {
        const full = path.join(rootDir, item.name);
        if (item.isDirectory()) {
          walkPublicDir(full);
        } else if (/\.(md|py|json|ya?ml|txt|csv|mjs|ts|sh|ps1)$/i.test(item.name)) {
          if (forbidden.test(fs.readFileSync(full, "utf8"))) offenders.push(full);
        }
      }
    };
    walkPublicDir(path.resolve(dir, "..", "test-server", "infrastructure"));
    walkPublicDir(path.resolve(dir, "..", "examples"));
    expect(offenders).toEqual([]);
  });

  it("keeps every first-party SKILL.md under 500 lines", async () => {
    const dir = await resolveBundledSkillsDir();
    expect(dir).toBeDefined();
    if (dir === undefined) return;
    const oversized: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === "datadog") continue;
      const skillFile = path.join(dir, entry.name, "SKILL.md");
      if (!fs.existsSync(skillFile)) continue;
      const lineCount = fs.readFileSync(skillFile, "utf8").split(/\r?\n/).length;
      if (lineCount >= 500) {
        oversized.push(`${entry.name}/SKILL.md (${lineCount} lines)`);
      }
    }
    expect(oversized).toEqual([]);
  });

  it("keeps mysql-mcp skill CLI flags aligned with CLI_OPTIONS", async () => {
    const dir = await resolveBundledSkillsDir();
    expect(dir).toBeDefined();
    if (dir === undefined) return;
    const validFlags = new Set(Object.keys(CLI_OPTIONS));
    const nonServerFlags = new Set(["read-only", "list-boots", "services", "jq"]); // pup / journalctl / docker compose flags
    const unknownFlags: string[] = [];
    for (const skillName of ["mysql-mcp", "mysql-mcp-infrastructure"]) {
      const skillDir = path.join(dir, skillName);
      const docPaths = [path.join(skillDir, "SKILL.md")];
      const refsDir = path.join(skillDir, "references");
      if (fs.existsSync(refsDir)) {
        for (const refFile of fs.readdirSync(refsDir)) {
          if (refFile.endsWith(".md")) {
            docPaths.push(path.join(refsDir, refFile));
          }
        }
      }
      for (const docPath of docPaths) {
        const relDoc = path.relative(dir, docPath).replace(/\\/g, "/");
        const content = fs.readFileSync(docPath, "utf8");
        for (const line of content.split(/\r?\n/)) {
          if (/^\s*(?:docker|list-boots|journalctl|pup)\b/.test(line)) continue;
          for (const match of line.matchAll(/(?<![A-Za-z0-9-])--([a-z][a-z0-9-]*)/g)) {
            const flag = match[1];
            if (flag !== undefined && !validFlags.has(flag) && !nonServerFlags.has(flag)) {
              unknownFlags.push(`${relDoc}: --${flag}`);
            }
          }
        }
      }
    }
    expect(unknownFlags).toEqual([]);
  });
});
