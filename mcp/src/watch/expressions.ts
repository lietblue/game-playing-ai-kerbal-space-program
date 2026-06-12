/**
 * Watch expressions: every entry installs a `WHEN ... THEN { PRINT ... PRESERVE. }`
 * trigger on the active CPU that emits a tagged line at the requested rate.
 *
 * The tag format `[W:<id>:<label>] <value>` is the contract between the
 * trigger body (which prints it) and `read()` (which greps it back out
 * of the rolling history). Both sides live in this file so they can never
 * drift out of sync.
 *
 * Lifecycle:
 *  - `add` injects three statements as one telnet line:
 *       SET _W_<id>_RUN  TO TRUE.
 *       SET _W_<id>_LAST TO 0.
 *       WHEN _W_<id>_RUN AND (TIME:SECONDS - _W_<id>_LAST > <interval>)
 *           THEN { SET _W_<id>_LAST TO TIME:SECONDS.
 *                  PRINT "[W:<id>:<label>] " + (<expr>):TOSTRING.
 *                  PRESERVE. }
 *  - `remove` flips `_W_<id>_RUN` to FALSE - the WHEN body stops firing
 *    but the trigger ITSELF stays parked on the CPU until the program ends
 *    or REBOOT is issued. See README and tool description for the warning.
 */

import type { HistoryEntry } from "../types.js";
import type { KosSession } from "../telnet/session.js";

import {
  escapeRegex,
  generateId,
  kosString,
  sendStmt,
  validateExpr,
  validateLabel,
  validateName,
  WatchValidationError,
  type SendResult
} from "./shared.js";

export interface WatchEntry {
  id: string;
  expr: string;
  hz: number;
  label: string;
  /** Names of the kerboscript GLOBAL variables we created for this watch. */
  symbols: { run: string; last: string };
  created_at: number;
}

export interface WatchOutputRow {
  ts_ms: number;
  id: string;
  label: string;
  value: string;
}

/**
 * Per-server Map of installed watches. Lives in process memory only -
 * a server restart loses every entry, but the dormant kerboscript
 * triggers continue running until the kOS program ends. Documented.
 */
export class WatchRegistry {
  private readonly items = new Map<string, WatchEntry>();

  list(): WatchEntry[] {
    return [...this.items.values()].sort((a, b) => a.created_at - b.created_at);
  }

  get(id: string): WatchEntry | undefined {
    return this.items.get(id);
  }

  add(entry: WatchEntry): void {
    this.items.set(entry.id, entry);
  }

  remove(id: string): boolean {
    return this.items.delete(id);
  }

  clear(): WatchEntry[] {
    const all = this.list();
    this.items.clear();
    return all;
  }
}

export interface BuildAddOptions {
  expr: string;
  /** Sample rate in Hz; the WHEN guard uses `> 1/hz` seconds. Must be > 0. */
  hz: number;
  label: string;
  /** Pre-allocated id (`w<5 base36 chars>`). Caller picked it so the symbol
   * names line up with the value handed back to the agent. */
  id: string;
}

/**
 * Build the kerboscript snippet that installs one watch on the active CPU.
 *
 * Returns a SINGLE physical line (no embedded `\n`) so it can be sent through
 * the sentinel-synchronous helper without colliding with normal output.
 */
export function buildAddInjection(opts: BuildAddOptions): string {
  validateExpr(opts.expr);
  validateLabel(opts.label);
  validateName(opts.id, "watch id");
  if (!(opts.hz > 0) || !Number.isFinite(opts.hz)) {
    throw new WatchValidationError(
      "invalid_hz",
      `invalid hz ${opts.hz}: must be a positive finite number`
    );
  }
  const interval = 1 / opts.hz;
  const runVar = symbolNames(opts.id).run;
  const lastVar = symbolNames(opts.id).last;
  const tag = kosString(`[W:${opts.id}:${opts.label}] `);
  const body =
    `SET ${lastVar} TO TIME:SECONDS. ` +
    `PRINT ${tag} + (${opts.expr.trim()}):TOSTRING. ` +
    `PRESERVE.`;
  return (
    `SET ${runVar} TO TRUE. ` +
    `SET ${lastVar} TO 0. ` +
    `WHEN ${runVar} AND (TIME:SECONDS - ${lastVar} > ${interval}) THEN { ${body} }`
  );
}

/** Build the snippet that mutes a watch (the trigger lives on but skips). */
export function buildRemoveInjection(id: string): string {
  validateName(id, "watch id");
  return `SET ${symbolNames(id).run} TO FALSE.`;
}

export function symbolNames(id: string): { run: string; last: string } {
  return { run: `_W_${id}_RUN`, last: `_W_${id}_LAST` };
}

/**
 * Allocate a fresh watch id of the form `w<5 base36 chars>`. Prefix is fixed
 * so the kerboscript symbol prefix (`_W_`) and the printed tag (`[W:`) line
 * up with the registry index.
 */
export function newWatchId(): string {
  return generateId("w");
}

/**
 * Install a new watch on the active CPU. Mutates the registry on success.
 */
export async function installWatch(
  session: KosSession,
  registry: WatchRegistry,
  params: { expr: string; hz?: number; label?: string }
): Promise<{ ok: true; entry: WatchEntry } | { ok: false; error: string; code: string }> {
  const hz = params.hz ?? 1;
  const id = newWatchId();
  const label = (params.label ?? id).trim();
  let injection: string;
  try {
    injection = buildAddInjection({ expr: params.expr, hz, label, id });
  } catch (err) {
    if (err instanceof WatchValidationError) {
      return { ok: false, code: err.code, error: err.message };
    }
    throw err;
  }
  const r = await sendStmt(session, injection);
  if (!r.ok) {
    return {
      ok: false,
      code: r.timed_out ? "kos_timeout" : "no_prompt",
      error: r.timed_out
        ? "WHEN registration timed out before the prompt returned"
        : "no kOS prompt observed after WHEN registration"
    };
  }
  const entry: WatchEntry = {
    id,
    expr: params.expr.trim(),
    hz,
    label,
    symbols: symbolNames(id),
    created_at: Date.now()
  };
  registry.add(entry);
  return { ok: true, entry };
}

/**
 * Mute the watch in kOS and forget it locally. Best-effort: even if the
 * remote SET fails, we still drop the registry entry because the tool's
 * caller has no other way to clean up.
 */
export async function uninstallWatch(
  session: KosSession,
  registry: WatchRegistry,
  id: string
): Promise<{ ok: boolean; removed: boolean; send: SendResult }> {
  const existed = registry.remove(id);
  const r = await sendStmt(session, buildRemoveInjection(id));
  return { ok: r.ok, removed: existed, send: r };
}

export async function clearAllWatches(
  session: KosSession,
  registry: WatchRegistry
): Promise<{ removed: number; failures: string[] }> {
  const all = registry.clear();
  const failures: string[] = [];
  for (const w of all) {
    const r = await sendStmt(session, buildRemoveInjection(w.id));
    if (!r.ok) failures.push(w.id);
  }
  return { removed: all.length, failures };
}

/**
 * Pure: extract watch lines out of a slice of `KosSession` history.
 *
 * The grep regex uses `[W:` as the anchor and tolerates the label being
 * anything except `]`/CR/LF (matching the `validateLabel` rules). Each
 * match becomes a row tagged with the *entry* timestamp - that is the
 * time we received the telnet bytes, NOT the in-game time. Documented.
 */
export function parseWatchEntries(
  entries: readonly HistoryEntry[],
  filter: { id?: string; limit?: number } = {}
): WatchOutputRow[] {
  const idAlt = filter.id ? escapeRegex(filter.id) : "[a-zA-Z][a-zA-Z0-9_]*";
  const re = new RegExp(`\\[W:(${idAlt}):([^\\]\\r\\n]*)\\]\\s*([^\\r\\n]*)`, "g");
  const out: WatchOutputRow[] = [];
  for (const entry of entries) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(entry.text)) !== null) {
      out.push({
        ts_ms: entry.ts_ms,
        id: m[1] ?? "",
        label: m[2] ?? "",
        value: (m[3] ?? "").trimEnd()
      });
    }
  }
  if (filter.limit && out.length > filter.limit) {
    return out.slice(out.length - filter.limit);
  }
  return out;
}

/**
 * Convenience that combines the session's history grep with the parser.
 * The grep pattern is anchored on `[W:` (with the id baked in when
 * supplied) so we read at most a few entries instead of the whole buffer.
 */
export function readWatchHistory(
  session: KosSession,
  opts: { watchId?: string; sinceTs?: number; limit?: number }
): WatchOutputRow[] {
  const grep = opts.watchId
    ? `\\[W:${escapeRegex(opts.watchId)}:`
    : `\\[W:[a-zA-Z][a-zA-Z0-9_]*:`;
  const entries = session.readHistory({
    sinceTs: opts.sinceTs ?? undefined,
    grep
  });
  return parseWatchEntries(entries, { id: opts.watchId, limit: opts.limit });
}
