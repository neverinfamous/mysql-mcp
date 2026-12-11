import {
  resolve,
  dirname,
  join,
  relative,
  isAbsolute,
  sep,
  parse as pathParse,
} from "node:path";
import { realpathSync, existsSync, lstatSync } from "node:fs";
import { realpath as realpathAsync, lstat as lstatAsync } from "node:fs/promises";
import { ValidationError, MySQLMcpError } from "../types/modules/errors.js";
import { ErrorCategory } from "../types/modules/error-types.js";
import { logger } from "./logger.js";

const WINDOWS_RESERVED_NAME_RE =
  /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

const VALID_IO_EXTENSIONS = [
  ".sql",
  ".csv",
  ".tsv",
  ".json",
  ".jsonl",
  ".ndjson",
  ".txt",
  ".log",
  ".dump",
  ".gz",
  ".zst",
];

/**
 * Thrown when a path validation fails the security boundaries.
 */
export class IoPathError extends MySQLMcpError {
  constructor(message: string) {
    super(message, "SECURITY_ERROR", ErrorCategory.VALIDATION, {
      suggestion: "Check that the target path is within the allowed IO roots.",
      recoverable: false,
    });
    this.name = "IoPathError";
  }
}

function validateRawIoPathSyntax(targetPath: string): string[] {
  if (!targetPath || targetPath.includes("\x00")) {
    throw new IoPathError("Security: path must be non-empty without null bytes.");
  }

  if (
    /^\s*file:/i.test(targetPath) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]{1,}:/.test(targetPath) ||
    targetPath.includes("?")
  ) {
    throw new IoPathError(
      "Security: URIs and query parameters are not allowed.",
    );
  }

  if (/^[\\/]{2}/.test(targetPath)) {
    throw new IoPathError("Security: UNC network paths are not allowed.");
  }

  if (!isAbsolute(targetPath)) {
    throw new IoPathError(
      "Security: IO target path must be an absolute path.",
    );
  }

  if (targetPath.endsWith("/") || targetPath.endsWith("\\")) {
    throw new IoPathError(
      "Security: target path must reference a file, not a trailing-slash directory.",
    );
  }

  const normalized = targetPath.replace(/\\/g, "/");
  if (normalized.startsWith("//")) {
    throw new IoPathError("Security: UNC network paths are not allowed.");
  }
  return normalized.split("/");
}

function validatePathSegments(
  segments: string[],
  validateExtension: boolean,
): void {
  if (segments.some((s) => s === "..")) {
    throw new IoPathError("Security: Path traversal (..) detected.");
  }

  const hasWinDrive = /^[a-zA-Z]:$/.test(segments[0] ?? "");
  for (let idx = 0; idx < segments.length; idx += 1) {
    const seg = segments[idx];
    if (seg === undefined || seg === "") continue;
    if (idx === 0 && hasWinDrive) continue;

    if (seg.includes(":")) {
      throw new IoPathError(
        "Security: alternate data stream or colon syntax is not allowed.",
      );
    }
    if (seg.startsWith(".")) {
      throw new IoPathError("Security: Cannot access hidden files or dotfiles.");
    }
    if (seg !== "." && (seg.endsWith(".") || seg.endsWith(" "))) {
      throw new IoPathError(
        "Security: trailing dots or whitespace in path segments are not allowed.",
      );
    }
    if (WINDOWS_RESERVED_NAME_RE.test(seg)) {
      throw new IoPathError(
        "Security: reserved device names are not allowed in file paths.",
      );
    }
  }

  const base = segments[segments.length - 1];
  if (!base) {
    throw new IoPathError("Security: Invalid path structure.");
  }

  if (validateExtension) {
    const hasValidExt = VALID_IO_EXTENSIONS.some((ext) =>
      base.toLowerCase().endsWith(ext),
    );
    if (!hasValidExt) {
      throw new IoPathError(
        `Security: Invalid file extension. Allowed extensions are: ${VALID_IO_EXTENSIONS.join(", ")}`,
      );
    }
  }
}

// [BOUNDARY]: Walk up to nearest existing ancestor via realpath so non-existent paths under symlinked parents cannot escape ALLOWED_IO_ROOTS.
function resolveRealTargetPath(targetPath: string): string {
  const resolved = resolve(targetPath);
  let currentDir = resolved;
  let existingRealPath = "";

  while (currentDir !== pathParse(currentDir).root) {
    try {
      existingRealPath = realpathSync(currentDir);
      break;
    } catch {
      currentDir = dirname(currentDir);
    }
  }

  if (!existingRealPath) {
    try {
      existingRealPath = realpathSync(currentDir);
    } catch {
      existingRealPath = currentDir;
    }
  }

  const remainder = relative(currentDir, resolved);
  return remainder ? join(existingRealPath, remainder) : existingRealPath;
}

const safeRootsCache = new WeakMap<
  readonly string[],
  { snapshot: readonly string[]; safeRoots: string[] }
>();

function getCanonicalSafeRoots(allowedRoots: readonly string[]): string[] {
  const cached = safeRootsCache.get(allowedRoots);
  if (
    cached?.snapshot.length === allowedRoots.length &&
    cached.snapshot.every((r, idx) => r === allowedRoots[idx])
  ) {
    return cached.safeRoots;
  }
  const safeRoots: string[] = [];
  for (const root of allowedRoots) {
    if (!isAbsolute(root)) continue;
    try {
      safeRoots.push(realpathSync(resolve(root)));
    } catch {
      safeRoots.push(resolve(root));
    }
  }
  safeRootsCache.set(allowedRoots, {
    snapshot: allowedRoots.slice(),
    safeRoots,
  });
  return safeRoots;
}

async function resolveNearestRealDirAsync(
  currentDir: string,
): Promise<{ dir: string; realDir: string }> {
  try {
    const realDir = await realpathAsync(currentDir);
    return { dir: currentDir, realDir };
  } catch {
    const parent = dirname(currentDir);
    if (parent === currentDir || currentDir === pathParse(currentDir).root) {
      return { dir: currentDir, realDir: currentDir };
    }
    return resolveNearestRealDirAsync(parent);
  }
}

async function resolveRealTargetPathAsync(targetPath: string): Promise<string> {
  const resolved = resolve(targetPath);
  const { dir, realDir } = await resolveNearestRealDirAsync(resolved);
  const remainder = relative(dir, resolved);
  return remainder ? join(realDir, remainder) : realDir;
}

async function getCanonicalSafeRootsAsync(
  allowedRoots: readonly string[],
): Promise<string[]> {
  const cached = safeRootsCache.get(allowedRoots);
  if (
    cached?.snapshot.length === allowedRoots.length &&
    cached.snapshot.every((r, idx) => r === allowedRoots[idx])
  ) {
    return cached.safeRoots;
  }
  const safeRoots = await Promise.all(
    allowedRoots
      .filter((root) => isAbsolute(root))
      .map(async (root) => {
        try {
          return await realpathAsync(resolve(root));
        } catch {
          return resolve(root);
        }
      }),
  );
  safeRootsCache.set(allowedRoots, {
    snapshot: allowedRoots.slice(),
    safeRoots,
  });
  return safeRoots;
}

/**
 * Async variant of {@link assertSafeIoPath} using non-blocking fs/promises calls.
 */
export async function assertSafeIoPathAsync(
  targetPath: string,
  allowedRoots: string[],
  validateExtension = true,
): Promise<void> {
  const segments = validateRawIoPathSyntax(targetPath);
  validatePathSegments(segments, validateExtension);

  if (allowedRoots.length === 0) {
    throw new IoPathError(
      "No allowed input/output roots configured for sandbox boundary. Please configure ALLOWED_IO_ROOTS env variable or pass --allowed-io-roots with absolute paths to enable filesystem operations.",
    );
  }

  const resolved = resolve(targetPath);
  const [finalTargetPath, safeRoots] = await Promise.all([
    resolveRealTargetPathAsync(targetPath),
    getCanonicalSafeRootsAsync(allowedRoots),
  ]);

  const isAllowed = safeRoots.some((root) => {
    const rel = relative(root, finalTargetPath);
    return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
  });

  if (!isAllowed) {
    throw new IoPathError(
      `Directory path escapes allowed sandbox boundaries: ${targetPath}`,
    );
  }

  let isSymlink = false;
  try {
    const stats = await lstatAsync(resolved);
    if (stats.isSymbolicLink()) {
      isSymlink = true;
    }
  } catch {
    // If file does not exist, that's fine
  }

  if (isSymlink) {
    throw new IoPathError(
      `Symlinks are strictly forbidden for file operations: ${targetPath}`,
    );
  }
}

/**
 * Validates that a target filesystem path is strictly bounded within the allowed IO roots.
 */
export function assertSafeIoPath(
  targetPath: string,
  allowedRoots: string[],
  validateExtension = true,
): void {
  const segments = validateRawIoPathSyntax(targetPath);
  validatePathSegments(segments, validateExtension);

  const resolved = resolve(targetPath);
  const finalTargetPath = resolveRealTargetPath(targetPath);

  if (allowedRoots.length === 0) {
    throw new IoPathError(
      "No allowed input/output roots configured for sandbox boundary. Please configure ALLOWED_IO_ROOTS env variable or pass --allowed-io-roots with absolute paths to enable filesystem operations.",
    );
  }

  const safeRoots = getCanonicalSafeRoots(allowedRoots);

  const isAllowed = safeRoots.some((root) => {
    const rel = relative(root, finalTargetPath);
    return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
  });

  if (!isAllowed) {
    throw new IoPathError(
      `Directory path escapes allowed sandbox boundaries: ${targetPath}`,
    );
  }

  let isSymlink = false;
  try {
    const stats = lstatSync(resolved);
    if (stats.isSymbolicLink()) {
      isSymlink = true;
    }
  } catch {
    // If file does not exist, that's fine
  }

  if (isSymlink) {
    throw new IoPathError(
      `Symlinks are strictly forbidden for file operations: ${targetPath}`,
    );
  }
}

/**
 * Parses and validates the raw ALLOWED_IO_ROOTS input from CLI or env.
 */
export function parseAllowedIoRoots(
  raw: string | undefined,
): string[] | undefined {
  if (!raw) return undefined;

  if (raw.length > 51200) {
    throw new ValidationError(
      "ALLOWED_IO_ROOTS configuration exceeds size limit (50KB)",
    );
  }

  let paths: string[];

  try {
    if (raw.trim().startsWith("[")) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        paths = parsed.filter(
          (p): p is string => typeof p === "string" && isAbsolute(p),
        );
        const nonAbsolute = parsed.filter(
          (p) => typeof p !== "string" || !isAbsolute(p),
        );
        if (nonAbsolute.length > 0) {
          logger.warn(
            `ALLOWED_IO_ROOTS ignored non-absolute paths: ${nonAbsolute.join(", ")}`,
          );
        }
      } else {
        throw new ValidationError("Must be an array of paths");
      }
    } else {
      const allPaths = raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      paths = allPaths.filter((p) => isAbsolute(p));
      const nonAbsolute = allPaths.filter((p) => !isAbsolute(p));
      if (nonAbsolute.length > 0) {
        logger.warn(
          `ALLOWED_IO_ROOTS ignored non-absolute paths: ${nonAbsolute.join(", ")}`,
        );
      }
    }
  } catch (e: unknown) {
    const errName = e instanceof Error ? e.message : String(e);
    throw new ValidationError(
      `Invalid ALLOWED_IO_ROOTS configuration: ${errName}`,
      {
        cause: e instanceof Error ? e : undefined,
      },
    );
  }

  for (const p of paths) {
    try {
      if (!existsSync(p)) {
        logger.warn(`ALLOWED_IO_ROOTS path does not exist: ${p}`);
      }
    } catch {
      // ignore
    }
  }

  return paths;
}
