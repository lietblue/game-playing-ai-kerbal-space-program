/**
 * Background tasks: thin layer over the same WHEN/PRESERVE machinery as
 * `expressions.ts`, but the trigger body is an arbitrary kerboscript code
 * block instead of a single PRINT.
 *
 * Lifecycle:
 *  - `start({code, name?, run_until?})` injects:
 *       SET _BG_<name>_RUN TO TRUE.
 *       WHEN _BG_<name>_RUN AND (<run_until>) THEN { <code>. PRESERVE. }
 *    where `<run_until>` defaults to `TRUE` (fire every physics tick that
 *    `_RUN` is still true).
 *  - `kill` flips `_BG_<name>_RUN` to FALSE so the body stops running.
 *    The dormant trigger remains parked on the CPU until the program ends.
 *
 * IMPORTANT: kOS will starve the rest of the script if a trigger body
 * runs too long or blocks on WAIT. The tool description warns about this;
 * we deliberately do NOT scan `code` for `WAIT` to keep the contract simple.
 */

import type { KosSession } from "../telnet/session.js";

import {
  generateId,
  normalizeCode,
  sendStmt,
  validateCode,
  validateExpr,
  validateName,
  WatchValidationError,
  type SendResult
} from "./shared.js";

export interface BgEntry {
  name: string;
  code: string;
  run_until: string;
  /** Names of the kerboscript GLOBAL variables we created for this task. */
  symbols: { run: string };
  created_at: number;
}

export class BgRegistry {
  private readonly items = new Map<string, BgEntry>();

  list(): BgEntry[] {
    return [...this.items.values()].sort((a, b) => a.created_at - b.created_at);
  }

  get(name: string): BgEntry | undefined {
    return this.items.get(name);
  }

  add(entry: BgEntry): void {
    this.items.set(entry.name, entry);
  }

  remove(name: string): boolean {
    return this.items.delete(name);
  }

  clear(): BgEntry[] {
    const all = this.list();
    this.items.clear();
    return all;
  }
}

export function symbolNames(name: string): { run: string } {
  return { run: `_BG_${name}_RUN` };
}

export interface BuildStartOptions {
  name: string;
  code: string;
  run_until: string;
}

/**
 * Build the kerboscript snippet that arms a background trigger.
 *
 * `code` is normalised to a single line (newlines -> spaces) so the WHEN
 * statement fits on one telnet input line. `run_until` is wrapped in
 * `(...)` so AND-precedence with `_RUN` is unambiguous.
 */
export function buildStartInjection(opts: BuildStartOptions): string {
  validateName(opts.name, "bg name");
  validateCode(opts.code);
  validateExpr(opts.run_until, "run_until condition");
  const runVar = symbolNames(opts.name).run;
  const body = normalizeCode(opts.code).replace(/\.+$/, "");
  // Always terminate the user code with `. PRESERVE.` so the trigger keeps
  // re-arming. Trailing `.`s on user code are stripped first to avoid
  // double-period.
  return (
    `SET ${runVar} TO TRUE. ` +
    `WHEN ${runVar} AND (${opts.run_until.trim()}) THEN { ${body}. PRESERVE. }`
  );
}

export function buildKillInjection(name: string): string {
  validateName(name, "bg name");
  return `SET ${symbolNames(name).run} TO FALSE.`;
}

export function newBgName(): string {
  return generateId("bg_");
}

/**
 * Install a new background task. Mutates the registry on success.
 */
export async function startBg(
  session: KosSession,
  registry: BgRegistry,
  params: { code: string; name?: string; run_until?: string }
): Promise<{ ok: true; entry: BgEntry } | { ok: false; error: string; code: string }> {
  const name = params.name ?? newBgName();
  const run_until = (params.run_until ?? "TRUE").trim();
  let injection: string;
  try {
    injection = buildStartInjection({ name, code: params.code, run_until });
  } catch (err) {
    if (err instanceof WatchValidationError) {
      return { ok: false, code: err.code, error: err.message };
    }
    throw err;
  }
  if (registry.get(name)) {
    return {
      ok: false,
      code: "name_exists",
      error: `bg task ${JSON.stringify(name)} already exists; pick another name or kill the old one first`
    };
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
  const entry: BgEntry = {
    name,
    code: params.code,
    run_until,
    symbols: symbolNames(name),
    created_at: Date.now()
  };
  registry.add(entry);
  return { ok: true, entry };
}

export async function killBg(
  session: KosSession,
  registry: BgRegistry,
  name: string
): Promise<{ ok: boolean; removed: boolean; send: SendResult }> {
  const existed = registry.remove(name);
  const r = await sendStmt(session, buildKillInjection(name));
  return { ok: r.ok, removed: existed, send: r };
}

export async function killAllBg(
  session: KosSession,
  registry: BgRegistry
): Promise<{ removed: number; failures: string[] }> {
  const all = registry.clear();
  const failures: string[] = [];
  for (const t of all) {
    const r = await sendStmt(session, buildKillInjection(t.name));
    if (!r.ok) failures.push(t.name);
  }
  return { removed: all.length, failures };
}
