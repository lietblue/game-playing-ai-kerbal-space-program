import { z } from "zod";

import type { ToolContext, ToolRegistrar } from "../registrar.js";
import type { ToolResult } from "../types.js";
import {
  deltaVBudget,
  listCrew,
  listEngines,
  listParts,
  listResources,
  massSummary,
  staging,
  tagLookup,
  type GroupBy,
  type PartsFilter
} from "./craft.js";
import {
  addNode,
  clearNodes,
  executeNode,
  listNodes,
  removeNode,
  EXECUTE_NODE_KOS_PATH
} from "./maneuver.js";
import {
  snapshotAll,
  snapshotAttitude,
  snapshotBody,
  snapshotFuel,
  snapshotOrbit,
  snapshotSurface,
  snapshotTarget,
  snapshotThermal,
  snapshotThrottle
} from "./snapshot.js";

/**
 * Register every `kos_craft_*`, `kos_maneuver_*` and `kos_snapshot_*` tool
 * against the shared registrar. Behaviour mirrors the rest of the
 * codebase: every handler returns a structured `ToolResult`, and any thrown
 * exception is caught by `createRegistrar` and surfaced as
 * `uncaught_exception`.
 */
export function registerInspectTools(r: ToolRegistrar, _ctx: ToolContext): void {
  registerCraftTools(r);
  registerManeuverTools(r);
  registerSnapshotTools(r);
}

// ---------------------------------------------------------------------------
// kos_craft_*
// ---------------------------------------------------------------------------

function registerCraftTools(r: ToolRegistrar): void {
  r.define(
    "kos_craft_parts",
    "List parts on the current vessel. Capped at 80 rows; pass a filter to narrow down. Optionally groups results by module/stage/tag on the MCP side.",
    {
      filter: z
        .object({
          module: z
            .string()
            .optional()
            .describe(
              "Only include parts that have this PartModule. Matches `Part:HASMODULE(name)`."
            ),
          tag: z
            .string()
            .optional()
            .describe("Only include parts whose nametag matches exactly (case-insensitive)."),
          name_pattern: z
            .string()
            .optional()
            .describe(
              "Only include parts whose internal `Part:NAME` matches this regex (kerboscript regex semantics)."
            )
        })
        .optional()
        .describe("Optional filters applied inside the kerboscript loop."),
      group_by: z
        .enum(["module", "stage", "tag"])
        .optional()
        .describe(
          "When set, the returned `groups` field contains parts bucketed by the chosen attribute."
        ),
      timeout_ms: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Override the default 8 s prompt timeout.")
    },
    async ({ filter, group_by, timeout_ms }, ctx) => {
      const f: PartsFilter = filter ?? {};
      const r2 = await listParts(ctx.session, f, group_by as GroupBy | undefined, timeout_ms);
      if (!r2.ok) return failure("parts_failed", "no prompt observed", { raw: r2.raw });
      return {
        ok: true as const,
        count: r2.count,
        parts: r2.parts,
        truncated: r2.truncated,
        ...(r2.groups ? { groups: r2.groups } : {})
      };
    }
  );

  r.define(
    "kos_craft_engines",
    "List engines (`LIST ENGINES IN _E`) and report thrust, ISPs, fuel flow, ignition / flameout / throttle-lock state.",
    {
      timeout_ms: z.number().int().positive().optional().describe("Override the default prompt timeout.")
    },
    async ({ timeout_ms }, ctx) => {
      const r2 = await listEngines(ctx.session, timeout_ms);
      if (!r2.ok) return failure("engines_failed", "no prompt observed", { raw: r2.raw });
      return { ok: true as const, count: r2.engines.length, engines: r2.engines };
    }
  );

  r.define(
    "kos_craft_resources",
    "Snapshot of `STAGE:RESOURCES` (current stage) and `SHIP:RESOURCES` (whole vessel).",
    {
      timeout_ms: z.number().int().positive().optional().describe("Override the default prompt timeout.")
    },
    async ({ timeout_ms }, ctx) => {
      const r2 = await listResources(ctx.session, timeout_ms);
      if (!r2.ok) return failure("resources_failed", "no prompt observed", { raw: r2.raw });
      return { ok: true as const, stage: r2.stage, total: r2.total };
    }
  );

  r.define(
    "kos_craft_staging",
    "Current stage number, total stage count, plus delta-V (current/vac/asl/duration) for every stage from current down to 0.",
    {
      timeout_ms: z.number().int().positive().optional().describe("Override the default prompt timeout.")
    },
    async ({ timeout_ms }, ctx) => {
      const r2 = await staging(ctx.session, timeout_ms);
      if (!r2.ok) return failure("staging_failed", "no prompt observed", { raw: r2.raw });
      return { ok: true as const, info: r2.info };
    }
  );

  r.define(
    "kos_craft_crew",
    "List `SHIP:CREW()` with name, trait, experience, gender, tourist flag.",
    {
      timeout_ms: z.number().int().positive().optional().describe("Override the default prompt timeout.")
    },
    async ({ timeout_ms }, ctx) => {
      const r2 = await listCrew(ctx.session, timeout_ms);
      if (!r2.ok) return failure("crew_failed", "no prompt observed", { raw: r2.raw });
      return { ok: true as const, count: r2.count, crew: r2.crew };
    }
  );

  r.define(
    "kos_craft_delta_v_budget",
    "Total ship delta-V plus per-stage delta-V and effective vacuum ISP (averaged across that stage's active engines).",
    {
      timeout_ms: z.number().int().positive().optional().describe("Override the default prompt timeout.")
    },
    async ({ timeout_ms }, ctx) => {
      const r2 = await deltaVBudget(ctx.session, timeout_ms);
      if (!r2.ok) return failure("delta_v_failed", "no prompt observed", { raw: r2.raw });
      return {
        ok: true as const,
        total: r2.total,
        current_stage: r2.current_stage,
        per_stage: r2.per_stage
      };
    }
  );

  r.define(
    "kos_craft_mass_summary",
    "Print SHIP:MASS / SHIP:DRYMASS / SHIP:WETMASS (in metric tonnes), with derived `fuel = mass - dry`.",
    {
      timeout_ms: z.number().int().positive().optional().describe("Override the default prompt timeout.")
    },
    async ({ timeout_ms }, ctx) => {
      const r2 = await massSummary(ctx.session, timeout_ms);
      if (!r2.ok) return failure("mass_summary_failed", "no prompt observed", { raw: r2.raw });
      return {
        ok: true as const,
        total: r2.total,
        dry: r2.dry,
        wet: r2.wet,
        fuel: r2.fuel
      };
    }
  );

  r.define(
    "kos_craft_tag_lookup",
    "Find every part whose nametag matches `tag` exactly. Returns `{exists, count, parts}`.",
    {
      tag: z.string().min(1).describe("Nametag to match (case-insensitive)."),
      timeout_ms: z.number().int().positive().optional().describe("Override the default prompt timeout.")
    },
    async ({ tag, timeout_ms }, ctx) => {
      const r2 = await tagLookup(ctx.session, tag, timeout_ms);
      if (!r2.ok) return failure("tag_lookup_failed", "no prompt observed", { raw: r2.raw });
      return { ok: true as const, exists: r2.exists, count: r2.count, parts: r2.parts };
    }
  );
}

// ---------------------------------------------------------------------------
// kos_maneuver_*
// ---------------------------------------------------------------------------

function registerManeuverTools(r: ToolRegistrar): void {
  r.define(
    "kos_maneuver_list",
    "List every node on the active vessel's flight plan (in chronological order).",
    {
      timeout_ms: z.number().int().positive().optional().describe("Override the default prompt timeout.")
    },
    async ({ timeout_ms }, ctx) => {
      const r2 = await listNodes(ctx.session, timeout_ms);
      if (!r2.ok) return failure("maneuver_list_failed", "no prompt observed", { raw: r2.raw });
      return { ok: true as const, count: r2.count, nodes: r2.nodes };
    }
  );

  r.define(
    "kos_maneuver_add",
    "Add a maneuver node via `ADD NODE(time, radial, normal, prograde)`. Provide either `eta` (seconds from now) or `time` (UT seconds).",
    {
      eta: z
        .number()
        .optional()
        .describe(
          "Seconds from now until the node should fire. Mutually exclusive with `time`."
        ),
      time: z
        .number()
        .optional()
        .describe(
          "Absolute UT (TIME:SECONDS) for the node. Mutually exclusive with `eta`."
        ),
      prograde: z.number().optional().describe("Prograde delta-V (m/s). Defaults to 0."),
      normal: z.number().optional().describe("Normal delta-V (m/s). Defaults to 0."),
      radial: z.number().optional().describe("Radial-out delta-V (m/s). Defaults to 0."),
      timeout_ms: z.number().int().positive().optional().describe("Override the default prompt timeout.")
    },
    async ({ eta, time, prograde, normal, radial, timeout_ms }, ctx) => {
      if (eta === undefined && time === undefined) {
        return failure("invalid_input", "either `eta` or `time` is required");
      }
      const r2 = await addNode(
        ctx.session,
        { eta, time, prograde, normal, radial },
        timeout_ms
      );
      if (!r2.ok) {
        return failure("maneuver_add_failed", r2.error ?? "no prompt observed", {
          raw: r2.raw
        });
      }
      return { ok: true as const, added: r2.added, count: r2.count };
    }
  );

  r.define(
    "kos_maneuver_remove",
    "Remove one node by index (0-based). Omitting `index` removes NEXTNODE.",
    {
      index: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe("0-based index into ALLNODES. Defaults to NEXTNODE when omitted."),
      timeout_ms: z.number().int().positive().optional().describe("Override the default prompt timeout.")
    },
    async ({ index, timeout_ms }, ctx) => {
      const r2 = await removeNode(ctx.session, index, timeout_ms);
      if (!r2.ok) return failure("maneuver_remove_failed", "no prompt observed", { raw: r2.raw });
      return { ok: true as const, removed: r2.removed, remaining: r2.remaining };
    }
  );

  r.define(
    "kos_maneuver_clear",
    "Remove every node from the flight plan with a portable `UNTIL NOT HASNODE { REMOVE NEXTNODE. }` loop.",
    {
      timeout_ms: z.number().int().positive().optional().describe("Override the default prompt timeout.")
    },
    async ({ timeout_ms }, ctx) => {
      const r2 = await clearNodes(ctx.session, timeout_ms);
      if (!r2.ok) return failure("maneuver_clear_failed", "no prompt observed", { raw: r2.raw });
      return { ok: true as const, removed: r2.removed };
    }
  );

  r.define(
    "kos_maneuver_execute",
    `Upload the standard execute-node template (\`${EXECUTE_NODE_KOS_PATH}\`) and RUN it detached. Poll completion via \`kos_session_wait_for "BURN_COMPLETE:"\`. The agent retains control of the session while the burn runs.`,
    {
      index: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe("0-based index into ALLNODES. Defaults to NEXTNODE (the next upcoming node)."),
      throttle_curve: z
        .enum(["constant", "adaptive"])
        .optional()
        .describe(
          "`constant` keeps the throttle at 1.0 until VDOT flips sign; `adaptive` ramps the throttle down as remaining dV approaches zero. Defaults to `adaptive`."
        ),
      timeout_ms: z.number().int().positive().optional().describe("Override the default prompt timeout.")
    },
    async ({ index, throttle_curve, timeout_ms }, ctx) => {
      const r2 = await executeNode(
        { session: ctx.session, archiveRoot: ctx.archiveRoot },
        index ?? -1,
        throttle_curve ?? "adaptive",
        timeout_ms
      );
      if (!r2.ok) {
        return failure("maneuver_execute_failed", r2.message ?? "execute did not start", {
          uploaded: r2.uploaded,
          template_path: r2.template_path,
          raw: r2.raw
        });
      }
      return {
        ok: true as const,
        started: r2.started,
        uploaded: r2.uploaded,
        template_path: r2.template_path,
        wait_for_token: "BURN_COMPLETE:"
      };
    }
  );
}

// ---------------------------------------------------------------------------
// kos_snapshot_*
// ---------------------------------------------------------------------------

function registerSnapshotTools(r: ToolRegistrar): void {
  r.define(
    "kos_snapshot_orbit",
    "Single-prompt snapshot of orbit: APOAPSIS, PERIAPSIS, SEMIMAJORAXIS, INCLINATION, ECCENTRICITY, PERIOD, BODY:NAME, ETA:APOAPSIS, ETA:PERIAPSIS.",
    {
      timeout_ms: z.number().int().positive().optional().describe("Override the default prompt timeout.")
    },
    async ({ timeout_ms }, ctx) => snapshotToResult(await snapshotOrbit(ctx.session, timeout_ms), "orbit")
  );

  r.define(
    "kos_snapshot_fuel",
    "Per-resource snapshot for LIQUIDFUEL, OXIDIZER, MONOPROPELLANT, ELECTRICCHARGE, SOLIDFUEL, XENONGAS. Returns ship-wide and current-stage amounts.",
    {
      timeout_ms: z.number().int().positive().optional().describe("Override the default prompt timeout.")
    },
    async ({ timeout_ms }, ctx) => snapshotToResult(await snapshotFuel(ctx.session, timeout_ms), "fuel")
  );

  r.define(
    "kos_snapshot_attitude",
    "Pitch / yaw / roll from SHIP:FACING, the up-vector, angle-of-attack, vertical/ground/airspeed, and current TWR.",
    {
      timeout_ms: z.number().int().positive().optional().describe("Override the default prompt timeout.")
    },
    async ({ timeout_ms }, ctx) =>
      snapshotToResult(await snapshotAttitude(ctx.session, timeout_ms), "attitude")
  );

  r.define(
    "kos_snapshot_thermal",
    "List the hottest parts (by current temperature / max temperature ratio). Defaults to the top 5.",
    {
      top_n: z
        .number()
        .int()
        .positive()
        .max(20)
        .optional()
        .describe("How many of the hottest parts to keep. Defaults to 5."),
      timeout_ms: z.number().int().positive().optional().describe("Override the default prompt timeout.")
    },
    async ({ top_n, timeout_ms }, ctx) =>
      snapshotToResult(await snapshotThermal(ctx.session, top_n ?? 5, timeout_ms), "thermal")
  );

  r.define(
    "kos_snapshot_throttle",
    "Throttle, steering string, wheel-steering, RCS, SAS, gear, brakes, lights.",
    {
      timeout_ms: z.number().int().positive().optional().describe("Override the default prompt timeout.")
    },
    async ({ timeout_ms }, ctx) =>
      snapshotToResult(await snapshotThrottle(ctx.session, timeout_ms), "throttle")
  );

  r.define(
    "kos_snapshot_target",
    "Target state. Returns `present:false` when nothing is targeted; otherwise distance, relative velocity, and ETA-to-closest-approach (negative if moving away).",
    {
      timeout_ms: z.number().int().positive().optional().describe("Override the default prompt timeout.")
    },
    async ({ timeout_ms }, ctx) => snapshotToResult(await snapshotTarget(ctx.session, timeout_ms), "target")
  );

  r.define(
    "kos_snapshot_surface",
    "Altitude, radar altitude, latitude, longitude, vertical/ground speed, and an approximate terrain slope.",
    {
      timeout_ms: z.number().int().positive().optional().describe("Override the default prompt timeout.")
    },
    async ({ timeout_ms }, ctx) =>
      snapshotToResult(await snapshotSurface(ctx.session, timeout_ms), "surface")
  );

  r.define(
    "kos_snapshot_body",
    "Body summary (radius, MU, atmosphere height, rotation period). When `name` is omitted, returns the SOI body.",
    {
      name: z
        .string()
        .optional()
        .describe("Body name (e.g. 'Mun', 'Kerbin'). Defaults to SHIP:BODY."),
      timeout_ms: z.number().int().positive().optional().describe("Override the default prompt timeout.")
    },
    async ({ name, timeout_ms }, ctx) =>
      snapshotToResult(await snapshotBody(ctx.session, name, timeout_ms), "body")
  );

  r.define(
    "kos_snapshot_all",
    "Convenience wrapper that runs every snapshot.* tool sequentially and returns one merged object. " +
      "Warning: this returns a relatively large payload; prefer the individual snapshots when you only need part of the picture.",
    {
      timeout_ms: z.number().int().positive().optional().describe("Override the default prompt timeout.")
    },
    async ({ timeout_ms }, ctx) => snapshotToResult(await snapshotAll(ctx.session, timeout_ms), "all")
  );
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function failure(code: string, message: string, details?: unknown): ToolResult {
  return { ok: false, error: { code, message, details } };
}

function snapshotToResult<T>(
  r: { ok: boolean; data: T | null; raw: string; error?: string },
  name: string
): ToolResult {
  if (!r.ok || r.data === null) {
    return failure(
      `snapshot_${name}_failed`,
      r.error ?? "snapshot did not produce a parseable line",
      { raw: r.raw }
    );
  }
  // The data field is a plain object; spread it so the wire payload is flat
  // (e.g. `{ok:true, apoapsis:..., periapsis:...}`) - matches the rest of
  // the codebase's response shape.
  return { ok: true as const, ...(r.data as Record<string, unknown>) };
}
