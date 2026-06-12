import { describe, expect, it } from "vitest";

import { formatKerboscript } from "../src/authoring/format.js";
import { lintKerboscript, type Diagnostic } from "../src/authoring/lint.js";
import { tokenize } from "../src/authoring/lex.js";

function codes(diags: Diagnostic[]): string[] {
  return diags.map((d) => d.code);
}

describe("kerboscript lexer", () => {
  it("classifies identifiers, keywords, strings, comments, numbers", () => {
    const t = tokenize('SET x TO 42. // hello\nPRINT "hi".');
    const kinds = t.map((x) => x.kind);
    expect(kinds).toContain("keyword");
    expect(kinds).toContain("ident");
    expect(kinds).toContain("number");
    expect(kinds).toContain("comment");
    expect(kinds).toContain("string");
  });

  it("flags unterminated strings", () => {
    const t = tokenize('PRINT "hi.\nLINE2');
    const s = t.find((x) => x.kind === "string");
    expect(s?.unterminated).toBe(true);
  });

  it("treats `5.` as number then statement-terminator dot", () => {
    const t = tokenize("SET x TO 5.");
    const num = t.find((x) => x.kind === "number");
    expect(num?.text).toBe("5");
    const dot = t.find((x) => x.kind === "punct" && x.text === ".");
    expect(dot).toBeDefined();
  });
});

describe("kerboscript linter", () => {
  it("detects unterminated strings", () => {
    const diags = lintKerboscript('PRINT "oops\nSET x TO 1.');
    expect(codes(diags)).toContain("unterminated_string");
  });

  it("detects unbalanced braces", () => {
    const diags = lintKerboscript("IF TRUE { PRINT 1.");
    expect(codes(diags)).toContain("unbalanced_brace");
  });

  it("detects unbalanced parens", () => {
    const diags = lintKerboscript("SET x TO (1 + 2.");
    expect(codes(diags)).toContain("unbalanced_paren");
  });

  it("detects missing period before next statement", () => {
    const diags = lintKerboscript("SET x TO 1\nSET y TO 2.");
    expect(codes(diags)).toContain("missing_period");
  });

  it("detects undeclared variables on SET", () => {
    const diags = lintKerboscript("SET someNewVar TO 42.");
    const codesList = codes(diags);
    expect(codesList).toContain("undeclared_variable");
  });

  it("does NOT flag undeclared variable when declared via DECLARE/LOCAL", () => {
    const diags = lintKerboscript("LOCAL myCounter IS 0.\nSET myCounter TO 5.");
    expect(codes(diags)).not.toContain("undeclared_variable");
  });

  it("does NOT flag built-ins like SHIP", () => {
    const diags = lintKerboscript("SET SHIP:CONTROL:PILOTMAINTHROTTLE TO 0.");
    expect(codes(diags)).not.toContain("undeclared_variable");
  });

  it("emits info note for cooked steering trigger", () => {
    const diags = lintKerboscript("LOCK STEERING TO PROGRADE.");
    expect(codes(diags)).toContain("cooked_steering_trigger");
  });

  it("flags compiler directive after code", () => {
    const diags = lintKerboscript("SET x TO 1.\n@LAZYGLOBAL OFF.");
    expect(codes(diags)).toContain("directive_after_code");
  });

  it("flags dangling block keyword (IF without body)", () => {
    const diags = lintKerboscript("IF TRUE\nPRINT 1.");
    expect(codes(diags)).toContain("unbalanced_block_keyword");
  });

  it("respects max_diagnostics cap", () => {
    const src = Array.from({ length: 30 }, () => "SET totallyNew TO 1").join("\n") + ".";
    const diags = lintKerboscript(src, { max_diagnostics: 5 });
    expect(diags.length).toBeLessThanOrEqual(5);
  });
});

describe("kerboscript formatter", () => {
  it("uppercases keywords and indents at 2 spaces", () => {
    const src = "if true { print 1. print 2. }";
    const out = formatKerboscript(src);
    expect(out).toContain("IF TRUE {");
    expect(out).toContain("  PRINT 1.");
    expect(out).toMatch(/^}\s*$/m);
  });

  it("preserves comments verbatim", () => {
    const src = "// keep me\nset x to 1.";
    const out = formatKerboscript(src);
    expect(out).toContain("// keep me");
  });

  it("preserves strings verbatim, including spaces", () => {
    const src = 'print "hello   world".';
    const out = formatKerboscript(src);
    expect(out).toContain('"hello   world"');
  });

  it("is idempotent", () => {
    const src = `
      function go {
        local i is 0.
        until i = 10 {
          print "tick".
          set i to i + 1.
        }
      }
      go().
    `;
    const a = formatKerboscript(src);
    const b = formatKerboscript(a);
    expect(b).toBe(a);
  });

  it("keeps `}` on its own line", () => {
    const src = "if true { print 1. }";
    const out = formatKerboscript(src);
    const lines = out.split("\n").filter((l) => l.trim().length > 0);
    const closeLine = lines.find((l) => l.trim() === "}");
    expect(closeLine).toBeDefined();
  });
});
