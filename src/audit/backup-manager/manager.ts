import { randomUUID } from "node:crypto";
import {
  writeFile,
  readFile,
  readdir,
  mkdir,
  stat,
  lstat,
  unlink,
  rename,
} from "node:fs/promises";
import { join, dirname, basename } from "node:path";
import { gunzipSync, gzip as gzipCb } from "node:zlib";
import { promisify } from "node:util";

const gzipAsync = promisify(gzipCb);

import type {
  BackupConfig,
  SnapshotMetadata,
  SnapshotContent,
} from "../types.js";
import {
  SNAPSHOT_TOOL_ARGS,
  SNAPSHOT_EXT,
  SNAPSHOT_EXT_LEGACY,
  type SnapshotTargetSpec,
} from "./constants.js";
import {
  type SnapshotQueryAdapter,
  buildTableDdl,
  captureVolumeMetadata,
  captureTableData,
  captureSchemaDropSnapshot,
} from "./capture.js";
import { getNumber, getString, isRecord } from "../../utils/type-guards.js";
import {
  parseQualifiedTable,
  validateIdentifier,
  validateQualifiedIdentifier,
} from "../../utils/validators.js";

/** [BOUNDARY] Narrow untrusted snapshot JSON into SnapshotContent. */
function toSnapshotContent(val: unknown): SnapshotContent {
  const meta = isRecord(val) ? val["metadata"] : undefined;
  if (!isRecord(val) || !isRecord(meta) || typeof val["ddl"] !== "string") {
    throw new Error("Invalid snapshot content");
  }
  const rowCount = meta["rowCount"];
  const totalSizeBytes = meta["totalSizeBytes"];
  const reason = meta["dataSkippedReason"];
  const filename = meta["filename"];
  const dataSkipped = meta["dataSkipped"];
  const metadata: SnapshotMetadata = {
    timestamp: getString(meta, "timestamp"),
    tool: getString(meta, "tool"),
    target: getString(meta, "target"),
    schema: getString(meta, "schema"),
    type: meta["type"] === "ddl+data" ? "ddl+data" : "ddl",
    requestId: getString(meta, "requestId"),
    sizeBytes: getNumber(meta, "sizeBytes"),
    ...(typeof filename === "string" ? { filename } : {}),
    ...(typeof rowCount === "number" ? { rowCount } : {}),
    ...(typeof totalSizeBytes === "number" ? { totalSizeBytes } : {}),
    ...(typeof dataSkipped === "boolean" ? { dataSkipped } : {}),
    ...(typeof reason === "string" ? { dataSkippedReason: reason } : {}),
  };
  return {
    metadata,
    ddl: val["ddl"],
    ...(typeof val["data"] === "string" ? { data: val["data"] } : {}),
  };
}

function pickStringArg(
  args: Record<string, unknown>,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "string" && val.trim() !== "") {
      return val.trim();
    }
  }
  return undefined;
}

export class BackupManager {
  readonly config: BackupConfig;
  private readonly snapshotDir: string;
  private readonly stderrMode: boolean;
  private dirEnsured = false;
  private readonly pendingWrites = new Set<Promise<void>>();

  constructor(config: BackupConfig, auditLogPath: string) {
    this.config = config;
    this.stderrMode = auditLogPath.toLowerCase() === "stderr";
    const logDir = dirname(auditLogPath);
    this.snapshotDir = join(logDir, "snapshots");
  }

  shouldSnapshot(toolName: string): boolean {
    return (
      this.config.enabled && !this.stderrMode && toolName in SNAPSHOT_TOOL_ARGS
    );
  }

  private async resolveTargetAndSchema(
    mapping: SnapshotTargetSpec,
    args: Record<string, unknown>,
    adapter: SnapshotQueryAdapter,
  ): Promise<{ target: string; schema: string }> {
    const targetKeys = mapping.targetKeys ?? [mapping.targetKey];
    const target = pickStringArg(args, targetKeys) ?? "unknown";
    const schemaKeys =
      mapping.schemaKeys ?? (mapping.schemaKey ? [mapping.schemaKey] : []);
    let schema =
      schemaKeys.length > 0 ? pickStringArg(args, schemaKeys) : undefined;

    if (!schema) {
      try {
        const dbRes = await adapter.executeQuery("SELECT DATABASE() as db");
        const dbVal = dbRes.rows?.[0]?.["db"];
        schema = typeof dbVal === "string" && dbVal !== "" ? dbVal : "mysql";
      } catch {
        schema = "mysql";
      }
    }
    return { target, schema };
  }

  async createSnapshot(
    toolName: string,
    args: Record<string, unknown>,
    requestId: string,
    adapter: SnapshotQueryAdapter,
    logAs?: string,
  ): Promise<string | undefined> {
    if (!this.shouldSnapshot(toolName)) return undefined;

    try {
      const mapping = SNAPSHOT_TOOL_ARGS[toolName];
      if (!mapping) return undefined;

      const { target, schema } = await this.resolveTargetAndSchema(
        mapping,
        args,
        adapter,
      );

      if (toolName === "mysql_drop_schema") {
        validateIdentifier(target, "schema");
        const ddl = await captureSchemaDropSnapshot(target, adapter);
        return await this.writeSnapshot(
          logAs ?? toolName,
          target,
          target,
          requestId,
          ddl,
        );
      }

      validateQualifiedIdentifier(target, "table");
      validateIdentifier(schema, "schema");

      return await this.captureObjectSnapshot(
        logAs ?? toolName,
        target,
        schema,
        requestId,
        adapter,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `[AUDIT-BACKUP] Snapshot failed for ${toolName}: ${message}\n`,
      );
      return undefined;
    }
  }

  async listSnapshots(): Promise<SnapshotMetadata[]> {
    if (this.stderrMode) return [];
    try {
      await this.ensureDirectory();
      const files = await readdir(this.snapshotDir);
      const matchingFiles = files.filter(
        (file) => file.endsWith(SNAPSHOT_EXT) || file.endsWith(SNAPSHOT_EXT_LEGACY),
      );
      const loaded = await Promise.all(
        matchingFiles.map(async (file): Promise<SnapshotMetadata | null> => {
          try {
            const parsed = await this.readSnapshotFile(file);
            return parsed ? { ...parsed.metadata, filename: file } : null;
          } catch {
            // Skip corrupt or symlink entries
            return null;
          }
        }),
      );
      const snapshots = loaded.filter((s): s is SnapshotMetadata => s !== null);

      snapshots.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
      return snapshots;
    } catch {
      return [];
    }
  }

  async getSnapshot(filename: string): Promise<SnapshotContent | null> {
    if (this.stderrMode) return null;
    try {
      const safe = basename(filename);
      return await this.readSnapshotFile(safe);
    } catch {
      return null;
    }
  }

  async cleanup(): Promise<number> {
    if (!this.config.enabled || this.stderrMode) return 0;

    try {
      const files = await readdir(this.snapshotDir);
      const snapshotFiles = files.filter(
        (f) => f.endsWith(SNAPSHOT_EXT) || f.endsWith(SNAPSHOT_EXT_LEGACY),
      );

      if (snapshotFiles.length === 0) return 0;

      const statResults = await Promise.all(
        snapshotFiles.map(async (file) => {
          const filePath = join(this.snapshotDir, file);
          try {
            const stats = await lstat(filePath);
            if (!stats.isSymbolicLink()) {
              return { name: file, mtime: stats.mtime, path: filePath };
            }
          } catch {
            // skip inaccessible
          }
          return null;
        }),
      );
      const fileInfos = statResults.filter(
        (info): info is { name: string; mtime: Date; path: string } => info !== null,
      );

      fileInfos.sort((a, b) => a.mtime.getTime() - b.mtime.getTime());

      const now = Date.now();
      const maxAgeMs = this.config.maxAgeDays * 24 * 60 * 60 * 1000;
      const toDelete: string[] = [];

      for (const info of fileInfos) {
        const age = now - info.mtime.getTime();
        const overAge = age > maxAgeMs;
        const overCount = fileInfos.length - toDelete.length > this.config.maxCount;
        if (overAge || overCount) {
          toDelete.push(info.path);
        }
      }

      const deleteResults = await Promise.all(
        toDelete.map(async (filePath) => {
          try {
            await unlink(filePath);
            return 1;
          } catch {
            // skip undeletable
            return 0;
          }
        }),
      );
      const deleted = deleteResults.reduce<number>((sum, n) => sum + n, 0);

      if (deleted > 0) {
        process.stderr.write(
          `[AUDIT-BACKUP] Cleaned up ${String(deleted)} snapshot(s)\n`,
        );
      }

      return deleted;
    } catch {
      return 0;
    }
  }

  async flush(): Promise<void> {
    if (this.pendingWrites.size > 0) {
      await Promise.allSettled(this.pendingWrites);
    }
  }

  async getStats(): Promise<{
    count: number;
    oldestAge?: string;
    totalSizeKB: number;
  }> {
    if (this.stderrMode) return { count: 0, totalSizeKB: 0 };
    try {
      const files = await readdir(this.snapshotDir);
      const snapshotFiles = files.filter(
        (f) => f.endsWith(SNAPSHOT_EXT) || f.endsWith(SNAPSHOT_EXT_LEGACY),
      );
      let totalSize = 0;
      let oldestMtime: Date | undefined;

      const statEntries = await Promise.all(
        snapshotFiles.map(async (file) => {
          try {
            return await stat(join(this.snapshotDir, file));
          } catch {
            return null;
          }
        }),
      );
      for (const stats of statEntries) {
        if (stats === null) continue;
        totalSize += stats.size;
        if (!oldestMtime || stats.mtime < oldestMtime) {
          oldestMtime = stats.mtime;
        }
      }

      return {
        count: snapshotFiles.length,
        ...(oldestMtime && { oldestAge: oldestMtime.toISOString() }),
        totalSizeKB: Math.round(totalSize / 1024),
      };
    } catch {
      return { count: 0, totalSizeKB: 0 };
    }
  }

  private async captureObjectSnapshot(
    toolName: string,
    target: string,
    schema: string,
    requestId: string,
    adapter: SnapshotQueryAdapter,
  ): Promise<string | undefined> {
    const parsed = parseQualifiedTable(target);
    const tableName = parsed.table || target;
    const schemaName =
      parsed.schema !== undefined && parsed.schema !== ""
        ? parsed.schema
        : schema;

    const ddl = await buildTableDdl(tableName, schemaName, adapter);
    const { rowCount, totalSizeBytes } = await captureVolumeMetadata(
      tableName,
      schemaName,
      adapter,
    );
    const { data, dataSkipped, dataSkippedReason } = await captureTableData(
      tableName,
      schemaName,
      totalSizeBytes,
      adapter,
      this.config,
    );

    return this.writeSnapshot(
      toolName,
      tableName,
      schemaName,
      requestId,
      ddl,
      data,
      {
        ...(rowCount !== undefined && { rowCount }),
        ...(totalSizeBytes !== undefined && { totalSizeBytes }),
        ...(dataSkipped && { dataSkipped }),
        ...(dataSkippedReason !== undefined && { dataSkippedReason }),
      },
    );
  }

  private async writeSnapshot(
    tool: string,
    target: string,
    schema: string,
    requestId: string,
    ddl: string,
    data?: string,
    volumeMeta?: {
      rowCount?: number;
      totalSizeBytes?: number;
      dataSkipped?: boolean;
      dataSkippedReason?: string;
    },
  ): Promise<string | undefined> {
    await this.ensureDirectory();

    const timestamp = new Date().toISOString();
    const safeTarget = target.replace(/[^a-zA-Z0-9_-]/g, "_");
    const safeTool = tool.replace(/[^a-zA-Z0-9_-]/g, "_");
    const filename = `${timestamp.replace(/[:.]/g, "-")}_${safeTool}_${safeTarget}${SNAPSHOT_EXT}`;

    const content: SnapshotContent = {
      metadata: {
        timestamp,
        tool,
        target,
        schema,
        type: data ? "ddl+data" : "ddl",
        requestId,
        sizeBytes: 0,
        ...(volumeMeta?.rowCount !== undefined && {
          rowCount: volumeMeta.rowCount,
        }),
        ...(volumeMeta?.totalSizeBytes !== undefined && {
          totalSizeBytes: volumeMeta.totalSizeBytes,
        }),
        ...(volumeMeta?.dataSkipped && { dataSkipped: true }),
        ...(volumeMeta?.dataSkippedReason && {
          dataSkippedReason: volumeMeta.dataSkippedReason,
        }),
      },
      ddl,
      data,
    };

    const initialJson = JSON.stringify(content, null, 2);
    content.metadata.sizeBytes = Buffer.byteLength(initialJson, "utf-8");
    const finalJson = JSON.stringify(content, null, 2);

    const compressed = await gzipAsync(Buffer.from(finalJson, "utf-8"));
    const filePath = join(this.snapshotDir, filename);
    const tmpPath = `${filePath}.${randomUUID()}.tmp`;

    const writePromise = (async (): Promise<void> => {
      try {
        await writeFile(tmpPath, compressed, { flag: "wx", mode: 0o600 });
        await rename(tmpPath, filePath);
      } catch (err: unknown) {
        await unlink(tmpPath).catch(() => null);
        throw err;
      }
    })();

    this.pendingWrites.add(writePromise);
    try {
      await writePromise;
    } finally {
      this.pendingWrites.delete(writePromise);
    }

    return filename;
  }

  private async readSnapshotFile(
    filename: string,
  ): Promise<SnapshotContent | null> {
    const filePath = join(this.snapshotDir, filename);
    const stats = await lstat(filePath);
    if (stats.isSymbolicLink()) {
      return null;
    }
    const raw = await readFile(filePath);

    if (raw[0] === 0x1f && raw[1] === 0x8b) {
      const decompressed = gunzipSync(raw);
      return toSnapshotContent(JSON.parse(decompressed.toString("utf-8")));
    }

    return toSnapshotContent(JSON.parse(raw.toString("utf-8")));
  }

  private async ensureDirectory(): Promise<void> {
    if (this.dirEnsured) return;
    try {
      await mkdir(this.snapshotDir, { recursive: true });
      this.dirEnsured = true;
    } catch {
      this.dirEnsured = true;
    }
  }
}
