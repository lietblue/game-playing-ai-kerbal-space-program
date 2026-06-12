import { z } from "zod";

import type { ToolContext, ToolRegistrar } from "../registrar.js";

import {
  clearAllWatches,
  installWatch,
  readWatchHistory,
  uninstallWatch,
  WatchRegistry
} from "./expressions.js";
import {
  BgRegistry,
  killAllBg,
  killBg,
  startBg
} from "./bg.js";
import {
  executeStatements,
  ReplState,
  replPrint,
  replReset,
  replSet
} from "./repl.js";
import { WatchValidationError } from "./shared.js";

/**
 * Wire up every `kos_watch_*`, `kos_bg_*` and `kos_repl_*` tool. The three
 * registries / state objects live in this closure and survive for the
 * lifetime of the MCP process - a server restart loses them but the
 * dormant kerboscript triggers continue to occupy CPU cycles on kOS until
 * the program ends or REBOOT is issued.
 */
export function registerWatchTools(r: ToolRegistrar, _ctx: ToolContext): void {
  const watches = new WatchRegistry();
  const bgs = new BgRegistry();
  const repl = new ReplState();

  // ---------- kos_watch_* ----------

  r.define(
    "kos_watch_add",
    "Register a periodic kerboscript expression. The MCP injects a `WHEN ... THEN { PRINT ... PRESERVE. }` trigger that prints `[W:<id>:<label>] <value>` every 1/hz seconds. The expression is NOT sandboxed - the agent is responsible for not breaking the host script.",
    {
      expr: z
        .string()
        .min(1)
        .describe(
          "kerboscript expression (single line, no `\"`, no trailing `.`). Wrapped in `(...):TOSTRING` so any printable kOS value works."
        ),
      hz: z
        .number()
        .positive()
        .optional()
        .describe("Sample rate in Hz. Defaults to 1."),
      label: z
        .string()
        .optional()
        .describe(
          "Human-readable tag included in the printed line. May not contain `]`, CR or LF. Defaults to the watch id."
        )
    },
    async ({ expr, hz, label }, ctx) => {
      const r2 = await installWatch(ctx.session, watches, {
        expr,
        hz: hz ?? 1,
        label: label ?? ""
      });
      if (!r2.ok) {
        return { ok: false, error: { code: r2.code, message: r2.error } };
      }
      const e = r2.entry;
      return {
        ok: true,
        watch_id: e.id,
        label: e.label,
        hz: e.hz,
        expr: e.expr,
        symbols: e.symbols
      };
    }
  );

  r.define(
    "kos_watch_remove",
    "Mute a watch by setting its `_W_<id>_RUN` flag to FALSE. The trigger itself remains parked on the kOS CPU until the program ends - kerboscript has no syntax to retire a PRESERVE'd trigger early. See known_issues.",
    {
      watch_id: z.string().describe("Watch id returned by kos_watch_add.")
    },
    async ({ watch_id }, ctx) => {
      try {
        const r2 = await uninstallWatch(ctx.session, watches, watch_id);
        if (!r2.ok) {
          return {
            ok: false,
            error: {
              code: r2.send.timed_out ? "kos_timeout" : "no_prompt",
              message: "kOS did not return to prompt after mute injection",
              details: { removed_locally: r2.removed }
            }
          };
        }
        return { ok: true, watch_id, removed: r2.removed };
      } catch (err) {
        if (err instanceof WatchValidationError) {
          return { ok: false, error: { code: err.code, message: err.message } };
        }
        throw err;
      }
    }
  );

  r.define(
    "kos_watch_list",
    "List every watch known to this MCP instance.",
    {},
    () => {
      const list = watches.list().map((w) => ({
        id: w.id,
        label: w.label,
        hz: w.hz,
        expr: w.expr,
        created_at: w.created_at
      }));
      return { ok: true, watches: list, count: list.length };
    }
  );

  r.define(
    "kos_watch_clear",
    "Mute every registered watch. Same kerboscript caveat as kos_watch_remove. Returns ok=true even when a per-watch mute failed; check `failures` for the ids.",
    {},
    async (_input, ctx) => {
      const r2 = await clearAllWatches(ctx.session, watches);
      return { ok: true as const, removed: r2.removed, failures: r2.failures };
    }
  );

  r.define(
    "kos_watch_read",
    "Pull tagged watch lines out of the rolling telnet history. ts_ms is the time the line arrived over telnet, NOT the in-game time.",
    {
      watch_id: z
        .string()
        .optional()
        .describe("Filter by a single watch id. Omit to read every watch."),
      since_ts: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe("Only return rows whose ts_ms is >= this value (ms since epoch)."),
      limit: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Cap on returned rows (most recent kept).")
    },
    ({ watch_id, since_ts, limit }, ctx) => {
      const rows = readWatchHistory(ctx.session, {
        watchId: watch_id ?? undefined,
        sinceTs: since_ts ?? undefined,
        limit: limit ?? undefined
      });
      return { ok: true, rows, count: rows.length };
    }
  );

  // ---------- kos_bg_* ----------

  r.define(
    "kos_bg_start",
    "Install a kerboscript code block as a background trigger. The block is wrapped in `WHEN _BG_<name>_RUN AND (<run_until>) THEN { <code>. PRESERVE. }`. WARNING: kOS interrupts the mainline to run the trigger; do NOT WAIT inside `code` and keep the body short or the rest of the program will starve.",
    {
      code: z
        .string()
        .min(1)
        .describe(
          "kerboscript statements to run each time the trigger fires. Newlines are normalised to spaces; raw `\"` is permitted but the user is responsible for escaping. Trailing `.`s are stripped before splicing."
        ),
      name: z
        .string()
        .optional()
        .describe(
          "Identifier `[a-zA-Z][a-zA-Z0-9_]{0,30}`. Auto-generated as `bg_<5 base36 chars>` if omitted."
        ),
      run_until: z
        .string()
        .optional()
        .describe(
          "kerboscript boolean condition checked every physics tick. The trigger body fires while it is TRUE. Defaults to `TRUE` (run every tick). Wrapped in `(...)` for AND-precedence."
        )
    },
    async ({ code, name, run_until }, ctx) => {
      const r2 = await startBg(ctx.session, bgs, {
        code,
        name: name ?? undefined,
        run_until: run_until ?? "TRUE"
      });
      if (!r2.ok) {
        return { ok: false, error: { code: r2.code, message: r2.error } };
      }
      const e = r2.entry;
      return {
        ok: true,
        name: e.name,
        run_until: e.run_until,
        symbols: e.symbols
      };
    }
  );

  r.define(
    "kos_bg_list",
    "List every background task known to this MCP instance.",
    {},
    () => {
      const list = bgs.list().map((b) => ({
        name: b.name,
        run_until: b.run_until,
        code: b.code,
        created_at: b.created_at
      }));
      return { ok: true, tasks: list, count: list.length };
    }
  );

  r.define(
    "kos_bg_kill",
    "Stop a background task by setting its `_BG_<name>_RUN` flag to FALSE. The dormant trigger remains parked until the program ends.",
    {
      name: z.string().describe("Task name as returned by kos_bg_start.")
    },
    async ({ name }, ctx) => {
      try {
        const r2 = await killBg(ctx.session, bgs, name);
        if (!r2.ok) {
          return {
            ok: false,
            error: {
              code: r2.send.timed_out ? "kos_timeout" : "no_prompt",
              message: "kOS did not return to prompt after kill injection",
              details: { removed_locally: r2.removed }
            }
          };
        }
        return { ok: true, name, removed: r2.removed };
      } catch (err) {
        if (err instanceof WatchValidationError) {
          return { ok: false, error: { code: err.code, message: err.message } };
        }
        throw err;
      }
    }
  );

  r.define(
    "kos_bg_kill_all",
    "Stop every background task. Same kerboscript caveat as kos_bg_kill. Returns ok=true even when a per-task kill failed; check `failures` for the names.",
    {},
    async (_input, ctx) => {
      const r2 = await killAllBg(ctx.session, bgs);
      return { ok: true as const, removed: r2.removed, failures: r2.failures };
    }
  );

  // ---------- kos_repl_* ----------

  r.define(
    "kos_repl_execute",
    "Send statements directly to the active CPU's interpreter. Unlike `kos_program_eval`, GLOBAL state survives between calls. Multi-line input is split on `\\n` and each line is sent + flushed individually via the completion sentinel; multi-line BLOCK statements (e.g. an open `IF { ... }` spanning physical lines) are NOT supported.",
    {
      stmt: z
        .string()
        .min(1)
        .describe("kerboscript statement(s). Each non-empty line is sent and the prompt is awaited before the next."),
      timeout_ms: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Wait timeout per line. Falls back to session.default_wait_timeout_ms.")
    },
    async ({ stmt, timeout_ms }, ctx) => {
      const r2 = await executeStatements(ctx.session, stmt, {
        timeoutMs: timeout_ms ?? undefined
      });
      if (!r2.ok) {
        return {
          ok: false,
          error: {
            code: r2.timed_out ? "exec_timeout" : "exec_failed",
            message: r2.timed_out ? "statement timed out before prompt" : "no prompt observed",
            details: {
              output: r2.output,
              steps: r2.steps.map((s) => ({ stmt: s.stmt, ok: s.result.ok }))
            }
          }
        };
      }
      return {
        ok: true,
        output: r2.output,
        steps: r2.steps.length
      };
    }
  );

  r.define(
    "kos_repl_set",
    "Send `SET <name> TO (<expr>).` and remember `name` so kos_repl_get_globals can list it.",
    {
      name: z.string().describe("Variable name `[a-zA-Z][a-zA-Z0-9_]{0,30}`."),
      expr: z.string().min(1).describe("kerboscript expression. Auto-wrapped in `(...)` for precedence safety.")
    },
    async ({ name, expr }, ctx) => {
      try {
        const r2 = await replSet(ctx.session, repl, name, expr);
        if (!r2.ok) {
          return {
            ok: false,
            error: {
              code: r2.timed_out ? "exec_timeout" : "exec_failed",
              message: r2.timed_out ? "SET statement timed out" : "no prompt observed",
              details: { output: r2.output }
            }
          };
        }
        return { ok: true, name: r2.name };
      } catch (err) {
        if (err instanceof WatchValidationError) {
          return { ok: false, error: { code: err.code, message: err.message } };
        }
        throw err;
      }
    }
  );

  r.define(
    "kos_repl_print",
    "PRINT a single name and return the displayed value. Equivalent to kos_program_eval(name) but limited to a bare identifier.",
    {
      name: z.string().describe("Variable name `[a-zA-Z][a-zA-Z0-9_]{0,30}`."),
      timeout_ms: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Wait timeout. Falls back to session.default_wait_timeout_ms.")
    },
    async ({ name, timeout_ms }, ctx) => {
      try {
        const r2 = await replPrint(ctx.session, name, {
          timeoutMs: timeout_ms ?? undefined
        });
        if (!r2.ok) {
          return {
            ok: false,
            error: {
              code: r2.timed_out ? "exec_timeout" : "exec_failed",
              message: r2.timed_out ? "PRINT timed out" : "no prompt observed",
              details: { raw: r2.raw }
            }
          };
        }
        return { ok: true, name, value: r2.value, raw: r2.raw };
      } catch (err) {
        if (err instanceof WatchValidationError) {
          return { ok: false, error: { code: err.code, message: err.message } };
        }
        throw err;
      }
    }
  );

  r.define(
    "kos_repl_get_globals",
    "List the variable names this MCP instance has touched via kos_repl_set. kOS exposes no introspection over the GLOBAL scope, so this is a hint set, NOT the authoritative list of every GLOBAL on the CPU.",
    {},
    () => {
      const names = repl.trackedNames();
      return {
        ok: true,
        tracked: names,
        count: names.length,
        note:
          "kOS does not let scripts enumerate GLOBALs; this list reflects only names set via kos_repl_set in this MCP process."
      };
    }
  );

  r.define(
    "kos_repl_reset",
    "Issue `REBOOT.` on the active CPU. WARNING: this restarts the kOS interpreter, killing every LOCK, GLOBAL, WHEN/ON trigger and the running program. Watch and bg registries on the MCP side are NOT cleared automatically; the dormant entries become orphans pointing at no-longer-existent kOS state. (Spec calls this `RESET.`; kOS uses `REBOOT.`.)",
    {
      timeout_ms: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Wait timeout for the reboot to settle. Defaults to 15000.")
    },
    async ({ timeout_ms }, ctx) => {
      const r2 = await replReset(ctx.session, repl, {
        timeoutMs: timeout_ms ?? undefined
      });
      if (!r2.ok) {
        return {
          ok: false,
          error: {
            code: r2.timed_out ? "exec_timeout" : "exec_failed",
            message: r2.timed_out ? "REBOOT did not return prompt" : "no prompt observed",
            details: { output: r2.output }
          }
        };
      }
      return {
        ok: true,
        warning:
          "REBOOT cleared every LOCK / GLOBAL / WHEN trigger and the running program; existing watch and bg registry entries are orphans."
      };
    }
  );
}
