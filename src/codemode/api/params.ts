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

export interface ResolvedParamConfig {
  paramMapping: string | string[] | undefined;
  arrayWrapKey: string | undefined;
  hasRestParam: boolean;
}

export function resolveParamConfig(
  methodName: string,
  groupName?: string,
): ResolvedParamConfig {
  const paramMapping = lookupPositionalMapping(methodName, groupName);
  return {
    paramMapping,
    arrayWrapKey: lookupArrayWrapKey(methodName, groupName),
    hasRestParam: Array.isArray(paramMapping) && paramMapping.some((k) => k.startsWith("...")),
  };
}

function normalizeSingleArg(
  methodName: string,
  arg: unknown,
  groupName?: string,
  resolved?: ResolvedParamConfig,
): unknown {
  if (isPlainObject(arg)) {
    return arg;
  }

  if (Array.isArray(arg)) {
    const wrapKey = resolved ? resolved.arrayWrapKey : lookupArrayWrapKey(methodName, groupName);
    return wrapKey !== undefined ? { [wrapKey]: arg } : arg;
  }

  if (
    typeof arg === "string" ||
    typeof arg === "number" ||
    typeof arg === "boolean"
  ) {
    const paramMapping = resolved ? resolved.paramMapping : lookupPositionalMapping(methodName, groupName);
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

function hasNonSlotParamKey(
  obj: Record<string, unknown>,
  paramMapping: string[],
  slotKey: string | undefined,
): boolean {
  for (const key of paramMapping) {
    if (key !== slotKey && Object.hasOwn(obj, key)) {
      return true;
    }
  }
  return false;
}

const FORBIDDEN_MIXIN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function assignSafeParams(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const key of Object.keys(source)) {
    if (!FORBIDDEN_MIXIN_KEYS.has(key)) {
      target[key] = source[key];
    }
  }
}

function normalizeMultiArg(
  methodName: string,
  args: unknown[],
  groupName?: string,
  resolved?: ResolvedParamConfig,
): unknown {
  const lastArg = args[args.length - 1];
  const paramMapping = resolved ? resolved.paramMapping : lookupPositionalMapping(methodName, groupName);

  if (Array.isArray(args[0]) && !(Array.isArray(paramMapping) && paramMapping.length > 1)) {
    const wrapKey = resolved ? resolved.arrayWrapKey : lookupArrayWrapKey(methodName, groupName);
    if (wrapKey !== undefined) {
      const result: Record<string, unknown> = { [wrapKey]: args[0] };
      if (args.length > 1 && isPlainObject(lastArg)) {
        assignSafeParams(result, lastArg);
      }
      return result;
    }
  }

  if (paramMapping === undefined) {
    return args[0];
  }

  if (typeof paramMapping === "string") {
    const result: Record<string, unknown> = { [paramMapping]: args[0] };
    if (args.length > 1 && isPlainObject(lastArg)) {
      assignSafeParams(result, lastArg);
    }
    return result;
  }

  const result: Record<string, unknown> = {};
  const slotKey = paramMapping[args.length - 1];
  let lastArgIsOptionsObject = false;
  if (isPlainObject(lastArg)) {
    const hasRest = resolved
      ? resolved.hasRestParam
      : paramMapping.some((k) => k.startsWith("..."));
    lastArgIsOptionsObject =
      args.length > paramMapping.length ||
      (slotKey !== undefined && !OBJECT_VALUE_SLOT_KEYS.has(slotKey)) ||
      hasRest ||
      hasNonSlotParamKey(lastArg, paramMapping, slotKey);
  }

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
    assignSafeParams(result, lastArg);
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
  resolved?: ResolvedParamConfig,
): unknown {
  if (args.length === 0) return undefined;
  if (args.length === 1) {
    return normalizeSingleArg(methodName, args[0], groupName, resolved);
  }
  return normalizeMultiArg(methodName, args, groupName, resolved);
}
