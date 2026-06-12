import type { KosSession } from "../telnet/session.js";

/**
 * Shared kerboscript / parsing helpers for the `kos_kuniverse_*` and
 * `kos_timewarp_*` tools.
 *
 * Design note: every multi-statement query we send to kOS prints its data
 * with a unique `::TAG::` prefix so we can grep it deterministically out of
 * the screen buffer. We intentionally avoid relying on kOS's default
 * `LIST:TOSTRING` formatting because it differs across kOS releases and is
 * easy for unrelated screen noise to confuse.
 */

export interface SendStatementResult {
  ok: boolean;
  output: string;
  timed_out: boolean;
}

/**
 * Send a kerboscript statement (auto-terminating with `.`) and wait for
 * the client-side completion sentinel. Mirrors the helper in
 * `lifecycle/volumes.ts` - exposed here so the kuniverse tools don't have
 * to depend on volumes. See `src/telnet/sentinel.ts` for the rationale.
 */
export async function sendStatement(
  session: KosSession,
  statement: string,
  timeoutMs: number = 5_000
): Promise<SendStatementResult> {
  return session.runStatement(statement, { timeoutMs });
}

// ---------- quicksave list ----------

const QSLIST_BEGIN = "::QSLIST_BEGIN::";
const QSLIST_END = "::QSLIST_END::";
const QSITEM_DELIM = "::QSITEM::";

/**
 * Kerboscript that prints each quicksave name on its own line, framed by
 * BEGIN/END markers. We do NOT trust the default LIST:TOSTRING format.
 */
export function buildQuickSaveListScript(): string {
  return [
    "SET _QSL TO KUNIVERSE:QUICKSAVELIST.",
    `PRINT "${QSLIST_BEGIN}".`,
    `FOR _X IN _QSL { PRINT "${QSITEM_DELIM}" + _X. }`,
    `PRINT "${QSLIST_END}".`
  ].join(" ");
}

/**
 * Parse the screen for the delimited quicksave list. Falls back to two
 * legacy printable formats when our markers are missing:
 *
 *   1. Default LIST:TOSTRING - `LIST of N items:` then `[i] = name` lines.
 *   2. Compact tuple form - `LIST(name1, name2, ...)`.
 */
export function parseQuickSaveList(screen: string): string[] {
  const lines = screen.split(/\r?\n/);

  // Primary: our delimited block.
  const begin = lines.findIndex((l) => l.includes(QSLIST_BEGIN));
  let end = -1;
  if (begin >= 0) {
    end = lines.findIndex((l, i) => i > begin && l.includes(QSLIST_END));
  }
  if (begin >= 0 && end > begin) {
    const items: string[] = [];
    for (let i = begin + 1; i < end; i++) {
      const line = lines[i] ?? "";
      const idx = line.indexOf(QSITEM_DELIM);
      if (idx < 0) continue;
      const name = line.slice(idx + QSITEM_DELIM.length).trim();
      if (name.length > 0) items.push(name);
    }
    return items;
  }

  // Fallback 1: `LIST of N items:` then `[i] = name`.
  const listOfRe = /^\s*\[\s*(\d+)\s*\]\s*=\s*(.*)$/;
  const indexed: { idx: number; name: string }[] = [];
  for (const raw of lines) {
    const m = listOfRe.exec(raw);
    if (!m) continue;
    const name = (m[2] ?? "").trim();
    if (!name) continue;
    indexed.push({
      idx: Number.parseInt(m[1] ?? "0", 10),
      name
    });
  }
  if (indexed.length > 0) {
    indexed.sort((a, b) => a.idx - b.idx);
    return indexed.map((x) => x.name);
  }

  // Fallback 2: compact `LIST(a, b, c)` form.
  const tuple = /LIST\s*\(([^)]*)\)/i.exec(screen);
  if (tuple && tuple[1] !== undefined) {
    return tuple[1]
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }

  return [];
}

// ---------- timewarp status ----------

const TWSTATUS_DELIM = "::TWSTATUS::";

/**
 * Kerboscript that emits the 5 timewarp fields on a single delimited line:
 *   `::TWSTATUS::<rate>|<warp_index>|<MODE>|<is_settled>|<TIME:SECONDS>`
 */
export function buildTimewarpStatusScript(): string {
  return (
    `PRINT "${TWSTATUS_DELIM}" + ` +
    'KUNIVERSE:TIMEWARP:RATE + "|" + ' +
    'KUNIVERSE:TIMEWARP:WARP + "|" + ' +
    'KUNIVERSE:TIMEWARP:MODE + "|" + ' +
    'KUNIVERSE:TIMEWARP:ISSETTLED + "|" + ' +
    "TIME:SECONDS."
  );
}

export interface TimewarpStatus {
  /** Current effective multiplier (may still be ramping toward `applied`). */
  rate: number;
  /** Current WARP integer index. */
  warp_index: number;
  /** "PHYSICS" or "RAILS"; uppercased. */
  mode: string;
  /** True once the actual rate has caught up with the commanded rate. */
  is_settled: boolean;
  /** TIME:SECONDS, the universal timestamp at the moment of the query. */
  current_time: number;
}

export function parseTimewarpStatus(screen: string): TimewarpStatus | null {
  const re = new RegExp(
    `${TWSTATUS_DELIM}([^|\\r\\n]+)\\|([^|\\r\\n]+)\\|([^|\\r\\n]+)\\|([^|\\r\\n]+)\\|([^\\s|]+)`
  );
  const m = re.exec(screen);
  if (!m) return null;
  const rate = Number.parseFloat((m[1] ?? "").trim());
  const warpIdx = Number.parseInt((m[2] ?? "").trim(), 10);
  const mode = (m[3] ?? "").trim().toUpperCase();
  const settled = parseBoolean(m[4] ?? "");
  const t = Number.parseFloat((m[5] ?? "").trim());
  if (!Number.isFinite(rate) || !Number.isFinite(warpIdx) || !Number.isFinite(t) || settled === null) {
    return null;
  }
  return {
    rate,
    warp_index: warpIdx,
    mode,
    is_settled: settled,
    current_time: t
  };
}

// ---------- timewarp rate list ----------

const TWRL_BEGIN = "::TWRL_BEGIN::";
const TWRL_END = "::TWRL_END::";
const TWRL_DELIM = "::TWRL::";

export type RateListSource = "current" | "rails" | "physics";

/**
 * Kerboscript that prints every entry of the requested rate list, framed
 * by markers. `current` reads RATELIST (which mirrors the active mode),
 * `rails` and `physics` read the dedicated lists.
 */
export function buildRateListScript(source: RateListSource = "current"): string {
  const src =
    source === "rails"
      ? "KUNIVERSE:TIMEWARP:RAILSRATELIST"
      : source === "physics"
        ? "KUNIVERSE:TIMEWARP:PHYSICSRATELIST"
        : "KUNIVERSE:TIMEWARP:RATELIST";
  return [
    `SET _RL TO ${src}.`,
    `PRINT "${TWRL_BEGIN}".`,
    `FOR _R IN _RL { PRINT "${TWRL_DELIM}" + _R. }`,
    `PRINT "${TWRL_END}".`
  ].join(" ");
}

export function parseRateList(screen: string): number[] {
  const lines = screen.split(/\r?\n/);
  const begin = lines.findIndex((l) => l.includes(TWRL_BEGIN));
  let end = -1;
  if (begin >= 0) {
    end = lines.findIndex((l, i) => i > begin && l.includes(TWRL_END));
  }
  if (begin >= 0 && end > begin) {
    const out: number[] = [];
    for (let i = begin + 1; i < end; i++) {
      const line = lines[i] ?? "";
      const idx = line.indexOf(TWRL_DELIM);
      if (idx < 0) continue;
      const num = Number.parseFloat(line.slice(idx + TWRL_DELIM.length).trim());
      if (Number.isFinite(num)) out.push(num);
    }
    return out;
  }
  // Fallback when markers got truncated by xterm scroll.
  const out: number[] = [];
  for (const raw of lines) {
    const idx = raw.indexOf(TWRL_DELIM);
    if (idx < 0) continue;
    const num = Number.parseFloat(raw.slice(idx + TWRL_DELIM.length).trim());
    if (Number.isFinite(num)) out.push(num);
  }
  return out;
}

// ---------- revert capabilities ----------

const REVERT_DELIM = "::REV::";

export function buildCanRevertScript(): string {
  return (
    `PRINT "${REVERT_DELIM}" + ` +
    'KUNIVERSE:CANREVERT + "|" + ' +
    'KUNIVERSE:CANREVERTTOLAUNCH + "|" + ' +
    "KUNIVERSE:CANREVERTTOEDITOR."
  );
}

export interface RevertCapabilities {
  can_revert: boolean;
  can_revert_to_launch: boolean;
  can_revert_to_editor: boolean;
}

export function parseCanRevert(screen: string): RevertCapabilities | null {
  const re = new RegExp(`${REVERT_DELIM}([^|\\r\\n]+)\\|([^|\\r\\n]+)\\|([^\\s|]+)`);
  const m = re.exec(screen);
  if (!m) return null;
  const a = parseBoolean(m[1] ?? "");
  const b = parseBoolean(m[2] ?? "");
  const c = parseBoolean(m[3] ?? "");
  if (a === null || b === null || c === null) return null;
  return {
    can_revert: a,
    can_revert_to_launch: b,
    can_revert_to_editor: c
  };
}

// ---------- primitives ----------

/**
 * kOS prints booleans as "True" / "False" (capitalised). We accept any
 * case to be defensive against rare lowercase output.
 */
export function parseBoolean(value: string): boolean | null {
  const v = value.trim().toLowerCase();
  if (v === "true") return true;
  if (v === "false") return false;
  return null;
}

/**
 * Reject quicksave names that would break the kerboscript string literal we
 * inject. (Backslash, double-quote, CR, LF, tab.) Names KSP itself rejects
 * (filesystem-illegal characters) are not validated here - we let KSP
 * surface those at runtime via the terminal.
 */
export function validateQuickSaveName(name: string): void {
  if (!name) {
    throw new Error("name must be a non-empty string");
  }
  if (/[\r\n\t"\\]/.test(name)) {
    throw new Error('name cannot contain CR/LF/tab, double-quote, or backslash');
  }
}

/**
 * Format a number for kerboscript injection. Avoid scientific notation -
 * kerboscript's parser is happier with plain decimals - and trim trailing
 * zeros so the screen output stays tidy.
 */
export function formatNumber(n: number): string {
  if (!Number.isFinite(n)) {
    throw new Error(`cannot format non-finite number: ${n}`);
  }
  if (Number.isInteger(n)) return n.toString();
  return n.toFixed(3).replace(/\.?0+$/, "");
}
