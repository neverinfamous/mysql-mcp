import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "vitest/config";

const EXTRA_ISOLATED_THREAD_TESTS: readonly string[] = [];
const EXTRA_ISOLATED_FORKS_TESTS: readonly string[] = [];

const FORK_ISOLATION_RE = /\b(?:process\.chdir\b|isolated-vm|CodeModeSandbox|SandboxPool|sandbox-factory)/;
const THREAD_ISOLATION_RE = /\bvi\.(?:mock|doMock|resetModules)\s*\(/;

function collectTestFiles(dir: string, rootDir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTestFiles(fullPath, rootDir, out);
    } else if (entry.isFile() && entry.name.endsWith(".test.ts")) {
      out.push(path.relative(rootDir, fullPath).replace(/\\/g, "/"));
    }
  }
  return out;
}

const repoRoot = import.meta.dirname;
const allTestFiles = collectTestFiles(path.join(repoRoot, "src"), repoRoot);
const extraForksSet = new Set(EXTRA_ISOLATED_FORKS_TESTS);
const extraThreadsSet = new Set(EXTRA_ISOLATED_THREAD_TESTS);

const isolatedForksTestFiles: string[] = [];
const isolatedThreadTestFiles: string[] = [];

for (const relPath of allTestFiles) {
  const source = fs.readFileSync(path.join(repoRoot, relPath), "utf8");
  if (extraForksSet.has(relPath) || FORK_ISOLATION_RE.test(source)) {
    isolatedForksTestFiles.push(relPath);
  } else if (extraThreadsSet.has(relPath) || THREAD_ISOLATION_RE.test(source)) {
    isolatedThreadTestFiles.push(relPath);
  }
}

const isolatedExcludes = [
  "**/node_modules/**",
  "**/dist/**",
  ...isolatedThreadTestFiles,
  ...isolatedForksTestFiles,
];

export default defineConfig({
  test: {
    globals: true,
    globalSetup: ["./test-server/infrastructure/scripts/redis-setup.ts", "./test-server/infrastructure/scripts/teardown.ts"],
    exclude: ["node_modules", "dist"],
    reporters: ["default"],
    testTimeout: 10000,
    hookTimeout: 30000,
    coverage: {
      provider: "v8",
      reporter: ["text", "text-summary", "html", "json-summary", "lcov"],
      reportsDirectory: ".test-output/coverage",
      exclude: [
        "**/node_modules/**",
        "**/dist/**",
        "**/__tests__/**",
        "**/*.test.ts",
      ],
      include: ["src/**/*.ts"],
    },
    maxWorkers: 4,
    fileParallelism: true,
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          isolate: false,
          pool: "threads",
          setupFiles: ["./src/__tests__/vitest-setup.ts"],
          include: ["src/**/*.test.ts", "test-server/scripts/**/*.test.ts"],
          exclude: isolatedExcludes,
          benchmark: {
            include: [],
          },
        },
      },
      {
        extends: true,
        test: {
          name: "isolated",
          isolate: true,
          pool: "threads",
          setupFiles: ["./src/__tests__/vitest-setup.ts"],
          include: isolatedThreadTestFiles,
          benchmark: {
            include: [],
          },
        },
      },
      ...(isolatedForksTestFiles.length > 0
        ? [
            {
              extends: true,
              test: {
                name: "isolated-forks",
                isolate: true,
                pool: "forks",
                setupFiles: ["./src/__tests__/vitest-setup.ts"],
                include: isolatedForksTestFiles,
                benchmark: {
                  include: [],
                },
              },
            },
          ]
        : []),
      {
        extends: true,
        test: {
          name: "benchmarks",
          isolate: false,
          pool: "forks",
          fileParallelism: false,
          maxWorkers: 1,
          testTimeout: 60000,
          include: [],
          setupFiles: ["./src/__tests__/vitest-setup.ts"],
          benchmark: {
            include: ["src/**/*.bench.ts"],
          },
        },
      },
    ],
  },
});
