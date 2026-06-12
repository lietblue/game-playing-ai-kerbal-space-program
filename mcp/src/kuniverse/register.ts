import { z } from "zod";

import type { ToolContext, ToolRegistrar } from "../registrar.js";
import { kosEval, kosString } from "../lifecycle/runner.js";
import {
  buildCanRevertScript,
  buildQuickSaveListScript,
  buildRateListScript,
  buildTimewarpStatusScript,
  formatNumber,
  parseBoolean,
  parseCanRevert,
  parseQuickSaveList,
  parseRateList,
  parseTimewarpStatus,
  sendStatement,
  validateQuickSaveName
} from "./kuniverse_ops.js";
import { pickClosestRateIndex } from "./timewarp_ops.js";


/**
 * Register every `kos_kuniverse_*` and `kos_timewarp_*` tool. These are the
 * "fourth wall" tools that let an agent quicksave / quickload between
 * experiments and skip ahead with timewarp on long-haul missions.
 */
export function registerKuniverseTools(r: ToolRegistrar, _ctx: ToolContext): void {
  // ============================================================
  // kos_kuniverse_*
  // ============================================================

  r.define(
    "kos_kuniverse_quicksave",
    "Trigger KSP's quicksave. With `name`, calls QUICKSAVETO; otherwise QUICKSAVE. Refuses to act when KUNIVERSE:CANQUICKSAVE is false (e.g. quicksaves disabled in difficulty options, or the active scene does not support saving).",
    {
      name: z
        .string()
        .optional()
        .describe(
          "Optional save slot name. When omitted, KSP overwrites its default quicksave file. Names containing CR/LF/tab/quote/backslash are rejected because they would break the kerboscript string literal."
        ),
      timeout_ms: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Override the wait-for-prompt timeout. Defaults to 8000 ms (KSP can pause for I/O during the save).")
    },
    async ({ name, timeout_ms }, ctx) => {
      const can = await kosEval(ctx.session, "KUNIVERSE:CANQUICKSAVE");
      if (!can.ok) {
        return {
          ok: false,
          error: {
            code: "eval_failed",
            message: "could not query KUNIVERSE:CANQUICKSAVE",
            details: { raw: can.raw, timed_out: can.timed_out }
          }
        };
      }
      const allowed = parseBoolean(can.value);
      if (allowed !== true) {
        return {
          ok: false,
          error: {
            code: "quicksave_disabled",
            message:
              "KUNIVERSE:CANQUICKSAVE is false; quicksave is disabled in difficulty settings or unavailable in the current scene",
            details: { raw_value: can.value }
          }
        };
      }
      let stmt: string;
      if (name !== undefined) {
        try {
          validateQuickSaveName(name);
        } catch (err) {
          return {
            ok: false,
            error: { code: "invalid_name", message: (err as Error).message }
          };
        }
        stmt = `KUNIVERSE:QUICKSAVETO(${kosString(name)})`;
      } else {
        stmt = "KUNIVERSE:QUICKSAVE";
      }
      const r2 = await sendStatement(ctx.session, stmt, timeout_ms ?? 8_000);
      if (!r2.ok) {
        return {
          ok: false,
          error: {
            code: r2.timed_out ? "quicksave_timeout" : "quicksave_failed",
            message: r2.timed_out
              ? "quicksave did not return to the prompt within the timeout"
              : "no prompt observed after issuing quicksave",
            details: { raw: r2.output }
          }
        };
      }
      return { ok: true, name: name ?? null };
    }
  );

  r.define(
    "kos_kuniverse_quickload",
    "Trigger KSP's quickload (revert to a prior quicksave). With `name`, uses QUICKLOADFROM. WARNING: a successful load tears down the current scene; expect the telnet session to drop and the agent to need to reconnect / re-attach.",
    {
      name: z
        .string()
        .optional()
        .describe(
          "Optional save slot name. When omitted, loads the default quicksave. Same character restrictions as kos_kuniverse_quicksave."
        ),
      timeout_ms: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Override the wait-for-prompt timeout. Defaults to 8000 ms.")
    },
    async ({ name, timeout_ms }, ctx) => {
      let stmt: string;
      if (name !== undefined) {
        try {
          validateQuickSaveName(name);
        } catch (err) {
          return {
            ok: false,
            error: { code: "invalid_name", message: (err as Error).message }
          };
        }
        stmt = `KUNIVERSE:QUICKLOADFROM(${kosString(name)})`;
      } else {
        stmt = "KUNIVERSE:QUICKLOAD";
      }
      const r2 = await sendStatement(ctx.session, stmt, timeout_ms ?? 8_000);
      // A timeout here is *expected* on a successful load - the scene is
      // being torn down and the prompt may not return at all. We surface
      // both `prompt_returned` and `note` so agents can branch.
      return {
        ok: true,
        name: name ?? null,
        prompt_returned: r2.ok,
        note: r2.ok
          ? null
          : "no prompt observed within the timeout - this is normal during a successful quickload; reconnect via kos_session_list_cpus + connect"
      };
    }
  );

  r.define(
    "kos_kuniverse_quicksave_list",
    "Enumerate all quicksave files in the current game (KUNIVERSE:QUICKSAVELIST). Uses a delimited FOR loop instead of LIST:TOSTRING so parsing is robust across kOS versions.",
    {},
    async (_input, ctx) => {
      const r2 = await sendStatement(ctx.session, buildQuickSaveListScript(), 5_000);
      if (!r2.ok) {
        return {
          ok: false,
          error: {
            code: r2.timed_out ? "list_timeout" : "list_failed",
            message: "could not enumerate quicksave list",
            details: { raw: r2.output }
          }
        };
      }
      const names = parseQuickSaveList(r2.output);
      return { ok: true, names, count: names.length };
    }
  );

  r.define(
    "kos_kuniverse_pause",
    "Call KUNIVERSE:PAUSE() to bring up the in-game escape menu. ⚠ DESTRUCTIVE TO AGENT FLOW: kOS execution halts entirely while paused; the agent CANNOT issue further commands until a human clicks 'Resume' (Ctrl-C through kos_session_interrupt also works). Use sparingly.",
    {},
    async (_input, ctx) => {
      // The completion sentinel almost certainly will NOT come back until
      // a human resumes - that's the whole point of the call. We poll
      // briefly so we can report whether kOS happened to finish processing
      // (e.g. in cases where the pause request was rejected) but never
      // treat the timeout as failure.
      const wait = await ctx.session.runStatement("KUNIVERSE:PAUSE", { timeoutMs: 1_500 });
      return {
        ok: true,
        prompt_returned: wait.ok,
        warning: wait.ok
          ? null
          : "no completion observed within 1.5s - the game is paused; further tool calls will block until a human clicks Resume or you send Ctrl-C via kos_session_interrupt"
      };
    }
  );

  r.define(
    "kos_kuniverse_revert_to_launch",
    "Revert the active vessel to the launch pad / runway via KUNIVERSE:REVERTTOLAUNCH. Refuses when KUNIVERSE:CANREVERTTOLAUNCH is false (e.g. the revert window has expired or the vessel was loaded from a save). Like quickload, expect the telnet session to drop on success.",
    {},
    async (_input, ctx) => {
      const can = await kosEval(ctx.session, "KUNIVERSE:CANREVERTTOLAUNCH");
      if (!can.ok) {
        return {
          ok: false,
          error: {
            code: "eval_failed",
            message: "could not query KUNIVERSE:CANREVERTTOLAUNCH",
            details: { raw: can.raw, timed_out: can.timed_out }
          }
        };
      }
      if (parseBoolean(can.value) !== true) {
        return {
          ok: false,
          error: {
            code: "revert_unavailable",
            message:
              "KUNIVERSE:CANREVERTTOLAUNCH is false; the revert window has expired or this scene cannot revert to launch",
            details: { raw_value: can.value }
          }
        };
      }
      const wait = await ctx.session.runStatement("KUNIVERSE:REVERTTOLAUNCH()", { timeoutMs: 2_500 });
      return {
        ok: true,
        prompt_returned: wait.ok,
        note: "scene is reverting; expect the telnet session to drop and reconnect via kos_session_list_cpus"
      };
    }
  );

  r.define(
    "kos_kuniverse_revert_to_editor",
    "Revert to the editor (VAB or SPH per the vessel's origin) via KUNIVERSE:REVERTTOEDITOR. Refuses when KUNIVERSE:CANREVERTTOEDITOR is false (typically true after loading a saved game).",
    {},
    async (_input, ctx) => {
      const can = await kosEval(ctx.session, "KUNIVERSE:CANREVERTTOEDITOR");
      if (!can.ok) {
        return {
          ok: false,
          error: {
            code: "eval_failed",
            message: "could not query KUNIVERSE:CANREVERTTOEDITOR",
            details: { raw: can.raw, timed_out: can.timed_out }
          }
        };
      }
      if (parseBoolean(can.value) !== true) {
        return {
          ok: false,
          error: {
            code: "revert_unavailable",
            message:
              "KUNIVERSE:CANREVERTTOEDITOR is false; the vessel may have been loaded from a save and no longer remembers its editor",
            details: { raw_value: can.value }
          }
        };
      }
      const wait = await ctx.session.runStatement("KUNIVERSE:REVERTTOEDITOR()", { timeoutMs: 2_500 });
      return {
        ok: true,
        prompt_returned: wait.ok,
        note: "scene is reverting to editor; the telnet session will likely drop"
      };
    }
  );

  r.define(
    "kos_kuniverse_can_revert",
    "Snapshot CANREVERT, CANREVERTTOLAUNCH and CANREVERTTOEDITOR in a single round-trip. Use this before offering revert as an option to the user / planner.",
    {},
    async (_input, ctx) => {
      const r2 = await sendStatement(ctx.session, buildCanRevertScript(), 4_000);
      if (!r2.ok) {
        return {
          ok: false,
          error: {
            code: r2.timed_out ? "query_timeout" : "query_failed",
            message: "could not query revert capabilities",
            details: { raw: r2.output }
          }
        };
      }
      const parsed = parseCanRevert(r2.output);
      if (!parsed) {
        return {
          ok: false,
          error: {
            code: "parse_failed",
            message: "could not parse revert capability response",
            details: { raw: r2.output }
          }
        };
      }
      return { ok: true, ...parsed };
    }
  );

  r.define(
    "kos_kuniverse_active_vessel",
    "Return the name of the currently active vessel (KUNIVERSE:ACTIVEVESSEL:NAME).",
    {},
    async (_input, ctx) => {
      const r2 = await kosEval(ctx.session, "KUNIVERSE:ACTIVEVESSEL:NAME");
      if (!r2.ok) {
        return {
          ok: false,
          error: {
            code: r2.timed_out ? "eval_timeout" : "eval_failed",
            message: "could not read active vessel name",
            details: { raw: r2.raw }
          }
        };
      }
      return { ok: true, name: r2.value };
    }
  );

  r.define(
    "kos_kuniverse_force_set_active_vessel",
    "Switch the active vessel even when KSP would normally refuse (e.g. atmospheric flight, under acceleration). NOTE: KSP may treat the previous vessel as if it were re-entering the atmosphere, which can delete it. Prefer the safer non-force vessel switch via SET KUNIVERSE:ACTIVEVESSEL TO ... when conditions allow.",
    {
      vessel_name: z
        .string()
        .min(1)
        .describe("Exact name of the target vessel as listed by VESSEL(\"<name>\").")
    },
    async ({ vessel_name }, ctx) => {
      const stmt = `KUNIVERSE:FORCESETACTIVEVESSEL(VESSEL(${kosString(vessel_name)}))`;
      const r2 = await sendStatement(ctx.session, stmt, 5_000);
      if (!r2.ok) {
        return {
          ok: false,
          error: {
            code: r2.timed_out ? "switch_timeout" : "switch_failed",
            message: "could not force-switch active vessel",
            details: { raw: r2.output }
          }
        };
      }
      return { ok: true, vessel_name };
    }
  );

  r.define(
    "kos_kuniverse_debug_log",
    "Append a line to the Unity Player.log via KUNIVERSE:DEBUGLOG. Pairs naturally with `ksp_log_tail` for cross-stack tracing - drop a marker before/after a tricky operation and grep the log for it.",
    {
      message: z
        .string()
        .min(1)
        .describe(
          "Free-form text. CR/LF/quote/backslash are escaped per kerboscript rules so the message is preserved verbatim."
        )
    },
    async ({ message }, ctx) => {
      const stmt = `KUNIVERSE:DEBUGLOG(${kosString(message)})`;
      const r2 = await sendStatement(ctx.session, stmt, 4_000);
      if (!r2.ok) {
        return {
          ok: false,
          error: {
            code: r2.timed_out ? "log_timeout" : "log_failed",
            message: "could not write debug log",
            details: { raw: r2.output }
          }
        };
      }
      return { ok: true, bytes: Buffer.byteLength(message, "utf-8") };
    }
  );

  // ============================================================
  // kos_timewarp_*
  // ============================================================

  r.define(
    "kos_timewarp_set",
    "Set time warp by target rate. Reads RATELIST for the current MODE, picks the closest legal entry, and SETs WARP to its index. Returns both the requested rate and the actually applied rate so the agent can compensate for snap-to-list quantisation.",
    {
      rate: z
        .number()
        .positive()
        .describe(
          "Target multiplier (e.g. 100 for 100x). The closest legal value in the current mode's RATELIST is chosen; non-list values are quantised, just like the in-game UI."
        )
    },
    async ({ rate }, ctx) => {
      const list = await sendStatement(ctx.session, buildRateListScript("current"), 5_000);
      if (!list.ok) {
        return {
          ok: false,
          error: {
            code: list.timed_out ? "ratelist_timeout" : "ratelist_failed",
            message: "could not read RATELIST for the current MODE",
            details: { raw: list.output }
          }
        };
      }
      const rates = parseRateList(list.output);
      const pick = pickClosestRateIndex(rates, rate);
      if (!pick) {
        return {
          ok: false,
          error: {
            code: "empty_ratelist",
            message: "RATELIST returned no entries; cannot pick a warp index",
            details: { raw: list.output, parsed: rates }
          }
        };
      }
      const setR = await sendStatement(
        ctx.session,
        `SET KUNIVERSE:TIMEWARP:WARP TO ${pick.index}`,
        4_000
      );
      if (!setR.ok) {
        return {
          ok: false,
          error: {
            code: setR.timed_out ? "set_timeout" : "set_failed",
            message: "could not SET WARP",
            details: { raw: setR.output }
          }
        };
      }
      return {
        ok: true,
        requested_rate: rate,
        applied_index: pick.index,
        applied_rate: pick.rate,
        ratelist: rates
      };
    }
  );

  r.define(
    "kos_timewarp_set_index",
    "Set the WARP integer index directly (0,1,2,...). Use this when you already know the index you want; the corresponding multiplier depends on MODE and RATELIST.",
    {
      index: z
        .number()
        .int()
        .nonnegative()
        .describe("Index into the current MODE's RATELIST. 0 means 1x (no warp).")
    },
    async ({ index }, ctx) => {
      const r2 = await sendStatement(
        ctx.session,
        `SET KUNIVERSE:TIMEWARP:WARP TO ${index}`,
        4_000
      );
      if (!r2.ok) {
        return {
          ok: false,
          error: {
            code: r2.timed_out ? "set_timeout" : "set_failed",
            message: "could not SET WARP",
            details: { raw: r2.output }
          }
        };
      }
      return { ok: true, applied_index: index };
    }
  );

  r.define(
    "kos_timewarp_warp_to",
    "WARPTO a universal timestamp. Pass an absolute UT in seconds (compute from TIME:SECONDS via kos_timewarp_status if you only have a delta). Optionally switches MODE first.",
    {
      time_seconds: z
        .number()
        .describe(
          "Absolute UT in seconds (TIME:SECONDS units). For 'warp ahead by N', call kos_timewarp_status, add N to current_time, and pass the sum here."
        ),
      mode: z
        .enum(["physics", "rails"])
        .optional()
        .describe("Optionally set MODE before warping. Defaults to leaving the current MODE in place.")
    },
    async ({ time_seconds, mode }, ctx) => {
      if (mode) {
        const m = await sendStatement(
          ctx.session,
          `SET KUNIVERSE:TIMEWARP:MODE TO "${mode.toUpperCase()}"`,
          3_000
        );
        if (!m.ok) {
          return {
            ok: false,
            error: {
              code: m.timed_out ? "mode_timeout" : "mode_failed",
              message: "could not set MODE before warping",
              details: { raw: m.output }
            }
          };
        }
      }
      const stmt = `KUNIVERSE:TIMEWARP:WARPTO(${formatNumber(time_seconds)})`;
      const r2 = await sendStatement(ctx.session, stmt, 5_000);
      if (!r2.ok) {
        return {
          ok: false,
          error: {
            code: r2.timed_out ? "warp_timeout" : "warp_failed",
            message: "could not initiate WARPTO",
            details: { raw: r2.output }
          }
        };
      }
      return { ok: true, target_time: time_seconds, mode: mode ?? null };
    }
  );

  r.define(
    "kos_timewarp_cancel",
    "Cancel any active warp - both WARPTO and manual rate changes (KUNIVERSE:TIMEWARP:CANCELWARP).",
    {},
    async (_input, ctx) => {
      const r2 = await sendStatement(ctx.session, "KUNIVERSE:TIMEWARP:CANCELWARP", 3_000);
      if (!r2.ok) {
        return {
          ok: false,
          error: {
            code: r2.timed_out ? "cancel_timeout" : "cancel_failed",
            message: "could not cancel warp",
            details: { raw: r2.output }
          }
        };
      }
      return { ok: true };
    }
  );

  r.define(
    "kos_timewarp_status",
    "Snapshot of TIMEWARP state in one round-trip: rate (current effective multiplier), warp_index, mode, is_settled (true once the live rate has caught up with the commanded one), and current_time (TIME:SECONDS).",
    {},
    async (_input, ctx) => {
      const r2 = await sendStatement(ctx.session, buildTimewarpStatusScript(), 4_000);
      if (!r2.ok) {
        return {
          ok: false,
          error: {
            code: r2.timed_out ? "status_timeout" : "status_failed",
            message: "could not read timewarp status",
            details: { raw: r2.output }
          }
        };
      }
      const parsed = parseTimewarpStatus(r2.output);
      if (!parsed) {
        return {
          ok: false,
          error: {
            code: "parse_failed",
            message: "could not parse timewarp status response",
            details: { raw: r2.output }
          }
        };
      }
      return { ok: true, ...parsed };
    }
  );

  r.define(
    "kos_timewarp_mode",
    "Set TIMEWARP:MODE to PHYSICS or RAILS. PHYSICS warp keeps the simulation running and is required during atmospheric flight or under thrust; RAILS warp is the fast on-rails warp used between burns.",
    {
      mode: z
        .enum(["physics", "rails"])
        .describe("'physics' for atmospheric / under-thrust scenarios, 'rails' for on-rails warp.")
    },
    async ({ mode }, ctx) => {
      const stmt = `SET KUNIVERSE:TIMEWARP:MODE TO "${mode.toUpperCase()}"`;
      const r2 = await sendStatement(ctx.session, stmt, 3_000);
      if (!r2.ok) {
        return {
          ok: false,
          error: {
            code: r2.timed_out ? "mode_timeout" : "mode_failed",
            message: "could not set MODE",
            details: { raw: r2.output }
          }
        };
      }
      return { ok: true, mode: mode.toUpperCase() };
    }
  );

  r.define(
    "kos_timewarp_wait_until_settled",
    "Poll KUNIVERSE:TIMEWARP:ISSETTLED until true or the timeout elapses. Use after kos_timewarp_set / set_index / warp_to so subsequent reads reflect the final rate rather than the in-progress ramp.",
    {
      timeout_ms: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Wall-clock timeout. Defaults to 30000 ms (typical RAILS ramp from 1x to 100000x takes a few seconds)."),
      poll_ms: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Poll interval between ISSETTLED checks. Defaults to 500 ms.")
    },
    async ({ timeout_ms, poll_ms }, ctx) => {
      const start = Date.now();
      const totalTimeout = timeout_ms ?? 30_000;
      const deadline = start + totalTimeout;
      const pollMs = poll_ms ?? 500;
      let lastValue = "";
      while (Date.now() < deadline) {
        const r2 = await kosEval(ctx.session, "KUNIVERSE:TIMEWARP:ISSETTLED", {
          timeoutMs: 4_000
        });
        if (!r2.ok) {
          return {
            ok: false,
            error: {
              code: r2.timed_out ? "poll_timeout" : "poll_failed",
              message: "could not poll ISSETTLED",
              details: { raw: r2.raw, last_value: lastValue }
            }
          };
        }
        lastValue = r2.value;
        if (parseBoolean(r2.value) === true) {
          return { ok: true, settled: true, elapsed_ms: Date.now() - start };
        }
        await sleep(pollMs);
      }
      return {
        ok: true,
        settled: false,
        timed_out: true,
        last_value: lastValue,
        elapsed_ms: Date.now() - start
      };
    }
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
