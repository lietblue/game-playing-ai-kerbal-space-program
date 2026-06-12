import { z } from "zod";

import { isSpecialKey, SPECIAL_KEYS } from "../telnet/keys.js";
import type { ToolContext, ToolRegistrar } from "../registrar.js";

/**
 * Register every `kos_session_*` tool. The handler bodies are line-for-line
 * the original implementations from server.ts; only the registration shape
 * changed (ctx-based, mutex hidden).
 */
export function registerSessionTools(r: ToolRegistrar, _ctx: ToolContext): void {
  r.define(
    "kos_session_list_cpus",
    "List the CPUs visible from the kOS welcome menu. Triggers a redraw on the first call so the menu is always fresh.",
    {
      refresh: z
        .boolean()
        .optional()
        .describe("When true, force a redraw of the welcome menu before parsing.")
    },
    async ({ refresh }, ctx) => {
      const cpus = await ctx.session.listCpus({ refresh: !!refresh });
      return { ok: true, cpus, count: cpus.length };
    }
  );

  r.define(
    "kos_session_connect",
    "Attach to a CPU by 1-based menu index, then wait for the kOS attach banner (kOS 1.5+ never emits a `kOS>` prompt; success is signalled by the boot banner ending in `Proceed.`).",
    {
      index: z
        .number()
        .int()
        .min(1)
        .describe("Menu index from kos_session_list_cpus (the bracketed number).")
    },
    async ({ index }, ctx) => {
      await ctx.session.connect(index);
      const state = ctx.session.getState();
      return {
        ok: true,
        attached_index: state.attached_index,
        attached_cpu: state.attached_cpu
      };
    }
  );

  r.define(
    "kos_session_detach",
    "Send Ctrl-D to leave the current CPU and return to the welcome menu.",
    {},
    async (_input, ctx) => {
      await ctx.session.detach();
      return { ok: true, mode: ctx.session.getState().mode };
    }
  );

  r.define(
    "kos_session_send_input",
    "Send literal text to the active CPU (or the menu). Optionally append ENTER. Does NOT wait for a prompt.",
    {
      text: z
        .string()
        .describe("Raw characters to send; use kos_session_send_keys for control codes."),
      with_enter: z
        .boolean()
        .optional()
        .describe("Append CR+LF after the text. Defaults to false.")
    },
    ({ text, with_enter }, ctx) => {
      ctx.session.sendInput(text, !!with_enter);
      return {
        ok: true,
        sent_bytes: Buffer.byteLength(text, "utf-8") + (with_enter ? 2 : 0)
      };
    }
  );

  r.define(
    "kos_session_send_keys",
    "Send one or more named special keys, in order. Useful for Ctrl-C / arrows / Home / End / etc.",
    {
      keys: z
        .array(z.string())
        .min(1)
        .describe(
          `Logical key names. Recognized: ${SPECIAL_KEYS.join(", ")}. Names are case-sensitive.`
        )
    },
    ({ keys }, ctx) => {
      const unknown = keys.filter((k) => !isSpecialKey(k));
      if (unknown.length > 0) {
        return {
          ok: false,
          error: {
            code: "invalid_key",
            message: `unknown key(s): ${unknown.join(", ")}`,
            details: { allowed: SPECIAL_KEYS }
          }
        };
      }
      ctx.session.sendKeys(keys.filter(isSpecialKey));
      return { ok: true, sent_count: keys.length };
    }
  );

  r.define(
    "kos_session_read_screen",
    "Return the current 80x24 (or configured) terminal frame plus cursor coords.",
    {},
    (_input, ctx) => {
      const screen = ctx.session.readScreen();
      return { ok: true, screen };
    }
  );

  r.define(
    "kos_session_read_history",
    "Return entries from the rolling history buffer, optionally filtered by timestamp / regex / size.",
    {
      since_ts: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe("Only return entries whose ts_ms is >= this value (ms since epoch)."),
      limit: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Cap the number of entries returned (most recent kept)."),
      grep: z
        .string()
        .optional()
        .describe("Case-insensitive regex; entries whose text does not match are skipped.")
    },
    ({ since_ts, limit, grep }, ctx) => {
      const entries = ctx.session.readHistory({
        sinceTs: since_ts ?? undefined,
        limit: limit ?? undefined,
        grep: grep ?? undefined
      });
      return { ok: true, entries, count: entries.length };
    }
  );

  r.define(
    "kos_session_clear_history",
    "Drop everything currently in the in-memory rolling history buffer.",
    {},
    (_input, ctx) => {
      ctx.session.clearHistory();
      return { ok: true };
    }
  );

  r.define(
    "kos_session_wait_for",
    "Block until a regex matches the screen text, or a timeout elapses.",
    {
      pattern: z
        .string()
        .describe(
          "JavaScript regex source (string only; flags are forced to multiline). Use (?i) at the front for case-insensitive."
        ),
      timeout_ms: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Wall-clock timeout. Defaults to session.default_wait_timeout_ms."),
      capture_groups: z
        .boolean()
        .optional()
        .describe("When true, returns the regex capture groups in `groups`.")
    },
    async ({ pattern, timeout_ms, capture_groups }, ctx) => {
      const result = await ctx.session.waitFor(pattern, {
        timeoutMs: timeout_ms ?? undefined,
        captureGroups: !!capture_groups
      });
      return { ok: true, ...result };
    }
  );

  r.define(
    "kos_session_interrupt",
    "Send Ctrl-C (telnet IP) to break the running kOS program. Same as send_keys with CTRL_C.",
    {},
    (_input, ctx) => {
      ctx.session.interrupt();
      return { ok: true };
    }
  );

  r.define(
    "kos_session_sync_state",
    "Look at the current screen and reconcile session.mode (menu vs attached) with what kOS is actually showing. Use this if connect() returned attach_timeout but you suspect attach actually succeeded - or after a manual Ctrl-D / detach you want to re-detect. Returns the corrected state.",
    {},
    (_input, ctx) => {
      const state = ctx.session.syncStateFromScreen();
      return { ok: true, state };
    }
  );
}
