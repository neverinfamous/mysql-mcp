import { randomUUID } from "node:crypto";
import {
  writeFile,
  mkdir,
  unlink,
  rename,
} from "node:fs/promises";
import { join, dirname } from "node:path";
import { gzip as gzipCb } from "node:zlib";
import { promisify } from "node:util";
import { sanitizeLogText } from "../../utils/log-sanitizer.js";

const gzipAsync = promisify(gzipCb);

import type {
  BackupConfig,
  SnapshotMetadata,
  SnapshotContent,
} from "../types.js";
import {
  SNAPSHOT_TOOL_ARGS,
  SNAPSHOT_EXT,
  type SnapshotTargetSpec,
} from "./constants.js";
import {
  type SnapshotQueryAdapter,
  buildTableDdl,
  captureVolumeMetadata,
  captureTableData,
  captureSchemaDropSnapshot,
} from "./capture.js";
import { extractStringOrNested } from "./snapshot-io.js";
import {
  getSnapshotMetaPath,
  listSnapshotsInDir,
  getSnapshotInDir,
  cleanupSnapshotsInDir,
  getSnapshotStatsInDir,
} from "./snapshot-store.js";
import { logger } from "../../utils/logger.js";
import {
  parseQualifiedTable,
  validateIdentifier,
  validateQualifiedIdentifier,
} from "../../utils/validators.js";

function pickStringArg(
  args: Record<string, unknown>,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    const extracted = extractStringOrNested(args[key]);
    if (extracted !== undefined) {
      return extracted;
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
    this.stderrMode = auditLogPath.trim().toLowerCase() === "stderr";
    const logDir = dirname(auditLogPath);
    this.snapshotDir = join(logDir, "snapshots");
  }

  shouldSnapshot(toolName: string): boolean {
    return (
      this.config.enabled &&
      !this.stderrMode &&
      Object.hasOwn(SNAPSHOT_TOOL_ARGS, toolName)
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
      const message = sanitizeLogText(err instanceof Error ? err.message : String(err));
      process.stderr.write(
        `[AUDIT-BACKUP] Snapshot failed for ${sanitizeLogText(toolName)}: ${message}\n`,
      );
      return undefined;
    }
  }

  async listSnapshots(): Promise<SnapshotMetadata[]> {
    if (this.stderrMode) return [];
    return listSnapshotsInDir(this.snapshotDir, () => this.ensureDirectory());
  }

  async getSnapshot(filename: string): Promise<SnapshotContent | null> {
    if (this.stderrMode) return null;
    return getSnapshotInDir(this.snapshotDir, filename);
  }

  async cleanup(): Promise<number> {
    if (!this.config.enabled || this.stderrMode) return 0;
    return cleanupSnapshotsInDir(this.snapshotDir, this.config);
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
    return getSnapshotStatsInDir(this.snapshotDir);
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

    const [ddl, { rowCount, totalSizeBytes }] = await Promise.all([
      buildTableDdl(tableName, schemaName, adapter),
      captureVolumeMetadata(tableName, schemaName, adapter),
    ]);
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

  private serializeSnapshotContent(
    content: SnapshotContent,
  ): { finalJson: string; metaJson: string } {
    const initialJson = JSON.stringify(content, null, 2);
    const sizeBytes = Buffer.byteLength(initialJson, "utf-8");
    content.metadata.sizeBytes = sizeBytes;
    // [INVARIANT]: Callers must initialize metadata.sizeBytes = 0 to hit the single-stringify patch fast path.
    const sizeNeedle = '"sizeBytes": 0';
    const sizeIdx = initialJson.indexOf(sizeNeedle);
    const finalJson =
      sizeIdx !== -1
        ? `${initialJson.slice(0, sizeIdx)}"sizeBytes": ${String(sizeBytes)}${initialJson.slice(sizeIdx + sizeNeedle.length)}`
        : JSON.stringify(content, null, 2);
    return { finalJson, metaJson: JSON.stringify(content.metadata) };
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

    const { finalJson, metaJson } = this.serializeSnapshotContent(content);
    const compressed = await gzipAsync(finalJson);
    const filePath = join(this.snapshotDir, filename);
    const tmpPath = `${filePath}.${randomUUID()}.tmp`;
    const metaPath = getSnapshotMetaPath(filePath);
    const tmpMetaPath = `${metaPath}.${randomUUID()}.tmp`;

    const writePromise = (async (): Promise<void> => {
      try {
        await Promise.all([
          writeFile(tmpPath, compressed, { flag: "wx", mode: 0o600 }),
          writeFile(tmpMetaPath, metaJson, { flag: "wx", mode: 0o600 }),
        ]);
        await Promise.all([
          rename(tmpPath, filePath),
          rename(tmpMetaPath, metaPath),
        ]);
      } catch (err: unknown) {
        await Promise.all([
          unlink(tmpPath).catch(() => null),
          unlink(tmpMetaPath).catch(() => null),
        ]);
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

  private async ensureDirectory(): Promise<void> {
    if (this.dirEnsured) return;
    try {
      await mkdir(this.snapshotDir, { recursive: true, mode: 0o700 });
      this.dirEnsured = true;
    } catch (err) {
      logger.error("Failed to create backup snapshot directory", {
        module: "SERVER",
        snapshotDir: this.snapshotDir,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }
}
