import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import type { SnapshotContent, SnapshotMetadata } from "../types.js";
import { getNumber, getString, isRecord } from "../../utils/type-guards.js";

const gunzipAsync = promisify(gunzip);

/** [BOUNDARY] Narrow untrusted metadata JSON into SnapshotMetadata. */
export function toSnapshotMetadata(meta: unknown): SnapshotMetadata {
  if (!isRecord(meta)) {
    throw new Error("Invalid snapshot metadata");
  }
  const rowCount = meta["rowCount"];
  const totalSizeBytes = meta["totalSizeBytes"];
  const reason = meta["dataSkippedReason"];
  const filename = meta["filename"];
  const dataSkipped = meta["dataSkipped"];
  return {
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
}

/** [BOUNDARY] Narrow untrusted snapshot JSON into SnapshotContent. */
export function toSnapshotContent(val: unknown): SnapshotContent {
  const meta = isRecord(val) ? val["metadata"] : undefined;
  if (!isRecord(val) || !isRecord(meta) || typeof val["ddl"] !== "string") {
    throw new Error("Invalid snapshot content");
  }
  return {
    metadata: toSnapshotMetadata(meta),
    ddl: val["ddl"],
    ...(typeof val["data"] === "string" ? { data: val["data"] } : {}),
  };
}

const MAX_SNAPSHOT_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;

/** Decode a raw snapshot buffer asynchronously (gzipped or plain UTF-8 JSON). */
export async function decodeSnapshotBuffer(raw: Buffer): Promise<SnapshotContent> {
  if (raw[0] === 0x1f && raw[1] === 0x8b) {
    const decompressed = await gunzipAsync(raw, {
      maxOutputLength: MAX_SNAPSHOT_UNCOMPRESSED_BYTES,
    });
    return toSnapshotContent(JSON.parse(decompressed.toString("utf-8")));
  }
  return toSnapshotContent(JSON.parse(raw.toString("utf-8")));
}

/** Extract a target/schema identifier string from raw or nested tool arg objects. */
export function extractStringOrNested(val: unknown): string | undefined {
  if (typeof val === "string" && val.trim() !== "") {
    return val.trim();
  }
  if (Array.isArray(val) && val.length > 0) {
    return extractStringOrNested(val[0]);
  }
  if (isRecord(val)) {
    for (const nestedKey of [
      "name",
      "table",
      "tableName",
      "collection",
      "view",
      "schema",
      "database",
    ]) {
      const nested = val[nestedKey];
      if (typeof nested === "string" && nested.trim() !== "") {
        return nested.trim();
      }
    }
  }
  return undefined;
}
