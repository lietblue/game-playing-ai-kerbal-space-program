/**
 * Tiny tolerant tokenizer for kerboscript. We do NOT try to fully model the
 * grammar - both the linter and the formatter only need to know:
 *
 *   - Where the strings and comments live (so we can skip them).
 *   - Where keywords / identifiers / numbers / operators / brackets live.
 *   - The 1-based line and column of every token.
 *
 * A token's `kind` is intentionally coarse; downstream modules can refine.
 */

export type TokenKind =
  | "keyword"
  | "ident"
  | "number"
  | "string"
  | "comment"
  | "punct"
  | "newline";

export interface Token {
  kind: TokenKind;
  /** Original source text for the token (case preserved). */
  text: string;
  /** Uppercased text for keyword comparison; identical to `text` for non-keyword/ident tokens. */
  upper: string;
  /** 1-based line number. */
  line: number;
  /** 1-based column number. */
  col: number;
  /** Offset into the original source (0-based, character-wise). */
  offset: number;
  /** True for strings that were never terminated before EOL/EOF. */
  unterminated?: boolean;
}

/**
 * Reserved kerboscript keywords. Pulled from
 * `KOS_DOC/_sources/language/syntax.rst.txt` ("Instructions and Keywords")
 * plus the boolean / loop / control words documented across `flow.rst.txt`
 * and `variables.rst.txt`.
 */
export const KEYWORDS: ReadonlySet<string> = new Set([
  "ADD", "ALL", "AT", "BREAK", "CHOOSE", "CLEARSCREEN", "COMPILE", "COPY",
  "DECLARE", "DEFINED", "DELETE", "DO", "EDIT", "ELSE", "FILE", "FOR",
  "FROM", "FUNCTION", "GLOBAL", "IF", "IN", "IS", "LIST", "LOCAL", "LOCK",
  "LOG", "OFF", "ON", "ONCE", "PARAMETER", "PRESERVE", "PRINT", "REBOOT",
  "REMOVE", "RENAME", "RETURN", "RUN", "RUNONCEPATH", "RUNPATH", "SET",
  "SHUTDOWN", "STAGE", "STEP", "SWITCH", "THEN", "TO", "TOGGLE", "UNLOCK",
  "UNSET", "UNTIL", "VOLUME", "WAIT", "WHEN",
  "AND", "OR", "NOT", "TRUE", "FALSE", "BY"
]);

/**
 * Block-introducing keywords. Each one expects either a header expression
 * followed by a `{ ... }` block, or in the case of `FROM`, a multi-clause
 * header. The linter uses this list to detect dangling block headers.
 */
export const BLOCK_KEYWORDS: ReadonlySet<string> = new Set([
  "IF", "ELSE", "UNTIL", "FROM", "WHEN", "ON", "FUNCTION", "FOR"
]);

/** Subset of keywords that begin a top-level statement at depth 0. */
export const STATEMENT_STARTERS: ReadonlySet<string> = new Set([
  "SET", "DECLARE", "LOCAL", "GLOBAL", "IF", "ELSE", "UNTIL", "FROM", "WHEN",
  "ON", "FOR", "FUNCTION", "LOCK", "UNLOCK", "PRINT", "WAIT", "STAGE", "RUN",
  "RUNPATH", "RUNONCEPATH", "COMPILE", "LOG", "EDIT", "COPYPATH", "COPY",
  "MOVEPATH", "RENAME", "DELETE", "DELETEPATH", "RETURN", "BREAK", "PRESERVE",
  "PARAMETER", "TOGGLE", "UNSET", "CLEARSCREEN", "REBOOT", "SHUTDOWN",
  "SWITCH", "ADD", "REMOVE"
]);

/**
 * Cooked-control identifiers. When LOCKed, kOS treats these as triggers
 * that fire each physics tick - the linter emits an info note so agents
 * know to UNLOCK them on shutdown.
 */
export const COOKED_CONTROLS: ReadonlySet<string> = new Set([
  "STEERING", "THROTTLE", "WHEELSTEERING", "WHEELTHROTTLE"
]);

/**
 * A small, very common subset of built-in identifiers. We use it to suppress
 * "undeclared variable" warnings on names like `SHIP`, `THROTTLE`, etc.
 * The full bindings list is in `KOS_DOC/_sources/structures/`; we keep this
 * minimal because false positives are worse than false negatives for a
 * heuristic linter.
 */
export const COMMON_BUILTINS: ReadonlySet<string> = new Set([
  // ship/world
  "SHIP", "BODY", "TARGET", "KUNIVERSE", "KERBIN", "MUN", "MINMUS", "EVE",
  "DUNA", "DRES", "JOOL", "EELOO", "MOHO", "TYLO", "LAYTHE", "BOP", "POL",
  "VALL", "GILLY", "IKE", "SUN", "TIME", "MISSIONTIME",
  // controls
  "THROTTLE", "STEERING", "WHEELTHROTTLE", "WHEELSTEERING", "BRAKES",
  "GEAR", "RCS", "SAS", "LIGHTS", "SASMODE", "STAGE", "MAINTHROTTLE",
  "STATUS", "WARP", "WARPMODE",
  // shortcuts
  "ALTITUDE", "APOAPSIS", "PERIAPSIS", "LATITUDE", "LONGITUDE", "VELOCITY",
  "VERTICALSPEED", "GROUNDSPEED", "AIRSPEED", "MASS", "MAXTHRUST",
  "AVAILABLETHRUST", "FACING", "PROGRADE", "RETROGRADE", "NORMAL", "ANTINORMAL",
  "RADIALOUT", "RADIALIN", "UP", "NORTH", "SOUTH", "EAST", "WEST",
  // math
  "SIN", "COS", "TAN", "ARCSIN", "ARCCOS", "ARCTAN", "ARCTAN2", "SQRT",
  "ABS", "ROUND", "FLOOR", "CEILING", "MIN", "MAX", "RANDOM", "LN",
  "LOG10", "MOD", "CONSTANT", "CHAR", "UNCHAR",
  // structures
  "V", "R", "Q", "VECDRAW", "LEXICON", "LIST", "QUEUE", "STACK", "RANGE",
  "HEADING", "NODE", "WAYPOINT", "BUILDLIST", "PROCESSOR", "PIDLOOP",
  "TIMESPAN", "VESSEL", "BODY",
  // file ops (when used as expressions)
  "OPEN", "CREATE", "EXISTS", "PATH", "VOLUME",
  // action groups
  "AG1", "AG2", "AG3", "AG4", "AG5", "AG6", "AG7", "AG8", "AG9", "AG10", "ABORT",
  // misc
  "TRUE", "FALSE", "EMPTY", "DONOTHING"
]);

/** Tokens whose presence at end-of-line means the next line continues an expression. */
export const CONTINUATION_TOKENS: ReadonlySet<string> = new Set([
  "AND", "OR", "NOT", "TO", "IS", "IN", "BY", "STEP", "FROM", "DO", "ELSE",
  "THEN"
]);

/** Punctuation strings that, at end of line, mean an expression continues. */
export const CONTINUATION_PUNCT: ReadonlySet<string> = new Set([
  "+", "-", "*", "/", "^", "=", "<", ">", "(", "[", ",", ":"
]);

/**
 * Tokenize source code. Strings are emitted as a single token (with
 * `unterminated:true` if no closing quote was found before EOL/EOF). Comments
 * are emitted as a single token spanning to end of line.
 *
 * The lexer is intentionally permissive: any character it does not recognize
 * becomes a single-character `punct` token, so downstream consumers can still
 * walk past garbage without throwing.
 */
export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  let col = 1;

  function pushSimple(kind: TokenKind, text: string, startLine: number, startCol: number, startOffset: number, opts: { unterminated?: boolean } = {}): void {
    const tok: Token = {
      kind,
      text,
      upper: kind === "ident" || kind === "keyword" ? text.toUpperCase() : text,
      line: startLine,
      col: startCol,
      offset: startOffset
    };
    if (opts.unterminated) tok.unterminated = true;
    tokens.push(tok);
  }

  while (i < source.length) {
    const ch = source[i] as string;

    // Whitespace (not newline)
    if (ch === " " || ch === "\t" || ch === "\r") {
      i += 1;
      col += 1;
      continue;
    }

    if (ch === "\n") {
      pushSimple("newline", "\n", line, col, i);
      i += 1;
      line += 1;
      col = 1;
      continue;
    }

    // Line comment
    if (ch === "/" && source[i + 1] === "/") {
      const startCol = col;
      const startLine = line;
      const startOffset = i;
      let end = i;
      while (end < source.length && source[end] !== "\n") end += 1;
      pushSimple("comment", source.slice(i, end), startLine, startCol, startOffset);
      col += end - i;
      i = end;
      continue;
    }

    // String literal. kOS strings are double-quoted. There are no escape
    // sequences, but a `""` inside a string is a literal quote (per kOS doc
    // for File:Write/Print etc).
    if (ch === '"') {
      const startCol = col;
      const startLine = line;
      const startOffset = i;
      let end = i + 1;
      let unterminated = true;
      while (end < source.length) {
        const c = source[end];
        if (c === "\n") break; // multiline strings are not supported by kOS
        if (c === '"') {
          if (source[end + 1] === '"') {
            end += 2;
            continue;
          }
          end += 1;
          unterminated = false;
          break;
        }
        end += 1;
      }
      pushSimple("string", source.slice(i, end), startLine, startCol, startOffset, { unterminated });
      col += end - i;
      i = end;
      continue;
    }

    // Number
    if (isDigit(ch) || (ch === "." && i + 1 < source.length && isDigit(source[i + 1] as string))) {
      const startCol = col;
      const startLine = line;
      const startOffset = i;
      let end = i;
      while (end < source.length) {
        const c = source[end] as string;
        if (isDigit(c) || c === "." || c === "_") {
          end += 1;
          continue;
        }
        if ((c === "e" || c === "E") && (source[end + 1] === "-" || source[end + 1] === "+" || isDigit((source[end + 1] ?? "") as string))) {
          end += 2;
          continue;
        }
        break;
      }
      // A trailing `.` could be a statement terminator if the chars before it
      // were a digit and it's followed by non-digit. Walk back if we accidentally
      // grabbed a terminator.
      const slice = source.slice(i, end);
      if (slice.endsWith(".") && !isDigit(source[end] as string ?? "")) {
        // If the slice was just digits + dot (e.g. "5."), we should give the
        // dot back as a punct because it acts as a statement end here.
        const inner = slice.slice(0, -1);
        if (/^\d+(?:\.\d+)?(?:[eE][+\-]?\d+)?$/.test(inner)) {
          pushSimple("number", inner, startLine, startCol, startOffset);
          col += inner.length;
          i += inner.length;
          continue;
        }
      }
      pushSimple("number", slice, startLine, startCol, startOffset);
      col += slice.length;
      i = end;
      continue;
    }

    // Identifier / keyword
    if (isIdentStart(ch)) {
      const startCol = col;
      const startLine = line;
      const startOffset = i;
      let end = i + 1;
      while (end < source.length && isIdentCont(source[end] as string)) end += 1;
      const text = source.slice(i, end);
      const kind: TokenKind = KEYWORDS.has(text.toUpperCase()) ? "keyword" : "ident";
      pushSimple(kind, text, startLine, startCol, startOffset);
      col += text.length;
      i = end;
      continue;
    }

    // Compiler directive (e.g. @LAZYGLOBAL). Treat as identifier-like so the
    // formatter / linter can detect it.
    if (ch === "@" && i + 1 < source.length && isIdentStart(source[i + 1] as string)) {
      const startCol = col;
      const startLine = line;
      const startOffset = i;
      let end = i + 1;
      while (end < source.length && isIdentCont(source[end] as string)) end += 1;
      const text = source.slice(i, end);
      pushSimple("ident", text, startLine, startCol, startOffset);
      col += text.length;
      i = end;
      continue;
    }

    // 2-char punctuation
    const two = source.slice(i, i + 2);
    if (two === "<>" || two === ">=" || two === "<=") {
      pushSimple("punct", two, line, col, i);
      col += 2;
      i += 2;
      continue;
    }

    // Single-char punctuation (fallthrough also handles `?`, `!`, etc).
    pushSimple("punct", ch, line, col, i);
    col += 1;
    i += 1;
  }

  return tokens;
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isIdentStart(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_";
}

function isIdentCont(ch: string): boolean {
  return isIdentStart(ch) || isDigit(ch);
}

/** Helper: filter out comments + newlines, keeping only "significant" tokens. */
export function significantOnly(tokens: readonly Token[]): Token[] {
  return tokens.filter((t) => t.kind !== "comment" && t.kind !== "newline");
}
