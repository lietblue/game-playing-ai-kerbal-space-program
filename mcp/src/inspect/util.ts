import type { KosSession, RunStatementResult } from "../telnet/session.js";

/**
 * Shared helpers for the `kos_craft_*`, `kos_maneuver_*` and
 * `kos_snapshot_*` namespaces.
 *
 * Every inspect tool talks to kOS by sending one PRINT statement and
 * scraping the delimited line(s) it produces. We use the rare double-pipe
 * `||` as the field separator (kerboscript identifiers and human-readable
 * strings never contain it) and a per-tool tag (`::CRAFT_PARTS::`,
 * `::SNAP_ORBIT::`, ...) so the parser can find the correct rows even when
 * the screen has unrelated chatter mixed in.
 */

/**
 * Field separator embedded between values inside a single PRINT line.
 * Picked so it never collides with a real kerboscript identifier or with
 * any value `:TOSTRING` is likely to emit.
 */
export const FIELD_DELIM = "||";

export type { RunStatementResult } from "../telnet/session.js";

/**
 * Send a single kerboscript statement and block until kOS finishes
 * processing it. Thin wrapper over `KosSession.runStatement` so existing
 * call sites (`runStatement(session, stmt, timeoutMs)`) keep working.
 *
 * Completion is signalled via the client-side sentinel; see
 * `src/telnet/sentinel.ts` for why kOS attached mode has no on-screen
 * prompt to wait on.
 */
export async function runStatement(
  session: KosSession,
  statement: string,
  timeoutMs: number
): Promise<RunStatementResult> {
  return session.runStatement(statement, { timeoutMs });
}

/**
 * Build a regex that matches `<tag><payload>` anywhere in a screen dump.
 * The payload is everything up to the next CR/LF, intentionally non-greedy
 * so two adjacent rows with the same tag are returned as separate matches.
 */
function tagMatcher(tag: string): RegExp {
  // We can't use \r? alone because xterm-headless joins wrapped lines
  // without a separator; in practice every "row" terminates in \r\n, but
  // be liberal about what we accept.
  return new RegExp(`${escapeRe(tag)}([^\\r\\n]*)`, "g");
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Find every line that begins with `tag` and return the substring that
 * follows it (without the tag itself). Whitespace at the right end of
 * each captured payload is trimmed.
 *
 * Used by the parsers in this folder because every tool injects a unique
 * tag so its rows can be located in a noisy screen buffer.
 */
export function extractTaggedLines(text: string, tag: string): string[] {
  const out: string[] = [];
  const re = tagMatcher(tag);
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push((m[1] ?? "").trimEnd());
  }
  return out;
}

/**
 * First-only variant. Returns null when the tag never appears.
 */
export function extractTaggedLine(text: string, tag: string): string | null {
  const lines = extractTaggedLines(text, tag);
  return lines[0] ?? null;
}

/**
 * Split a payload by `FIELD_DELIM`. Whitespace at the edges of each
 * field is stripped because kOS sometimes pads numbers with leading
 * spaces when concatenating with `+ `.
 */
export function splitFields(payload: string): string[] {
  return payload.split(FIELD_DELIM).map((f) => f.trim());
}

/**
 * Parse a single field as a finite number, returning null when the
 * value is missing, empty, or NaN.
 */
export function toNumber(value: string | undefined): number | null {
  if (value === undefined || value === "") return null;
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Parse a single field as a kerboscript boolean (kOS prints `True` or
 * `False` for booleans by default).
 */
export function toBool(value: string | undefined): boolean | null {
  if (value === undefined || value === "") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  return null;
}

/**
 * Convenience: build a kerboscript chain that PRINTs an arbitrary number
 * of values joined by `FIELD_DELIM`, each wrapped in `(<expr>):TOSTRING`
 * so type errors surface cleanly. The `tag` is prefixed verbatim.
 */
export function buildPrintLine(tag: string, exprs: ReadonlyArray<string>): string {
  const parts = exprs.map((e) => `(${e}):TOSTRING`);
  // `"tag" + a + "||" + b + "||" + c` style.
  const joined = parts.join(' + "' + FIELD_DELIM + '" + ');
  return `PRINT "${tag}" + ${joined}`;
}

/**
 * Same as `buildPrintLine` but wraps the body in a TRY-style guard so a
 * single missing structure (e.g. no maneuver node, no target) does not
 * abort the whole snapshot. We can't actually use TRY in kOS - instead we
 * gate the print on the predicate that controls whether the body would
 * throw.
 */
export function buildGuardedPrintLine(
  tag: string,
  predicate: string,
  exprs: ReadonlyArray<string>,
  emptyTag?: string
): string {
  const printStmt = buildPrintLine(tag, exprs);
  const fallback = emptyTag ? ` ELSE { PRINT "${emptyTag}". }` : "";
  return `IF ${predicate} { ${printStmt}. }${fallback}`;
}
