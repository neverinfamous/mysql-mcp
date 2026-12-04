import { POSITIONAL_PARAM_MAP, ARRAY_WRAP_MAP } from "./constants/index.js";

function lookupPositionalMapping(
  methodName: string,
  groupName?: string,
): string | string[] | undefined {
  if (groupName !== undefined) {
    const qualified = POSITIONAL_PARAM_MAP[`${groupName}.${methodName}`];
    if (qualified !== undefined) {
      return qualified;
    }
  }
  return POSITIONAL_PARAM_MAP[methodName];
}

function lookupArrayWrapKey(
  methodName: string,
  groupName?: string,
): string | undefined {
  if (groupName !== undefined) {
    const qualified = ARRAY_WRAP_MAP[`${groupName}.${methodName}`];
    if (qualified !== undefined) {
      return qualified;
    }
  }
  return ARRAY_WRAP_MAP[methodName];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Slots whose positional value can legitimately be a plain object rather than an options bag. */
const OBJECT_VALUE_SLOT_KEYS = new Set([
  "value",
  "document",
  "patch",
  "data",
  "query",
  "geometry",
  "geometry1",
  "geometry2",
  "json1",
  "json2",
]);

function normalizeSingleArg(
  methodName: string,
  arg: unknown,
  groupName?: string,
): unknown {
  if (isPlainObject(arg)) {
    return arg;
  }

  if (Array.isArray(arg)) {
    const wrapKey = lookupArrayWrapKey(methodName, groupName);
    return wrapKey !== undefined ? { [wrapKey]: arg } : arg;
  }

  if (
    typeof arg === "string" ||
    typeof arg === "number" ||
    typeof arg === "boolean"
  ) {
    const paramMapping = lookupPositionalMapping(methodName, groupName);
    if (typeof paramMapping === "string") {
      return { [paramMapping]: arg };
    }
    if (Array.isArray(paramMapping) && paramMapping[0] !== undefined) {
      return { [paramMapping[0]]: arg };
    }
    if (typeof arg === "string") {
      return { sql: arg, query: arg, table: arg, name: arg };
    }
  }

  return arg;
}

function normalizeMultiArg(
  methodName: string,
  args: unknown[],
  groupName?: string,
): unknown {
  const lastArg = args[args.length - 1];

  if (Array.isArray(args[0])) {
    const wrapKey = lookupArrayWrapKey(methodName, groupName);
    if (wrapKey !== undefined) {
      const result: Record<string, unknown> = { [wrapKey]: args[0] };
      if (args.length > 1 && isPlainObject(lastArg)) {
        Object.assign(result, lastArg);
      }
      return result;
    }
  }

  const paramMapping = lookupPositionalMapping(methodName, groupName);
  if (paramMapping === undefined) {
    return args[0];
  }

  if (typeof paramMapping === "string") {
    const result: Record<string, unknown> = { [paramMapping]: args[0] };
    if (args.length > 1 && isPlainObject(lastArg)) {
      Object.assign(result, lastArg);
    }
    return result;
  }

  const result: Record<string, unknown> = {};
  const slotKey = paramMapping[args.length - 1];
  const hasRestParam = paramMapping.some((k) => k.startsWith("..."));
  const lastArgIsOptionsObject =
    isPlainObject(lastArg) &&
    (args.length > paramMapping.length ||
      hasRestParam ||
      (slotKey !== undefined && !OBJECT_VALUE_SLOT_KEYS.has(slotKey)) ||
      Object.keys(lastArg).some(
        (k) => k !== slotKey && paramMapping.includes(k),
      ));

  const argsToMap = lastArgIsOptionsObject ? args.length - 1 : args.length;
  for (let i = 0; i < paramMapping.length && i < argsToMap; i++) {
    const key = paramMapping[i];
    if (key !== undefined) {
      if (key.startsWith("...")) {
        const restArgs = args.slice(i, argsToMap);
        result[key.slice(3)] =
          restArgs.length === 1 && Array.isArray(restArgs[0])
            ? restArgs[0]
            : restArgs;
        break;
      }
      result[key] = args[i];
    }
  }

  if (
    (args.length > paramMapping.length || lastArgIsOptionsObject) &&
    isPlainObject(lastArg)
  ) {
    Object.assign(result, lastArg);
  }

  return result;
}

/**
 * Normalize parameters to support positional arguments.
 * Handles both single positional args and multiple positional args.
 */
export function normalizeParams(
  methodName: string,
  args: unknown[],
  groupName?: string,
): unknown {
  if (args.length === 0) return undefined;
  if (args.length === 1) {
    return normalizeSingleArg(methodName, args[0], groupName);
  }
  return normalizeMultiArg(methodName, args, groupName);
}
