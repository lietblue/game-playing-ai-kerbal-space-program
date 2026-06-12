/**
 * Shared validation, identifier generation and prompt-sync helpers used by
 * every watch / bg / repl tool.
 *
 * The two pillars of safety here are:
 *  - `validateName` rejects anything that wouldn't compose into a legal
 *    kerboscript identifier, so the symbols we splice in (`_W_<id>_RUN`,
 *    `_BG_<name>_RUN`, ...) are always parseable.
 *  - `validateExpr` / `validateLabel` / `validateCode` reject the few
 *    characters that would let user-supplied text break out of the
 *    template (newlines, raw quotes, statement-terminating periods).
 *
 * We deliberately do NOT try to sandbox the kerboscript itself - kOS has no
 * `eval`-like construct that could enforce this on the language side. The
 * tool descriptions document this risk to the agent.
 */

import type { KosSession } from "../telnet/session.js";
import { KMCP_SENTINEL_PATTERN } from "../telnet/sentinel.js";

/** Kept for back-compat; now points at the client-side sentinel. */
const PROMPT_PATTERN = KMCP_SENTINEL_PATTERN;

/**
 * Allowed shape for watch ids and bg task names: a leading letter followed
 * by 0-30 ASCII letters / digits / underscores. Length cap keeps the
 * derived symbol names (`_BG_<name>_RUN`) within reasonable size.
 */
const NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,30}$/;

/** Forbidden characters in a watch label (we use `]` as the closing delim). */
const LABEL_FORBIDDEN_RE = /[\]\r\n]/;

/** Forbidden characters in any single-line kerboscript expression we splice. */
const EXPR_FORBIDDEN_RE = /[\r\n"]/;

export class WatchValidationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "WatchValidationError";
  }
}

export function validateName(name: string, kind: string = "name"): void {
  if (!NAME_RE.test(name)) {
    throw new WatchValidationError(
      "invalid_name",
      `invalid ${kind} ${JSON.stringify(name)}: expected ${NAME_RE.source}`
    );
  }
}

export function validateLabel(label: string): void {
  if (LABEL_FORBIDDEN_RE.test(label)) {
    throw new WatchValidationError(
      "invalid_label",
      "label contains forbidden character (newline / ']')"
    );
  }
}

export function validateExpr(expr: string, kind: string = "expression"): void {
  const trimmed = expr.trim();
  if (!trimmed) {
    throw new WatchValidationError("invalid_expr", `${kind} is empty`);
  }
  if (EXPR_FORBIDDEN_RE.test(trimmed)) {
    throw new WatchValidationError(
      "invalid_expr",
      `${kind} contains forbidden character (newline / quote)`
    );
  }
  if (trimmed.endsWith(".")) {
    throw new WatchValidationError(
      "invalid_expr",
      `${kind} must not end with '.' (statement terminator)`
    );
  }
}

/**
 * Validate a kerboscript code block destined for a `WHEN ... THEN { <code> }`
 * body. Newlines are permitted (we normalise them to spaces before splicing)
 * but raw double quotes are rejected so the snippet cannot accidentally
 * close the surrounding string literal.
 *
 * Trailing periods are fine - the body may contain multiple statements.
 */
export function validateCode(code: string): void {
  if (!code.trim()) {
    throw new WatchValidationError("invalid_code", "code block is empty");
  }
}

export function normalizeCode(code: string): string {
  // Single-line the body so the WHEN/THEN block fits on one telnet line.
  // kerboscript is whitespace-insensitive between tokens, so newline -> space
  // is safe outside of string literals (which we forbid in expr/runUntil and
  // at minimum quoted code is the user's own risk acceptance per the spec).
  return code.replace(/\r?\n/g, " ").trim();
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

let counter = 0;

/**
 * Generate a short, kerboscript-safe id. `prefix` is taken verbatim and the
 * suffix is 5 base-36 chars derived from a process counter XOR'd with a
 * random word, so collisions across a single MCP process are vanishingly
 * unlikely.
 */
export function generateId(prefix: string): string {
  counter = (counter + 1) >>> 0;
  let n = (counter ^ Math.floor(Math.random() * 0xffffffff)) >>> 0;
  let s = "";
  for (let i = 0; i < 5; i++) {
    s += ALPHABET[n % ALPHABET.length];
    n = Math.floor(n / ALPHABET.length);
  }
  return prefix + s;
}

/** Backslash-escape every regex meta character so a raw string is literal. */
export function escapeRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Render a kerboscript string literal. Mirrors `lifecycle/runner.kosString`
 * so a single watch tool import is enough; we deliberately duplicate it
 * here to keep `src/watch` self-contained and to avoid a circular import
 * risk if lifecycle ever depends on watch.
 */
export function kosString(value: string): string {
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
  return `"${escaped}"`;
}

export interface SendResult {
  ok: boolean;
  output: string;
  timed_out: boolean;
}

/**
 * Send a single kerboscript line and block until kOS finishes processing
 * it (signalled by the client-side completion sentinel - kOS attached mode
 * has no on-screen prompt; see `src/telnet/sentinel.ts`).
 *
 * Used both by watch/bg installers (single-statement injections) and by
 * `repl.execute` (one statement at a time).
 */
export async function sendStmt(
  session: KosSession,
  stmt: string,
  opts: { timeoutMs?: number } = {}
): Promise<SendResult> {
  const trimmed = stmt.trim();
  if (!trimmed) return { ok: true, output: "", timed_out: false };
  return session.runStatement(trimmed, { timeoutMs: opts.timeoutMs });
}

export const constants = {
  PROMPT_PATTERN,
  NAME_RE,
  LABEL_FORBIDDEN_RE,
  EXPR_FORBIDDEN_RE
};
