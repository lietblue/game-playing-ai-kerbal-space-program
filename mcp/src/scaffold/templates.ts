import { z, type ZodRawShape } from "zod";

/**
 * Catalogue of bundled mission templates. Each template:
 *
 *  - has a stable `name` matching its filename in `src/scaffold/templates/`,
 *  - declares its parameters with a Zod shape so the agent gets validation
 *    + JSON-schema generation for free,
 *  - includes a one-line `description` and an optional `notes` string with
 *    operational caveats (e.g. "tested against kerbin atmosphere only").
 */
export interface TemplateSpec {
  name: string;
  description: string;
  notes: string;
  paramShape: ZodRawShape;
}

const launch: TemplateSpec = {
  name: "launch",
  description:
    "Gravity-turn ascent from the launchpad to a circular orbit at the requested altitude.",
  notes:
    "Designed for Kerbin-class atmospheres. Pitch profile is altitude-driven; tune `turn_start_alt` / `turn_end_alt` for non-standard rockets.",
  paramShape: {
    target_altitude_m: z
      .number()
      .positive()
      .default(80_000)
      .describe("Target circular altitude in meters."),
    target_heading_deg: z
      .number()
      .default(90)
      .describe("Compass heading for the ascent (90 = due east, prograde for Kerbin)."),
    turn_start_alt: z
      .number()
      .nonnegative()
      .default(1_000)
      .describe("Altitude (m) at which the gravity turn begins."),
    turn_end_alt: z
      .number()
      .positive()
      .default(45_000)
      .describe("Altitude (m) at which the rocket aims at the horizon (pitch=0)."),
    countdown_secs: z
      .number()
      .int()
      .nonnegative()
      .default(5)
      .describe("Pre-launch countdown in seconds.")
  }
};

const hohmannTransfer: TemplateSpec = {
  name: "hohmann_transfer",
  description:
    "Plan and execute a Hohmann transfer from the current circular orbit to a new circular altitude.",
  notes:
    "Assumes the source and target orbits are coplanar and (nearly) circular. Uses NEXTNODE-based execution.",
  paramShape: {
    target_altitude_m: z
      .number()
      .positive()
      .default(150_000)
      .describe("Target circular altitude (m). Computed against the current SOI body."),
    raise_first: z
      .boolean()
      .default(true)
      .describe("When true, raise apoapsis first then circularize at apoapsis. Set false to lower.")
  }
};

const suicideBurn: TemplateSpec = {
  name: "suicide_burn",
  description:
    "Powered descent on an atmosphere-less or thin-atmosphere body. Holds retrograde and starts a full-throttle burn at the last possible moment.",
  notes:
    "Uses a simple kinematic stopping-distance estimate; not safe for tight terrain. Prefer adding a margin via `safety_margin_m`.",
  paramShape: {
    final_altitude_m: z
      .number()
      .nonnegative()
      .default(50)
      .describe("Altitude AGL at which to release controls (touchdown buffer)."),
    safety_margin_m: z
      .number()
      .nonnegative()
      .default(100)
      .describe("Extra altitude added to the suicide-burn ignition trigger.")
  }
};

const docking: TemplateSpec = {
  name: "docking",
  description:
    "RCS-driven final-approach docking from inside ~50 m of the target docking port.",
  notes:
    "Requires SHIP:CONTROLPART to be a docking port and TARGET to be the destination port. Starts from inside ~50 m and approach speed of ~0.5 m/s.",
  paramShape: {
    approach_speed: z
      .number()
      .positive()
      .default(0.5)
      .describe("Closing rate in m/s along the dock axis."),
    final_distance_m: z
      .number()
      .positive()
      .default(0.2)
      .describe("Distance at which to declare docking complete and release controls.")
  }
};

const rendezvous: TemplateSpec = {
  name: "rendezvous",
  description:
    "Same-orbit phasing burn that brings SHIP into a coarse rendezvous (within ~500 m) of TARGET.",
  notes:
    "Assumes the orbits are already coplanar. Plane-change burns are NOT performed - run that maneuver separately first.",
  paramShape: {
    close_distance_m: z
      .number()
      .positive()
      .default(500)
      .describe("Maximum distance considered a rendezvous, in meters.")
  }
};

const scienceCollect: TemplateSpec = {
  name: "science_collect",
  description:
    "Run every science experiment on the active vessel and collect the data into the lowest-stack command pod or container.",
  notes:
    "Skips experiments whose part lacks DEPLOYABLE/RESETTABLE suffixes. Does not transmit; pair with a follow-up COMM script for that.",
  paramShape: {
    keep_data: z
      .boolean()
      .default(true)
      .describe("When true, leave the data in the source experiment after collection (useful for sample return).")
  }
};

const orbitalRecovery: TemplateSpec = {
  name: "orbital_recovery",
  description:
    "Plan and execute a deorbit burn that drops periapsis into the atmosphere, then waits for splashdown / touchdown.",
  notes:
    "Targets Kerbin atmosphere by default (70 km). Override for other bodies with `target_periapsis_m`.",
  paramShape: {
    target_periapsis_m: z
      .number()
      .default(35_000)
      .describe("Periapsis altitude (m) to aim for after the deorbit burn."),
    arm_chutes: z
      .boolean()
      .default(true)
      .describe("Stage the parachutes when below 5 km AGL.")
  }
};

const landerDescent: TemplateSpec = {
  name: "lander_descent",
  description:
    "Atmospheric-free powered descent for moons (Mun / Minmus) and small bodies. Uses a hover phase and a slow vertical-velocity bleed.",
  notes:
    "Targets a final touchdown rate of ~2 m/s. Tune `hover_alt` for terrain clearance.",
  paramShape: {
    hover_alt: z
      .number()
      .positive()
      .default(30)
      .describe("Hover altitude (m AGL) before final touchdown."),
    touchdown_speed: z
      .number()
      .positive()
      .default(2)
      .describe("Target descent rate at touchdown, in m/s.")
  }
};

export const TEMPLATES: ReadonlyArray<TemplateSpec> = [
  launch,
  hohmannTransfer,
  suicideBurn,
  docking,
  rendezvous,
  scienceCollect,
  orbitalRecovery,
  landerDescent
];

export const TEMPLATE_NAMES = TEMPLATES.map((t) => t.name);

export function getTemplate(name: string): TemplateSpec | undefined {
  return TEMPLATES.find((t) => t.name === name);
}

/**
 * Build the JSON-schema-ish description that gets surfaced via
 * `kos_scaffold_templates`. We intentionally do NOT call zod's full
 * `toJSONSchema()` because the API has churned across major releases - the
 * lightweight summary we emit here is sufficient for the agent to know
 * which keys exist, what type to send, and what default it can rely on.
 */
export function summarizeParams(spec: TemplateSpec): {
  param: string;
  type: string;
  required: boolean;
  default: unknown;
  description: string | null;
}[] {
  const out: ReturnType<typeof summarizeParams> = [];
  for (const [key, raw] of Object.entries(spec.paramShape)) {
    const schema = raw as z.ZodTypeAny;
    const description = (schema as unknown as { description?: string }).description ?? null;
    const defaultValue = extractDefault(schema);
    const required = defaultValue === undefined;
    out.push({
      param: key,
      type: detectType(schema),
      required,
      default: defaultValue ?? null,
      description
    });
  }
  return out;
}

/**
 * Identify a zod schema's primitive type by parsing a probe value through it.
 * This is robust across zod 3 / 4 because we never reach into private internals.
 */
function detectType(schema: z.ZodTypeAny): string {
  const inner = unwrap(schema);
  // Try probing with a value of each type in turn. The first one that
  // parses is our answer. We probe number first because numeric defaults
  // are the most common in mission templates.
  if (probe(inner, 1)) return "number";
  if (probe(inner, "")) return "string";
  if (probe(inner, true)) return "boolean";
  if (probe(inner, [])) return "array";
  if (probe(inner, {})) return "object";
  return "any";
}

function probe(schema: z.ZodTypeAny, value: unknown): boolean {
  try {
    const r = schema.safeParse(value);
    return r.success;
  } catch {
    return false;
  }
}

/**
 * Strip `.default()` and `.optional()` wrappers so we can probe the inner
 * type. We loop because chains like `.default(x).optional()` nest twice.
 */
function unwrap(schema: z.ZodTypeAny): z.ZodTypeAny {
  let cur: any = schema;
  for (let i = 0; i < 10; i++) {
    if (cur && typeof cur.unwrap === "function") {
      try {
        cur = cur.unwrap();
        continue;
      } catch {
        /* fall through */
      }
    }
    if (cur && cur._def && (cur._def.innerType || cur._def.schema)) {
      cur = cur._def.innerType ?? cur._def.schema;
      continue;
    }
    break;
  }
  return cur as z.ZodTypeAny;
}

function extractDefault(schema: z.ZodTypeAny): unknown {
  // zod 3 + zod 4 both expose .parse(undefined) returning the default for
  // schemas wrapped in .default(...). For non-default schemas this throws.
  try {
    return schema.parse(undefined);
  } catch {
    return undefined;
  }
}
