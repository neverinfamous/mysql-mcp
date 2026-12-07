import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

export interface CommitInvocation {
  command: string;
  args: string[];
}

export type ExecRunner = (
  cmd: string,
  args: readonly string[],
  cwd: string,
) => void;

type CommitRunner =
  | { readonly kind: "tsx"; readonly cli: string; readonly script: string }
  | { readonly kind: "bun"; readonly script: string };

function resolveCommitRunner(rootDir: string): CommitRunner | null {
  const localScriptsCommit = path.join(rootDir, "scripts", "commit.ts");
  const tsxCli = path.join(rootDir, "node_modules", "tsx", "dist", "cli.mjs");
  if (fs.existsSync(localScriptsCommit) && fs.existsSync(tsxCli)) {
    return { kind: "tsx", cli: tsxCli, script: localScriptsCommit };
  }

  const localAgentsCommit = path.join(
    rootDir,
    ".agents",
    "scripts",
    "commit.ts",
  );
  if (fs.existsSync(localAgentsCommit)) {
    return { kind: "bun", script: localAgentsCommit };
  }

  const parentDir = path.dirname(rootDir);
  try {
    const siblings = fs
      .readdirSync(parentDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    for (const sibling of siblings) {
      const candidate = path.join(
        parentDir,
        sibling,
        ".agents",
        "scripts",
        "commit.ts",
      );
      if (fs.existsSync(candidate)) {
        return { kind: "bun", script: candidate };
      }
    }
  } catch {
    // Ignore unreadable parent directory and fall back to standard git commit
  }

  return null;
}

export function isReleaseBranch(
  rootDir: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (
    env["GITHUB_HEAD_REF"]?.startsWith("release/") === true ||
    env["GITHUB_REF"]?.startsWith("refs/heads/release/") === true
  ) {
    return true;
  }
  try {
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
    return branch.startsWith("release/");
  } catch {
    return false;
  }
}

export function buildCommitInvocation(
  rootDir: string,
  dirtyFiles: readonly string[],
): CommitInvocation {
  const sharedCommitArgs = [
    "--cwd",
    rootDir,
    "--msg",
    "chore(docs): update test badges",
    "--impact",
    "0.1",
    "--confidence",
    "1.0",
    "--validation",
    "none",
    "--no-history",
    ...dirtyFiles.flatMap((f) => ["--add", f]),
  ];

  const runner = resolveCommitRunner(rootDir);
  if (runner?.kind === "tsx") {
    return {
      command: process.execPath,
      args: [runner.cli, runner.script, ...sharedCommitArgs],
    };
  }
  if (runner?.kind === "bun") {
    return {
      command: "bun",
      args: [runner.script, ...sharedCommitArgs],
    };
  }
  return {
    command: "git",
    args: ["commit", "-m", "chore(docs): update test badges", "--", ...dirtyFiles],
  };
}

function defaultExecRunner(
  cmd: string,
  args: readonly string[],
  cwd: string,
): void {
  execFileSync(cmd, [...args], {
    stdio: ["ignore", "inherit", "inherit"],
    cwd,
    windowsHide: true,
  });
}

export function autoCommitDirtyBadgeFiles(
  _filesToUpdate: readonly string[],
  updatedFiles: readonly string[],
  rootDir: string,
  env: NodeJS.ProcessEnv,
  execFn: ExecRunner = defaultExecRunner,
): boolean {
  const ghActions = env["GITHUB_ACTIONS"];
  if (ghActions !== undefined && ghActions.length > 0) return true;
  if (updatedFiles.length === 0) return true;

  const dirtyFiles = [...updatedFiles];
  console.log(`\nAuto-committing badge updates for: ${dirtyFiles.join(", ")}`);
  const inv = buildCommitInvocation(rootDir, dirtyFiles);

  try {
    if (inv.command === "git") {
      execFn("git", ["add", "--", ...dirtyFiles], rootDir);
    }
    execFn(inv.command, inv.args, rootDir);
    console.log("Successfully auto-committed badge updates.");
    return true;
  } catch (err: unknown) {
    console.error(
      "Failed to auto-commit badge updates:",
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}
