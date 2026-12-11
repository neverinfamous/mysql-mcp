import type { ColumnInfo, IndexInfo, SchemaInfo, TableInfo } from "../../types/index.js";
import { isRecord } from "../../utils/type-guards.js";

export const INDEX_TYPES = ["BTREE", "HASH", "FULLTEXT", "SPATIAL"] as const;

export function isTableInfo(val: unknown): val is TableInfo {
  return isRecord(val);
}

export function isSchemaInfo(val: unknown): val is SchemaInfo {
  return (
    isRecord(val) &&
    Array.isArray(val["tables"]) &&
    Array.isArray(val["views"]) &&
    Array.isArray(val["indexes"])
  );
}

export function isIndexInfoArray(val: unknown): val is IndexInfo[] {
  return Array.isArray(val);
}

export function isTableInfoArray(val: unknown): val is TableInfo[] {
  return Array.isArray(val);
}

export function isStringArray(val: unknown): val is string[] {
  return Array.isArray(val) && val.every((v) => typeof v === "string");
}

export function isColumnMap(val: unknown): val is Map<string, ColumnInfo[]> {
  return val instanceof Map;
}
