/**
 * mysql-mcp — Audit Logger Safe File I/O Helpers
 *
 * Enforces O_NOFOLLOW and lstat() symlink checks on JSONL audit log
 * appends, tail reads, and log rotations.
 */

import { constants } from "node:fs";
import { lstat, open, rename, type FileHandle } from "node:fs/promises";
import { getErrorCode } from "../utils/type-guards.js";

const NOFOLLOW_FLAG = constants.O_NOFOLLOW ?? 0;
const WRITE_FLAGS = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | NOFOLLOW_FLAG;
const READ_FLAGS = constants.O_RDONLY | NOFOLLOW_FLAG;

/**
 * Open an audit log file for appending without following symlinks.
 */
export async function openAuditWriteNoFollow(logPath: string): Promise<FileHandle> {
  if (NOFOLLOW_FLAG === 0) await lstatAuditNoSymlink(logPath);
  return await open(logPath, WRITE_FLAGS, 0o600);
}

/**
 * Append a UTF-8 payload to an audit log file without following symlinks.
 */
export async function appendAuditFileNoFollow(logPath: string, payload: string): Promise<void> {
  const fh = await openAuditWriteNoFollow(logPath);
  try {
    await fh.writeFile(payload, { encoding: "utf-8" });
  } finally {
    await fh.close();
  }
}

/**
 * Open an audit log file for reading without following symlinks.
 * Returns null when the file does not exist.
 */
export async function openAuditReadNoFollow(logPath: string): Promise<FileHandle | null> {
  try {
    if (NOFOLLOW_FLAG === 0) await lstatAuditNoSymlink(logPath);
    return await open(logPath, READ_FLAGS);
  } catch (err: unknown) {
    if (getErrorCode(err) === "ENOENT") return null;
    throw err;
  }
}

/**
 * Stat an audit log file via lstat(), rejecting symlinks.
 * Returns null if the path does not exist.
 */
export async function lstatAuditNoSymlink(logPath: string): Promise<{ size: number } | null> {
  try {
    const info = await lstat(logPath);
    if (info.isSymbolicLink()) {
      throw new Error(`Security: Refusing to follow symlink at audit log path: ${logPath}`);
    }
    return { size: info.size };
  } catch (err: unknown) {
    if (getErrorCode(err) === "ENOENT") return null;
    throw err;
  }
}

/**
 * Rotate audit log files (.4 -> .5 ... .1 -> .2, base -> .1) while rejecting symlinks.
 */
export async function rotateAuditFilesNoFollow(logPath: string): Promise<void> {
  await [4, 3, 2, 1].reduce(
    (chain, i) =>
      chain.then(async () => {
        const oldFile = `${logPath}.${String(i)}`;
        const newFile = `${logPath}.${String(i + 1)}`;
        const oldInfo = await lstatAuditNoSymlink(oldFile);
        if (oldInfo === null) return;
        const targetInfo = await lstat(newFile).catch(() => null);
        if (targetInfo?.isSymbolicLink()) {
          throw new Error(`Security: Refusing to overwrite symlink during rotation: ${newFile}`);
        }
        await rename(oldFile, newFile).catch((err: unknown) => {
          const code =
            err !== null && typeof err === "object" && "code" in err ? err.code : undefined;
          if (code !== "ENOENT") {
            throw err;
          }
          return null;
        });
      }),
    Promise.resolve(),
  );

  const rotatedPath = `${logPath}.1`;
  const rotatedInfo = await lstat(rotatedPath).catch(() => null);
  if (rotatedInfo?.isSymbolicLink()) {
    throw new Error(`Security: Refusing to overwrite symlink during rotation: ${rotatedPath}`);
  }
  await rename(logPath, rotatedPath);
}
