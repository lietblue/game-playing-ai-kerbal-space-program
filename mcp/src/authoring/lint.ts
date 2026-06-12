import {
  BLOCK_KEYWORDS,
  COMMON_BUILTINS,
  COOKED_CONTROLS,
  KEYWORDS,
  STATEMENT_STARTERS,
  type Token,
  tokenize
} from "./lex.js";

export type Severity = "error" | "warning" | "info";

export interface Diagnostic {
  /** 1-based line number. */
  line: number;
  /** 1-based column number. */
  col: number;
  severity: Severity;
  /** Stable machine-readable code, e.g. `unbalanced_brace`. */
  code: string;
  message: string;
  /** Optional one-line hint for how to fix it. */
  hint?: string;
}

export interface LintOptions {
  /**
   * Cap on the number of diagnostics returned. Defaults to 200; long files
   * with many lazy-global writes can otherwise produce hundreds of warnings.
   */
  max_diagnostics?: number;
}

/**
 * Static lint pass. Designed for the agent's iterative loop: detect the most
 * common 90% of mistakes BEFORE shipping a script over telnet, where the kOS
 * compiler's error messages tend to point at column-0 of the wrong line.
 *
 * The implementation is deliberately heuristic - we tokenize, run several
 * orthogonal scanners, and merge results. False positives are kept low by
 * defaulting any uncertain check (e.g. "did this expression have a period?")
 * to NOT fire.
 */
export function lintKerboscript(source: string, opts: LintOptions = {}): Diagnostic[] {
  const max = opts.max_diagnostics ?? 200;
  const tokens = tokenize(source);
  const diags: Diagnostic[] = [];

  checkUnterminatedStrings(tokens, diags);
  checkBracketBalance(tokens, diags);
  checkBlockKeywords(tokens, diags);
  checkLazyGlobalPlacement(tokens, diags);
  checkCookedSteering(tokens, diags);
  checkUndeclaredVariables(tokens, diags);
  checkMissingPeriods(source, tokens, diags);

  diags.sort((a, b) => (a.line - b.line) || (a.col - b.col));
  return diags.slice(0, max);
}

/* -------------------------------------------------------------------------- */
/* Individual checks                                                          */
/* -------------------------------------------------------------------------- */

function checkUnterminatedStrings(tokens: readonly Token[], diags: Diagnostic[]): void {
  for (const t of tokens) {
    if (t.kind === "string" && t.unterminated) {
      diags.push({
        line: t.line,
        col: t.col,
        severity: "error",
        code: "unterminated_string",
        message: "string literal is missing its closing double-quote before end of line",
        hint: 'kOS strings cannot span multiple lines; close with `"` on the same line'
      });
    }
  }
}

type OpenBracket = "(" | "[" | "{";

function checkBracketBalance(tokens: readonly Token[], diags: Diagnostic[]): void {
  const stack: { kind: OpenBracket; line: number; col: number }[] = [];
  const closesFor: Record<string, OpenBracket> = { ")": "(", "]": "[", "}": "{" };
  const codeFor: Record<OpenBracket, string> = {
    "(": "unbalanced_paren",
    "[": "unbalanced_bracket",
    "{": "unbalanced_brace"
  };

  for (const t of tokens) {
    if (t.kind !== "punct") continue;
    if (t.text === "(" || t.text === "[" || t.text === "{") {
      stack.push({ kind: t.text, line: t.line, col: t.col });
      continue;
    }
    if (t.text === ")" || t.text === "]" || t.text === "}") {
      const expected = closesFor[t.text];
      const top = stack[stack.length - 1];
      if (!top || expected === undefined) {
        diags.push({
          line: t.line,
          col: t.col,
          severity: "error",
          code: expected ? codeFor[expected] : "unbalanced_brace",
          message: `extra closing '${t.text}' with no matching opener`
        });
        continue;
      }
      if (top.kind !== expected) {
        diags.push({
          line: t.line,
          col: t.col,
          severity: "error",
          code: codeFor[expected],
          message: `mismatched bracket: expected '${closeFor(top.kind)}' but found '${t.text}' (opener at line ${top.line})`,
          hint: "check that every opening bracket is matched with the same kind of closer"
        });
        stack.pop();
        continue;
      }
      stack.pop();
    }
  }

  for (const frame of stack) {
    diags.push({
      line: frame.line,
      col: frame.col,
      severity: "error",
      code: codeFor[frame.kind],
      message: `'${frame.kind}' was never closed`,
      hint: `add a matching '${closeFor(frame.kind)}' before end of file`
    });
  }
}

function closeFor(open: OpenBracket): string {
  return open === "(" ? ")" : open === "[" ? "]" : "}";
}

function checkBlockKeywords(tokens: readonly Token[], diags: Diagnostic[]): void {
  // Block keywords (IF, UNTIL, FROM, WHEN, ON, FOR, FUNCTION) MUST be
  // followed by a `{ ... }` block (or `THEN`/`DO` as a clause separator,
  // for WHEN/FROM). Detection rule: scan forward inside the same logical
  // statement; if we hit a top-level `.`, `}` or another statement starter
  // BEFORE seeing `{`/`THEN`/`DO`, we flag the block keyword as bodyless.
  // ELSE is handled implicitly by brace-balance + missing-period checks.
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as Token;
    if (t.kind !== "keyword") continue;
    if (!BLOCK_KEYWORDS.has(t.upper)) continue;
    if (t.upper === "ELSE") continue;
    let foundBody = false;
    let j = i + 1;
    let scanDepth = 0;
    while (j < tokens.length) {
      const u = tokens[j] as Token;
      if (u.kind === "comment" || u.kind === "newline") { j += 1; continue; }
      if (u.kind === "punct") {
        if (u.text === "(" || u.text === "[") { scanDepth += 1; j += 1; continue; }
        if (u.text === ")" || u.text === "]") { scanDepth = Math.max(0, scanDepth - 1); j += 1; continue; }
        if (u.text === "{" && scanDepth === 0) { foundBody = true; break; }
        // `}` or `.` at the same depth means the IF / UNTIL / ... never got a body.
        if ((u.text === "}" || u.text === ".") && scanDepth === 0) break;
      }
      if (u.kind === "keyword" && scanDepth === 0 && (u.upper === "THEN" || u.upper === "DO")) {
        foundBody = true; break;
      }
      j += 1;
    }
    if (!foundBody) {
      diags.push({
        line: t.line,
        col: t.col,
        severity: "error",
        code: "unbalanced_block_keyword",
        message: `'${t.upper}' has no body after it`,
        hint: `add a body in '{ ... }' (or 'THEN ...' for WHEN)`
      });
    }
  }
}

function checkLazyGlobalPlacement(tokens: readonly Token[], diags: Diagnostic[]): void {
  // `@LAZYGLOBAL` (and other `@`-directives) must appear at the very top of
  // the file, before any non-comment statements.
  let sawCode = false;
  for (const t of tokens) {
    if (t.kind === "comment" || t.kind === "newline") continue;
    if (t.kind === "ident" && /^@[A-Z][A-Z0-9_]*$/i.test(t.text)) {
      if (sawCode) {
        diags.push({
          line: t.line,
          col: t.col,
          severity: "error",
          code: "directive_after_code",
          message: `compiler directive '${t.text.toUpperCase()}' must appear before any executable statement`,
          hint: "move it to the top of the file (only comments and other directives may precede it)"
        });
      }
      continue;
    }
    sawCode = true;
  }
}

function checkCookedSteering(tokens: readonly Token[], diags: Diagnostic[]): void {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as Token;
    if (t.kind !== "keyword" || t.upper !== "LOCK") continue;
    const next = nextSignificant(tokens, i);
    if (!next) continue;
    if (next.kind !== "ident" && next.kind !== "keyword") continue;
    if (!COOKED_CONTROLS.has(next.upper)) continue;
    diags.push({
      line: next.line,
      col: next.col,
      severity: "info",
      code: "cooked_steering_trigger",
      message: `LOCK ${next.upper} installs a flight-control trigger that runs every physics tick`,
      hint: `remember to UNLOCK ${next.upper} when shutting down to release the control`
    });
  }
}

function checkUndeclaredVariables(tokens: readonly Token[], diags: Diagnostic[]): void {
  // Heuristic: track every identifier that appears on the left of SET / LOCK
  // / DECLARE / LOCAL / GLOBAL / PARAMETER / FUNCTION / FOR. Then for each
  // SET <ident> TO ..., warn if <ident> wasn't seen yet AND isn't a built-in.
  const declared = new Set<string>();
  // A first pre-pass collects every name introduced anywhere in the file -
  // kOS hoists FUNCTION declarations to the file scope, and most agents
  // declare variables top-down, so a single ordered walk would produce too
  // many false positives.
  const allIntroduced = collectIntroducedNames(tokens);
  const seen = new Set<string>();

  let prevLockName: string | null = null;
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i] as Token;
    if (t.kind !== "keyword") { i += 1; continue; }
    if (t.upper === "SET") {
      const name = nextSignificant(tokens, i);
      if (name && (name.kind === "ident" || name.kind === "keyword")) {
        const n = name.upper;
        const isMember = peekAfter(tokens, i + 1, name)?.text === ":" || peekAfter(tokens, i + 1, name)?.text === "[";
        if (!isMember && !declared.has(n) && !seen.has(n) && !COMMON_BUILTINS.has(n) && !KEYWORDS.has(n) && !allIntroduced.has(n)) {
          diags.push({
            line: name.line,
            col: name.col,
            severity: "warning",
            code: "undeclared_variable",
            message: `variable '${name.text}' is set without a prior DECLARE/LOCAL/GLOBAL`,
            hint: "add 'LOCAL " + name.text + " IS ...' (or use SET only after declaration) to avoid implicit lazy-global"
          });
        }
        seen.add(n);
      }
    }
    if (t.upper === "DECLARE" || t.upper === "LOCAL" || t.upper === "GLOBAL" || t.upper === "PARAMETER") {
      const ids = collectIdsUntilTerminator(tokens, i);
      for (const id of ids) declared.add(id);
    }
    if (t.upper === "FUNCTION") {
      const name = nextSignificant(tokens, i);
      if (name && (name.kind === "ident" || name.kind === "keyword")) declared.add(name.upper);
    }
    if (t.upper === "FOR") {
      const name = nextSignificant(tokens, i);
      if (name && (name.kind === "ident" || name.kind === "keyword")) declared.add(name.upper);
    }
    if (t.upper === "LOCK") {
      const name = nextSignificant(tokens, i);
      if (name && (name.kind === "ident" || name.kind === "keyword")) {
        prevLockName = name.upper;
        declared.add(name.upper);
      }
    }
    if (t.upper === "UNLOCK" && prevLockName !== null) {
      // no-op; tracking only
    }
    i += 1;
  }
}

function collectIntroducedNames(tokens: readonly Token[]): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as Token;
    if (t.kind !== "keyword") continue;
    if (t.upper === "DECLARE" || t.upper === "LOCAL" || t.upper === "GLOBAL" || t.upper === "PARAMETER") {
      for (const id of collectIdsUntilTerminator(tokens, i)) out.add(id);
    }
    if (t.upper === "FUNCTION" || t.upper === "FOR" || t.upper === "LOCK") {
      const name = nextSignificant(tokens, i);
      if (name && (name.kind === "ident" || name.kind === "keyword")) out.add(name.upper);
    }
  }
  return out;
}

function collectIdsUntilTerminator(tokens: readonly Token[], from: number): string[] {
  const out: string[] = [];
  let depth = 0;
  let expectIdent = true;
  for (let j = from + 1; j < tokens.length; j++) {
    const u = tokens[j] as Token;
    if (u.kind === "comment" || u.kind === "newline") continue;
    if (u.kind === "punct") {
      if (u.text === "(" || u.text === "[") { depth += 1; continue; }
      if (u.text === ")" || u.text === "]") { depth = Math.max(0, depth - 1); continue; }
      if (depth === 0 && u.text === ".") break;
      if (depth === 0 && u.text === "{") break;
      if (depth === 0 && u.text === ",") { expectIdent = true; continue; }
      continue;
    }
    if (u.kind === "keyword") {
      if (u.upper === "LOCAL" || u.upper === "GLOBAL") continue;
      if (u.upper === "TO" || u.upper === "IS") {
        // Once we see TO/IS we're past the identifier part; skip to next sep.
        expectIdent = false;
        continue;
      }
      // Other keywords end the declaration list.
      break;
    }
    if (u.kind === "ident" && expectIdent) {
      out.push(u.upper);
      expectIdent = false;
    }
  }
  return out;
}

function nextSignificant(tokens: readonly Token[], from: number): Token | null {
  for (let j = from + 1; j < tokens.length; j++) {
    const u = tokens[j] as Token;
    if (u.kind === "comment" || u.kind === "newline") continue;
    return u;
  }
  return null;
}

function peekAfter(tokens: readonly Token[], from: number, anchor: Token): Token | null {
  for (let j = from; j < tokens.length; j++) {
    const u = tokens[j] as Token;
    if (u === anchor) {
      // continue scanning AFTER anchor for next significant
      for (let k = j + 1; k < tokens.length; k++) {
        const v = tokens[k] as Token;
        if (v.kind === "comment" || v.kind === "newline") continue;
        return v;
      }
      return null;
    }
  }
  return null;
}

function checkMissingPeriods(_source: string, tokens: readonly Token[], diags: Diagnostic[]): void {
  // Heuristic: at depth 0, when we see a STATEMENT_STARTER keyword, the
  // previous significant token must be one of: {., {, }, beginning, THEN,
  // DO, ELSE, : (suffix chain spillover is unlikely)}. Otherwise the previous
  // statement is missing a period.
  let depth = 0;
  let lastSig: Token | null = null;
  const allowedPrev = new Set<string>([".", "{", "}"]);
  const allowedKwPrev = new Set<string>(["THEN", "DO", "ELSE"]);

  for (const t of tokens) {
    if (t.kind === "comment" || t.kind === "newline") continue;
    if (t.kind === "punct") {
      if (t.text === "(" || t.text === "[" || t.text === "{") {
        depth += 1;
        lastSig = t;
        continue;
      }
      if (t.text === ")" || t.text === "]" || t.text === "}") {
        depth = Math.max(0, depth - 1);
        lastSig = t;
        continue;
      }
    }
    if (depth === 0 && t.kind === "keyword" && STATEMENT_STARTERS.has(t.upper)) {
      if (lastSig === null) {
        // beginning of file - fine
      } else if (lastSig.kind === "punct" && allowedPrev.has(lastSig.text)) {
        // fine
      } else if (lastSig.kind === "keyword" && allowedKwPrev.has(lastSig.upper)) {
        // fine
      } else if (lastSig.line !== t.line) {
        // Different line, likely missing period at end of previous statement.
        diags.push({
          line: lastSig.line,
          col: lastSig.col + lastSig.text.length,
          severity: "error",
          code: "missing_period",
          message: `expected '.' before '${t.text.toUpperCase()}' on line ${t.line}`,
          hint: "every kerboscript statement must end with a '.' (period)"
        });
      } else {
        // Same line: maybe `... ELSE SET ...` (rare). Don't flag to keep
        // false positive rate low.
      }
    }
    lastSig = t;
  }
}

