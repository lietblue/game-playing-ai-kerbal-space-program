import type { KosSession } from "../telnet/session.js";
import { KMCP_SENTINEL } from "../telnet/sentinel.js";

/**
 * Helpers for kerboscript string literals. kOS string syntax is C-like:
 *  - "..." with backslash escapes for special chars
 *  - newlines are literal `\n`, double-quote is `\"`
 *  - backslash is `\\`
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

/**
 * Sends a single statement and waits for the sentinel to come back. Used
 * as a building block by `eval`, `compile`, etc. See
 * `src/telnet/sentinel.ts` for why the sentinel is needed instead of a
 * native prompt.
 */
async function sendAndWaitForPrompt(
  session: KosSession,
  statement: string,
  opts: { timeoutMs?: number } = {}
): Promise<{ ok: boolean; output: string; timed_out: boolean }> {
  return session.runStatement(statement, { timeoutMs: opts.timeoutMs });
}

export interface EvalResult {
  ok: boolean;
  /** The text printed by the eval, with the echo and prompt stripped. */
  value: string;
  /** Raw screen captured while waiting; useful for debugging. */
  raw: string;
  timed_out: boolean;
}

/**
 * Evaluate a kerboscript expression. We send `PRINT (expr).` and pull the
 * line right above the next prompt as the result.
 */
export async function kosEval(
  session: KosSession,
  expression: string,
  opts: { timeoutMs?: number } = {}
): Promise<EvalResult> {
  const expr = expression.trim().replace(/\.+$/, "");
  if (!expr) {
    return { ok: false, value: "", raw: "", timed_out: false };
  }
  const statement = `PRINT (${expr})`;
  const { ok, output, timed_out } = await sendAndWaitForPrompt(session, statement, opts);
  if (!ok) {
    return { ok, value: "", raw: output, timed_out };
  }
  return { ok: true, value: extractEvalValue(output, expr), raw: output, timed_out: false };
}

function extractEvalValue(screen: string, expression: string): string {
  const lines = screen.split(/\r?\n/);
  // Find the sentinel line at/near the bottom and walk backwards: skip
  // blank rows and the echoed sentinel-PRINT line, then return the value
  // sitting above the user's echoed `PRINT (<expr>)` line.
  let markerIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i] ?? "";
    if (l.includes(KMCP_SENTINEL) && !l.includes(`"${KMCP_SENTINEL}"`)) {
      markerIdx = i;
      break;
    }
  }
  if (markerIdx < 0) return screen.trim();
  let valueLine = "";
  for (let i = markerIdx - 1; i >= 0; i--) {
    const l = (lines[i] ?? "").replace(/\s+$/, "");
    if (!l) continue;
    // Skip the echoed `PRINT "::__KMCP_OK__::".` line.
    if (l.includes(`"${KMCP_SENTINEL}"`)) continue;
    if (l.includes(`PRINT (${expression})`) || /^PRINT\b/i.test(l.trim())) break;
    valueLine = l;
    break;
  }
  return valueLine.trim();
}

export interface RunResult {
  ok: boolean;
  output: string;
  timed_out: boolean;
}

/**
 * Run a saved script via RUNPATH. When `detached` is true we just fire and
 * return; otherwise we block until the prompt comes back.
 */
export async function kosRun(
  session: KosSession,
  path: string,
  args: ReadonlyArray<string | number | boolean> = [],
  opts: { detached?: boolean; timeoutMs?: number } = {}
): Promise<RunResult> {
  const argList = args.length === 0 ? "" : `, ${args.map(formatArg).join(", ")}`;
  const statement = `RUNPATH(${kosString(path)}${argList})`;
  if (opts.detached) {
    session.sendInput(`${statement}.`, true);
    return { ok: true, output: "", timed_out: false };
  }
  const { ok, output, timed_out } = await sendAndWaitForPrompt(session, statement, opts);
  return { ok, output, timed_out };
}

function formatArg(value: string | number | boolean): string {
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return kosString(value);
}

/**
 * Send Ctrl-C through telnet; returns immediately. Callers wanting to know
 * if the program actually died should follow up with `runStatement("PRINT 1")`
 * - the sentinel coming back means the interpreter is idle again.
 */
export function kosTerminate(session: KosSession): void {
  session.interrupt();
}

export interface CompileResult {
  ok: boolean;
  output: string;
  timed_out: boolean;
  /** The actual `dst` path resolved (defaults to `<src>` with `.ksm`). */
  dst: string;
}

/**
 * COMPILE a kerboscript file to its KSM bytecode. If `dst` is omitted, kOS
 * picks the same path with the extension changed to `.ksm`.
 */
export async function kosCompile(
  session: KosSession,
  src: string,
  dst?: string,
  opts: { timeoutMs?: number } = {}
): Promise<CompileResult> {
  const target = dst ?? src.replace(/\.ks$/i, ".ksm");
  const statement = dst
    ? `COMPILE ${kosString(src)} TO ${kosString(target)}`
    : `COMPILE ${kosString(src)}`;
  const { ok, output, timed_out } = await sendAndWaitForPrompt(session, statement, opts);
  return { ok, output, timed_out, dst: target };
}
