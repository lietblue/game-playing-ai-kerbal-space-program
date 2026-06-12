import { STATEMENT_STARTERS, type Token, tokenize } from "./lex.js";

export interface FormatOptions {
  /** Spaces per indent level. Defaults to 2 (matches the kOS docs examples). */
  indent_size?: number;
  /** Tab character to use for indent. Defaults to a space. */
  use_tabs?: boolean;
}

/**
 * Lightweight kerboscript prettifier. Goals:
 *
 *  1. Uppercase all reserved keywords (kOS is case-insensitive but the
 *     official examples use uppercase, and it makes diff'ing easier).
 *  2. Re-indent at 2 spaces per `{`.
 *  3. Glue `{` to the preceding expression with a single space.
 *  4. Put each `}` on its own line.
 *  5. Terminate every statement with `.` (we drop the optional `.` after
 *     `}` because that interacts badly with `} ELSE`; see flow.rst.txt).
 *  6. Preserve strings and comments byte-for-byte.
 *
 * Idempotence: applying `formatKerboscript` twice produces the same text as
 * applying it once. The formatter never reasons about meaning, only about
 * tokens; "garbage in" produces consistent garbage that still tokenizes to
 * the same shape.
 */
export function formatKerboscript(source: string, opts: FormatOptions = {}): string {
  const indentSize = Math.max(1, opts.indent_size ?? 2);
  const indentUnit = opts.use_tabs ? "\t" : " ".repeat(indentSize);
  const tokens = tokenize(source);

  const out: string[] = [];
  let indent = 0;
  let line = "";
  let lineHasContent = false;
  let prevTok: Token | null = null;
  let exprDepth = 0;

  const ensureIndent = (): void => {
    if (!lineHasContent) {
      line = indentUnit.repeat(Math.max(0, indent));
    }
  };

  const flush = (): void => {
    const trimmed = rtrim(line);
    if (trimmed.length > 0) {
      out.push(trimmed);
    }
    line = "";
    lineHasContent = false;
    prevTok = null;
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as Token;

    if (t.kind === "newline") {
      // We only honour newlines that delimit a stand-alone comment line.
      // Otherwise our `.` / `{` / `}` rules drive line breaks. This makes
      // the output stable regardless of how the input wrapped its lines.
      if (lineHasContent && line.trim().startsWith("//")) {
        flush();
      }
      continue;
    }

    if (t.kind === "comment") {
      if (!lineHasContent) {
        ensureIndent();
        line += t.text;
        lineHasContent = true;
      } else {
        if (!line.endsWith(" ")) line += " ";
        line += t.text;
      }
      prevTok = t;
      continue;
    }

    if (t.kind === "punct") {
      if (t.text === "{") {
        ensureIndent();
        if (lineHasContent) {
          if (!line.endsWith(" ")) line += " ";
          line += "{";
        } else {
          line += "{";
          lineHasContent = true;
        }
        flush();
        indent += 1;
        continue;
      }
      if (t.text === "}") {
        flush();
        indent = Math.max(0, indent - 1);
        line = indentUnit.repeat(indent) + "}";
        lineHasContent = true;
        // Drop a trailing optional `.` after `}` so we don't accidentally
        // terminate an enclosing IF body before its ELSE arrives. The kOS
        // spec marks the period as optional after braces, see flow.rst.txt.
        const next = peekSignificant(tokens, i);
        if (next && next.kind === "punct" && next.text === ".") {
          // skip it
          const skipIdx = tokens.indexOf(next);
          if (skipIdx > i) i = skipIdx;
        }
        flush();
        continue;
      }
      if (t.text === "." && exprDepth === 0) {
        ensureIndent();
        line += ".";
        lineHasContent = true;
        flush();
        prevTok = t;
        continue;
      }
      if (t.text === "(" || t.text === "[") exprDepth += 1;
      if (t.text === ")" || t.text === "]") exprDepth = Math.max(0, exprDepth - 1);
    }

    // Default: emit the token with computed spacing.
    ensureIndent();
    if (lineHasContent && spaceBefore(prevTok, t)) {
      if (!line.endsWith(" ")) line += " ";
    }
    line += renderToken(t);
    lineHasContent = true;
    prevTok = t;
  }

  flush();
  return out.join("\n") + (out.length > 0 ? "\n" : "");
}

function rtrim(s: string): string {
  return s.replace(/[ \t]+$/g, "");
}

function renderToken(t: Token): string {
  if (t.kind === "keyword") return t.text.toUpperCase();
  return t.text;
}

function peekSignificant(tokens: readonly Token[], from: number): Token | null {
  for (let j = from + 1; j < tokens.length; j++) {
    const u = tokens[j] as Token;
    if (u.kind === "comment" || u.kind === "newline") continue;
    return u;
  }
  return null;
}

function spaceBefore(prev: Token | null, curr: Token): boolean {
  if (!prev) return false;

  // Tokens that NEVER want a space before themselves.
  if (curr.kind === "punct") {
    if (curr.text === "." || curr.text === "," || curr.text === ":" || curr.text === ")" || curr.text === "]") {
      return false;
    }
  }
  // Tokens that NEVER want a space after themselves.
  if (prev.kind === "punct") {
    if (prev.text === "(" || prev.text === "[" || prev.text === ":") return false;
  }

  // Function-call: ident or builtin keyword followed by `(` gets glued.
  if (curr.kind === "punct" && curr.text === "(") {
    if (prev.kind === "ident") return false;
    if (prev.kind === "keyword" && !STATEMENT_STARTERS.has(prev.upper)) return false;
  }

  // Indexing: no space between ident/closer and `[`.
  if (curr.kind === "punct" && curr.text === "[") {
    if (prev.kind === "ident") return false;
    if (prev.kind === "punct" && (prev.text === ")" || prev.text === "]")) return false;
  }

  // Unary minus heuristic: when `-` follows `(`, `[`, `,`, `=`, `<`, `>`,
  // or another arithmetic operator, treat it as unary and glue to the
  // following operand. The surrounding rules already cover most of this,
  // but explicitly handle the common `(-1)` case.
  if (prev.kind === "punct" && (prev.text === "+" || prev.text === "-" || prev.text === "*" || prev.text === "/" || prev.text === "^" || prev.text === "=" || prev.text === "<" || prev.text === ">" || prev.text === "<>" || prev.text === "<=" || prev.text === ">=")) {
    // Operators are already followed by a space in the default path; keep
    // the space here to maintain "x = - y" style. Tweaking this further is
    // not worth the complexity for v0.
  }

  return true;
}
