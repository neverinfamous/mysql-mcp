/**
 * mysql-mcp - Package Version (SSoT)
 *
 * Reads the version from package.json at runtime so it never drifts.
 * Uses createRequire because package.json lives outside tsconfig rootDir.
 */

import { createRequire } from "node:module";
import { isRecord } from "./utils/type-guards.js";

const require = createRequire(import.meta.url);
const pkg: unknown = require("../package.json");
const pkgVersion: unknown = isRecord(pkg) ? pkg["version"] : undefined;

/** Package version sourced from package.json (single source of truth) */
export const VERSION: string =
  typeof pkgVersion === "string" ? pkgVersion : "0.0.0";
