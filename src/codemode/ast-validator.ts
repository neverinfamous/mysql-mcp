/**
 * mysql-mcp - Code Mode AST Security Validator
 *
 * Pre-execution Acorn AST walker that blocks prototype/reflective escapes,
 * dynamic imports, `with` statements, and forbidden runtime globals.
 */

import { createHash } from "node:crypto";
import * as acorn from "acorn";
import type { SandboxResult } from "./types.js";
import { isRecord } from "../utils/type-guards.js";
import { ValidationError } from "../types/modules/errors.js";

const astHashCache = new Set<string>();
const MAX_AST_CACHE_SIZE = 500;

const FORBIDDEN_IDENTIFIERS = new Set([
  "process",
  "require",
  "global",
  "globalThis",
  "eval",
  "Function",
  "Proxy",
  "Reflect",
  "WebAssembly",
  "SharedArrayBuffer",
  "Symbol",
  "import",
]);

const FORBIDDEN_MEMBER_PROPS = new Set([
  "constructor",
  "__proto__",
  "prototype",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

const DESTRUCTURE_PROTOTYPE_PROPS = new Set([
  "getPrototypeOf",
  "setPrototypeOf",
  "defineProperty",
  "defineProperties",
]);

function resolveStaticStringExpr(node: unknown): string | null {
  if (!isRecord(node)) return null;
  if (node["type"] === "Literal" && typeof node["value"] === "string") {
    return node["value"];
  }
  if (node["type"] === "TemplateLiteral") {
    const quasis = node["quasis"];
    const exprs = node["expressions"];
    if (
      Array.isArray(exprs) &&
      exprs.length === 0 &&
      Array.isArray(quasis) &&
      quasis.length === 1
    ) {
      const q: unknown = quasis[0];
      const qValue = isRecord(q) ? q["value"] : undefined;
      const cooked = isRecord(qValue) ? qValue["cooked"] : undefined;
      return typeof cooked === "string" ? cooked : null;
    }
  }
  if (node["type"] === "BinaryExpression" && node["operator"] === "+") {
    const left = resolveStaticStringExpr(node["left"]);
    const right = resolveStaticStringExpr(node["right"]);
    if (left !== null && right !== null) return left + right;
  }
  return null;
}

function checkObjectPatternProps(n: Record<string, unknown>): void {
  const properties = n["properties"];
  if (!Array.isArray(properties)) return;
  for (const prop of properties) {
    if (!isRecord(prop) || prop["type"] !== "Property") continue;
    const key = prop["key"];
    if (!isRecord(key)) continue;
    const computed = prop["computed"] === true;
    const staticKey = resolveStaticStringExpr(key);
    let name: string | null = null;
    if (!computed && key["type"] === "Identifier" && typeof key["name"] === "string") {
      name = key["name"];
    } else if (staticKey !== null) {
      name = staticKey;
    }
    if (
      name !== null &&
      (FORBIDDEN_MEMBER_PROPS.has(name) || DESTRUCTURE_PROTOTYPE_PROPS.has(name))
    ) {
      throw new ValidationError(`Property access to '${name}' is forbidden.`);
    }
  }
}

function checkMemberProperty(n: Record<string, unknown>): void {
  const prop = n["property"];
  if (!isRecord(prop)) return;
  const computed = n["computed"] === true;
  if (
    !computed &&
    prop["type"] === "Identifier" &&
    typeof prop["name"] === "string" &&
    (FORBIDDEN_MEMBER_PROPS.has(prop["name"]) || DESTRUCTURE_PROTOTYPE_PROPS.has(prop["name"]))
  ) {
    throw new ValidationError(`Property access to '${prop["name"]}' is forbidden.`);
  }
  if (!computed) return;
  const staticProp = resolveStaticStringExpr(prop);
  if (
    staticProp !== null &&
    (FORBIDDEN_MEMBER_PROPS.has(staticProp) || DESTRUCTURE_PROTOTYPE_PROPS.has(staticProp))
  ) {
    throw new ValidationError(`Property access to '${staticProp}' is forbidden.`);
  }
}

function validateAstNode(
  node: unknown,
  parentType?: string,
  parentKey?: string,
  parentComputed?: boolean,
): void {
  if (!isRecord(node)) {
    return;
  }
  const nodeType = typeof node["type"] === "string" ? node["type"] : "";

  if (
    nodeType === "WithStatement" ||
    nodeType === "ImportExpression" ||
    nodeType === "MetaProperty"
  ) {
    const label =
      nodeType === "WithStatement"
        ? "with"
        : nodeType === "ImportExpression"
          ? "import()"
          : "import.meta";
    throw new ValidationError(`'${label}' is forbidden in sandbox code.`);
  }

  if (nodeType === "MemberExpression") {
    checkMemberProperty(node);
  } else if (nodeType === "ObjectPattern") {
    checkObjectPatternProps(node);
  }

  const isNonComputedPropertyKey =
    parentComputed !== true &&
    ((parentType === "MemberExpression" && parentKey === "property") ||
      (parentType === "Property" && parentKey === "key") ||
      (parentType === "MethodDefinition" && parentKey === "key"));

  if (
    nodeType === "Identifier" &&
    !isNonComputedPropertyKey &&
    typeof node["name"] === "string" &&
    FORBIDDEN_IDENTIFIERS.has(node["name"])
  ) {
    throw new ValidationError(`Access to '${node["name"]}' is forbidden.`);
  }

  const ownComputed = node["computed"] === true;
  for (const [key, value] of Object.entries(node)) {
    if (key === "loc" || key === "start" || key === "end") continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        validateAstNode(item, nodeType, key, ownComputed);
      }
    } else {
      validateAstNode(value, nodeType, key, ownComputed);
    }
  }
}

/**
 * Validate user code AST before execution in an isolate.
 * Returns null if valid, or a SandboxResult error payload on failure.
 */
export function validateAstOrError(code: string): SandboxResult | null {
  try {
    const wrappedCode = `async function __wrapper() {\n${code}\n}`;
    const codeHash = createHash("sha256").update(wrappedCode, "utf8").digest("hex");
    if (!astHashCache.has(codeHash)) {
      const ast = acorn.parse(wrappedCode, { ecmaVersion: "latest", sourceType: "script" });
      validateAstNode(ast);
      if (astHashCache.size >= MAX_AST_CACHE_SIZE) {
        const firstKey = astHashCache.values().next().value;
        if (firstKey !== undefined) astHashCache.delete(firstKey);
      }
      astHashCache.add(codeHash);
    }
    return null;
  } catch (e: unknown) {
    return {
      success: false,
      error: "Code validation failed: " + (e instanceof Error ? e.message : String(e)),
      code: "VALIDATION_ERROR",
      category: "validation",
      recoverable: false,
      metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
    };
  }
}
