import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    cli: "src/cli.ts"
  },
  format: ["esm"],
  dts: false,
  clean: true,
  treeshake: false,
  splitting: true,
  sourcemap: false,
  minify: false,
  outDir: "dist",
  target: "es2022",
  external: [
    "mysql2",
    "@modelcontextprotocol/server",
    "@modelcontextprotocol/core",
    "@modelcontextprotocol/node",
    "@opentelemetry/api",
    "better-sqlite3",
    "redis",
    "zod",
    "jose",
    "isolated-vm",
    "acorn",
    "yaml",
    "picocolors"
  ],
  tsconfig: "tsconfig.json",
});
