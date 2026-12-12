import { describe, it, expect } from "vitest";
import { transformAutoReturn } from "../auto-return.js";
import { stripJsCommentsPreserveStrings } from "../js-comment-stripper.js";
import {
  createJsRegexTracker,
  isRegexAtTracker,
  trackJsPlainSlice,
} from "../js-regex-tracker.js";

function isRegexAtEnd(source: string): boolean {
  const tracker = createJsRegexTracker();
  trackJsPlainSlice(tracker, source, 0, source.length);
  return isRegexAtTracker(tracker);
}

describe("transformAutoReturn", () => {
  it("should prepend return to a single expression statement", () => {
    expect(transformAutoReturn("42")).toBe("return 42");
    expect(transformAutoReturn("mysql.query('SELECT 1')")).toBe("return mysql.query('SELECT 1')");
  });

  it("should prepend return to the last statement in a multi-statement snippet", () => {
    expect(transformAutoReturn("const x = 1;\nx + 1")).toBe("const x = 1;\n\nreturn x + 1");
    expect(transformAutoReturn("const x = 1; x + 1")).toBe("const x = 1;\nreturn x + 1");
    expect(transformAutoReturn("const x = 1; x + 1;")).toBe("const x = 1; x + 1;");
  });

  it("should not prepend return if last statement is a declaration or control flow", () => {
    expect(transformAutoReturn("const x = 1;")).toBe("const x = 1;");
    expect(transformAutoReturn("let y = 2")).toBe("let y = 2");
    expect(transformAutoReturn("if (true) { }")).toBe("if (true) { }");
    expect(transformAutoReturn("for (let i = 0; i < 5; i++) {}")).toBe("for (let i = 0; i < 5; i++) {}");
  });

  it("should handle empty or whitespace-only code", () => {
    expect(transformAutoReturn("")).toBe("");
    expect(transformAutoReturn("   ")).toBe("   ");
  });

  it("should handle code that already returns", () => {
    expect(transformAutoReturn("return 42")).toBe("return 42");
    expect(transformAutoReturn("const x = 1;\nreturn x")).toBe("const x = 1;\nreturn x");
  });

  it("should correctly identify boundaries with braces", () => {
    expect(transformAutoReturn("function foo() { return 1; }; foo()")).toBe("function foo() { return 1; };\nreturn foo()");
  });

  it("should not split multiline continuation expressions across newlines", () => {
    const declChain = 'const r = await mysql.core.readQuery("SELECT 1")\n  .then(x => x.rows)';
    expect(transformAutoReturn(declChain)).toBe(declChain);

    const exprChain = 'await mysql.core.readQuery("SELECT 1")\n  .then(x => x.rows)';
    expect(transformAutoReturn(exprChain)).toBe(`return ${exprChain}`);

    const ternary = "const v = ok\n  ? 1\n  : 2";
    expect(transformAutoReturn(ternary)).toBe(ternary);
  });

  it("should handle regex literals containing semicolons and nested template literals", () => {
    expect(transformAutoReturn('const a = 1;\n/foo;bar/.test("foo;bar")')).toBe(
      'const a = 1;\n\nreturn /foo;bar/.test("foo;bar")',
    );
    expect(transformAutoReturn("const s = `a ${`b;c`} /* ; */ d`; s")).toBe(
      "const s = `a ${`b;c`} /* ; */ d`;\nreturn s",
    );
  });

  it("should handle regex after rparen, postfix division, unicode line breaks, and keyword-prefixed identifiers", () => {
    expect(transformAutoReturn('const a = 1; if (a) /foo;bar/.test("foo;bar")')).toBe(
      'const a = 1; if (a) /foo;bar/.test("foo;bar")',
    );
    expect(transformAutoReturn("let x = 10;\nx++ / 2")).toBe("let x = 10;\n\nreturn x++ / 2");
    expect(transformAutoReturn("const x = 1;\u2028x + 1")).toBe("const x = 1;\u2028\nreturn x + 1");
    expect(transformAutoReturn("/* lead */ constValue")).toBe("return /* lead */ constValue");
    expect(transformAutoReturn("returnValue")).toBe("return returnValue");
  });

  it("should keep newline call/index continuations intact and detect multiline block-comment ASI", () => {
    expect(transformAutoReturn("const arr = [10, 20]\narr\n[0]")).toBe(
      "const arr = [10, 20]\n\nreturn arr\n[0]",
    );
    expect(transformAutoReturn("const fn = (x) => x * 2\nfn\n(21)")).toBe(
      "const fn = (x) => x * 2\n\nreturn fn\n(21)",
    );
    expect(transformAutoReturn("const x = 1 /*\n*/ x + 1")).toBe(
      "const x = 1 /*\n*/\nreturn x + 1",
    );
  });

  it("should preserve binary +/- continuations, unbraced control bodies, and regex after statement blocks", () => {
    expect(transformAutoReturn("a\n  + b")).toBe("return a\n  + b");
    expect(transformAutoReturn("a\n  - b")).toBe("return a\n  - b");
    expect(transformAutoReturn("const a = 1;\n++x")).toBe("const a = 1;\n\nreturn ++x");
    expect(transformAutoReturn("for (const x of [1, 2])\n  await run(x)")).toBe(
      "for (const x of [1, 2])\n  await run(x)",
    );
    expect(transformAutoReturn("if (ok)\n  doA()\ndoB()")).toBe(
      "if (ok)\n  doA()\n\nreturn doB()",
    );
    expect(isRegexAtEnd("if (1) {}")).toBe(true);
    expect(isRegexAtEnd("const x = {}")).toBe(false);
    expect(
      stripJsCommentsPreserveStrings("if (1) {} /a[//]b/.test('x')"),
    ).toBe("if (1) {} /a[//]b/.test('x')");
    expect(
      stripJsCommentsPreserveStrings("const x = {} /* drop */ / 2"),
    ).toBe("const x = {}   / 2");
  });

  it("should handle do...while statements, unary +/- and regex after blocks, template objects, and switch blocks", () => {
    expect(transformAutoReturn("do { x++; } while (x < 3)\nfinalVal")).toBe(
      "do { x++; } while (x < 3)\n\nreturn finalVal",
    );
    expect(transformAutoReturn("if (ok) {}\n+1")).toBe("if (ok) {}\n\nreturn +1");
    expect(transformAutoReturn("if (ok) {}\n/abc/.test(s)")).toBe(
      "if (ok) {}\n\nreturn /abc/.test(s)",
    );
    expect(
      stripJsCommentsPreserveStrings("`${{ a: 1 } / 2}`"),
    ).toBe("`${{ a: 1 } / 2}`");
    expect(stripJsCommentsPreserveStrings("switch (x) {} /a/")).toBe(
      "switch (x) {} /a/",
    );
  });
});
