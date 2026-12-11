import { constants as fsConstants } from "node:fs";
import { open, readdir, lstat, unlink } from "node:fs/promises";
import { join, basename } from "node:path";
import type {
  BackupConfig,
  SnapshotMetadata,
  SnapshotContent,
} from "../types.js";
import { SNAPSHOT_EXT, SNAPSHOT_EXT_LEGACY } from "./constants.js";
import { decodeSnapshotBuffer, toSnapshotMetadata } from "./snapshot-io.js";
import { logger } from "../../utils/logger.js";

const MAX_LIST_CONCURRENCY = 6;

export function getSnapshotMetaPath(snapshotPath: string): string {
  return `${snapshotPath}.meta.json`;
}

function logUnexpectedIoError(op: string, err: unknown): void {
  const code =
    err !== null && typeof err === "object" && "code" in err
      ? err.code
      : undefined;
  if (code === "ENOENT") return;
  logger.warn(`BackupManager ${op} failed`, {
    module: "SERVER",
    operation: op,
    error: err instanceof Error ? err.message : String(err),
  });
}

// [BOUNDARY]: Windows O_NOFOLLOW === 0 uses lstat fallback + post-open fstat().isFile() + ELOOP suppression for symlink fail-closed safety.
async function readRegularFileNoFollow(filePath: string): Promise<Buffer | null> {
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const flags = fsConstants.O_RDONLY | noFollow;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    if (noFollow === 0) {
      const info = await lstat(filePath);
      if (info.isSymbolicLink()) return null;
    }
    handle = await open(filePath, flags);
    const stats = await handle.stat();
    if (!stats.isFile()) {
      return null;
    }
    return await handle.readFile();
  } catch (err: unknown) {
    if (err !== null && typeof err === "object" && "code" in err && err.code === "ELOOP") {
      return null;
    }
    throw err;
  } finally {
    await handle?.close();
  }
}

/** Read and decode a single snapshot file (rejecting symlinks). */
export async function readSnapshotFile(
  snapshotDir: string,
  filename: string,
): Promise<SnapshotContent | null> {
  const filePath = join(snapshotDir, filename);
  const raw = await readRegularFileNoFollow(filePath);
  if (raw === null) {
    return null;
  }
  return await decodeSnapshotBuffer(raw);
}

async function readSnapshotMetadata(
  snapshotDir: string,
  filename: string,
): Promise<SnapshotMetadata | null> {
  const filePath = join(snapshotDir, filename);
  const metaPath = getSnapshotMetaPath(filePath);
  try {
    const metaBuf = await readRegularFileNoFollow(metaPath);
    if (metaBuf !== null) {
      const meta = toSnapshotMetadata(JSON.parse(metaBuf.toString("utf-8")));
      return { ...meta, filename };
    }
  } catch {
    // Fall back to decompressing full snapshot for legacy entries lacking sidecar .meta.json
  }
  try {
    const parsed = await readSnapshotFile(snapshotDir, filename);
    return parsed ? { ...parsed.metadata, filename } : null;
  } catch (err) {
    logUnexpectedIoError("readSnapshotMetadata", err);
    return null;
  }
}

async function runBoundedPool<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.min(limit, items.length);
  const worker = (): Promise<void> => {
    if (cursor >= items.length) return Promise.resolve();
    const idx = cursor++;
    const item = items[idx];
    if (item === undefined) return worker();
    return fn(item).then((res) => {
      results[idx] = res;
      return worker();
    });
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

/** List snapshot metadata sorted newest-first using sidecars + bounded concurrency. */
export async function listSnapshotsInDir(
  snapshotDir: string,
  ensureDirectory: () => Promise<void>,
): Promise<SnapshotMetadata[]> {
  try {
    await ensureDirectory();
    const files = await readdir(snapshotDir);
    const matchingFiles = files.filter(
      (file) => file.endsWith(SNAPSHOT_EXT) || file.endsWith(SNAPSHOT_EXT_LEGACY),
    );
    const metaList = await runBoundedPool(
      matchingFiles,
      MAX_LIST_CONCURRENCY,
      (file) => readSnapshotMetadata(snapshotDir, file),
    );
    const snapshots: SnapshotMetadata[] = metaList.filter(
      (meta): meta is SnapshotMetadata => meta !== null,
    );
    snapshots.sort((a, b) =>
      a.timestamp > b.timestamp
        ? -1
        : a.timestamp < b.timestamp
          ? 1
          : (a.filename ?? "").localeCompare(b.filename ?? ""),
    );
    return snapshots;
  } catch (err) {
    logUnexpectedIoError("listSnapshots", err);
    return [];
  }
}

/** Load a specific snapshot by filename (rejecting traversal/non-snapshot names). */
export async function getSnapshotInDir(
  snapshotDir: string,
  filename: string,
): Promise<SnapshotContent | null> {
  try {
    const safe = basename(filename);
    if (
      safe === "" ||
      safe === "." ||
      safe === ".." ||
      safe !== filename ||
      filename.includes("/") ||
      filename.includes("\\") ||
      (!safe.endsWith(SNAPSHOT_EXT) && !safe.endsWith(SNAPSHOT_EXT_LEGACY))
    ) {
      return null;
    }
    return await readSnapshotFile(snapshotDir, safe);
  } catch (err) {
    logUnexpectedIoError("getSnapshot", err);
    return null;
  }
}

/** Delete expired or excess snapshots according to retention policy. */
export async function cleanupSnapshotsInDir(
  snapshotDir: string,
  config: BackupConfig,
): Promise<number> {
  try {
    const files = await readdir(snapshotDir);
    const snapshotFiles = files.filter(
      (f) => f.endsWith(SNAPSHOT_EXT) || f.endsWith(SNAPSHOT_EXT_LEGACY),
    );
    if (snapshotFiles.length === 0) return 0;

    const statResults = await runBoundedPool(
      snapshotFiles,
      MAX_LIST_CONCURRENCY,
      async (file) => {
        const filePath = join(snapshotDir, file);
        try {
          const stats = await lstat(filePath);
          if (!stats.isSymbolicLink()) {
            return { name: file, mtime: stats.mtime, path: filePath };
          }
        } catch {
          // skip inaccessible
        }
        return null;
      },
    );
    const fileInfos = statResults.filter(
      (info): info is { name: string; mtime: Date; path: string } => info !== null,
    );
    fileInfos.sort(
      (a, b) => a.mtime.getTime() - b.mtime.getTime() || a.name.localeCompare(b.name),
    );

    const now = Date.now();
    const maxAgeMs = config.maxAgeDays * 24 * 60 * 60 * 1000;
    const toDelete: string[] = [];

    for (const info of fileInfos) {
      const age = now - info.mtime.getTime();
      const overAge = age > maxAgeMs;
      const overCount = fileInfos.length - toDelete.length > config.maxCount;
      if (overAge || overCount) {
        toDelete.push(info.path);
      }
    }

    const deleteResults = await runBoundedPool(
      toDelete,
      MAX_LIST_CONCURRENCY,
      async (filePath) => {
        try {
          await Promise.all([
            unlink(filePath),
            unlink(getSnapshotMetaPath(filePath)).catch(() => null),
          ]);
          return 1;
        } catch {
          // skip undeletable
          return 0;
        }
      },
    );
    const deleted = deleteResults.reduce<number>((sum, n) => sum + n, 0);

    if (deleted > 0) {
      process.stderr.write(
        `[AUDIT-BACKUP] Cleaned up ${String(deleted)} snapshot(s)\n`,
      );
    }

    return deleted;
  } catch (err) {
    logUnexpectedIoError("cleanup", err);
    return 0;
  }
}

/** Return count, oldest age ISO timestamp, and total size in KB for snapshot files. */
export async function getSnapshotStatsInDir(snapshotDir: string): Promise<{
  count: number;
  oldestAge?: string;
  totalSizeKB: number;
}> {
  try {
    const files = await readdir(snapshotDir);
    const snapshotFiles = files.filter(
      (f) => f.endsWith(SNAPSHOT_EXT) || f.endsWith(SNAPSHOT_EXT_LEGACY),
    );
    let totalSize = 0;
    let oldestMtime: Date | undefined;

    const statEntries = await runBoundedPool(
      snapshotFiles,
      MAX_LIST_CONCURRENCY,
      async (file) => {
        try {
          return await lstat(join(snapshotDir, file));
        } catch {
          return null;
        }
      },
    );
    let validCount = 0;
    for (const stats of statEntries) {
      if (stats === null || stats.isSymbolicLink() || !stats.isFile()) {
        continue;
      }
      validCount++;
      totalSize += stats.size;
      if (!oldestMtime || stats.mtime < oldestMtime) {
        oldestMtime = stats.mtime;
      }
    }

    return {
      count: validCount,
      ...(oldestMtime && { oldestAge: oldestMtime.toISOString() }),
      totalSizeKB: Math.round(totalSize / 1024),
    };
  } catch (err) {
    logUnexpectedIoError("getStats", err);
    return { count: 0, totalSizeKB: 0 };
  }
}
