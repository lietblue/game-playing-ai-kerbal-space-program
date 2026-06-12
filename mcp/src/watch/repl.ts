/**
 * Persistent REPL: each statement is sent verbatim to the active CPU's
 * interpreter and we wait for the completion sentinel before returning
 * (kOS attached mode emits no prompt; see `src/telnet/sentinel.ts`).
 *
 * The point is to NOT wrap the input in `PRINT (...)` like
 * `kos_program_eval` does, so a `SET X TO 5.` issued on one call leaves
 * `X` defined as a GLOBAL on the next call. The CPU's mainline interpreter
 * is the source of truth for variable state - we just keep a hint set
 * locally so `get_globals()` can list what we've TOUCHED (kOS provides
 * no introspection over the GLOBAL scope).
 *
 * `reset()` issues `REBOOT.` (the canonical kOS keyword for restarting
 * the interpreter). The plan brief calls it "RESET." but kerboscript has
 * no top-level RESET keyword; REBOOT does the same thing in practice and
 * is what the docs document.
 */

import type { KosSession } from "../telnet/session.js";
import { KMCP_SENTINEL } from "../telnet/sentinel.js";

import {
  sendStmt,
  validateExpr,
  validateName,
  type SendResult
} from "./shared.js";

/**
 * In-memory hint set of variables the agent has SET via `repl.set`. We
 * don't try to scrape `repl.execute` output for assignments - that would
 * be a parser nightmare and the agent already knows what it touched.
 */
export class ReplState {
  private readonly tracked = new Set<string>();

  trackedNames(): string[] {
    return [...this.tracked].sort();
  }

  track(name: string): void {
    this.tracked.add(name);
  }

  forgetAll(): void {
    this.tracked.clear();
  }
}

export interface ExecuteResult {
  ok: boolean;
  output: string;
  /** Per-line outputs, in send order. Useful when one line failed to prompt. */
  steps: { stmt: string; result: SendResult }[];
  timed_out: boolean;
}

/**
 * Send a (possibly multi-line) snippet one statement at a time, waiting
 * for the prompt between each. Empty / whitespace-only lines are skipped.
 *
 * Multi-line statements that depend on the kOS continuation prompt
 * (`IF X { ENTER }`) are NOT supported here; each line must be a complete
 * kerboscript statement. Documented on the tool.
 */
export async function executeStatements(
  session: KosSession,
  text: string,
  opts: { timeoutMs?: number } = {}
): Promise<ExecuteResult> {
  const lines = text.split(/\r?\n/);
  let combined = "";
  const steps: ExecuteResult["steps"] = [];
  for (const raw of lines) {
    const stmt = raw.trim();
    if (!stmt) continue;
    const r = await sendStmt(session, stmt, opts);
    steps.push({ stmt, result: r });
    combined += r.output;
    if (!r.ok) {
      return { ok: false, output: combined, steps, timed_out: r.timed_out };
    }
  }
  return { ok: true, output: combined, steps, timed_out: false };
}

/**
 * Send `SET <name> TO (<expr>).` and remember `name` so `get_globals` can
 * list it. The expression is parens-wrapped to defend against operator
 * precedence surprises.
 */
export async function replSet(
  session: KosSession,
  state: ReplState,
  name: string,
  expr: string,
  opts: { timeoutMs?: number } = {}
): Promise<SendResult & { name: string }> {
  validateName(name, "variable name");
  validateExpr(expr, "set expression");
  const r = await sendStmt(session, `SET ${name} TO (${expr.trim()}).`, opts);
  if (r.ok) state.track(name);
  return { ...r, name };
}

/**
 * Print a previously-set variable. Implemented as `PRINT (<name>).` and
 * the value-line is extracted by `extractEvalValue` analogue. We mirror
 * the lifecycle's eval helper so callers can compare results 1:1.
 */
export async function replPrint(
  session: KosSession,
  name: string,
  opts: { timeoutMs?: number } = {}
): Promise<{ ok: boolean; value: string; raw: string; timed_out: boolean }> {
  validateName(name, "variable name");
  const r = await sendStmt(session, `PRINT (${name}).`, opts);
  if (!r.ok) return { ok: false, value: "", raw: r.output, timed_out: r.timed_out };
  return { ok: true, value: extractValue(r.output, name), raw: r.output, timed_out: false };
}

/**
 * Send `REBOOT.` - the kOS keyword that restarts the interpreter on the
 * current CPU. Wipes every LOCK, GLOBAL, WHEN/ON trigger and the
 * currently-running script. Forgets every name we'd been tracking
 * locally, since they no longer exist on the CPU.
 *
 * Note: `REBOOT.` causes the CPU to re-run its boot script, which can
 * take a few seconds; we use a longer wait timeout than usual.
 */
export async function replReset(
  session: KosSession,
  state: ReplState,
  opts: { timeoutMs?: number } = {}
): Promise<SendResult> {
  const r = await sendStmt(session, "REBOOT.", { timeoutMs: opts.timeoutMs ?? 15_000 });
  state.forgetAll();
  return r;
}

/**
 * Mirror `lifecycle/runner.extractEvalValue` but for `PRINT (name).` rather
 * than `PRINT (expr).`. We intentionally don't import the private helper
 * to keep `src/watch` decoupled from lifecycle internals.
 */
function extractValue(screen: string, name: string): string {
  const lines = screen.split(/\r?\n/);
  let markerIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i] ?? "";
    if (l.includes(KMCP_SENTINEL) && !l.includes(`"${KMCP_SENTINEL}"`)) {
      markerIdx = i;
      break;
    }
  }
  if (markerIdx < 0) return screen.trim();
  for (let i = markerIdx - 1; i >= 0; i--) {
    const l = (lines[i] ?? "").replace(/\s+$/, "");
    if (!l) continue;
    if (l.includes(`"${KMCP_SENTINEL}"`)) continue;
    if (l.includes(`PRINT (${name})`) || /^PRINT\b/i.test(l.trim())) break;
    return l.trim();
  }
  return "";
}
