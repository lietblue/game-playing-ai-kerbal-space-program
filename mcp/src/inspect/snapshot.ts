import type { KosSession } from "../telnet/session.js";
import { kosString } from "../lifecycle/runner.js";
import { extractTaggedLine, extractTaggedLines, runStatement, splitFields, toBool, toNumber } from "./util.js";

/**
 * Compact one-shot telemetry snapshots for `kos_snapshot_*`.
 *
 * Each snapshot tool emits ONE PRINT line with all fields joined by `||`,
 * prefixed by a unique tag. The MCP-side parser splits the line and feeds
 * the values back as a typed object.
 *
 * For groups that may not exist (target lock, atmosphere) we use a guarded
 * `IF ... ELSE` so the snapshot still completes - the consumer learns the
 * absence from a `present:false` field.
 *
 * Tag scheme:
 *   `::SN_ORBIT::`     - orbit summary
 *   `::SN_FUEL::`      - per-resource ship + stage amounts
 *   `::SN_ATT::`       - attitude (pitch/yaw/roll), AOA, TWR
 *   `::SN_THERM::`     - per-part max-temp/temperature for hottest 5
 *   `::SN_THROT::`     - throttle / SAS / RCS / gear / brakes / lights
 *   `::SN_TGT::`       - target distance / relative velocity
 *   `::SN_TGT_NONE::`
 *   `::SN_SURF::`      - altitude / radar / lat / lng / vsp / gsp / slope
 *   `::SN_BODY::`      - body radius / mu / atm height / rotation period
 */

const ORBIT_TAG = "::SN_ORBIT::";
const FUEL_TAG = "::SN_FUEL::";
const ATTITUDE_TAG = "::SN_ATT::";
const THERMAL_TAG = "::SN_THERM::";
const THROTTLE_TAG = "::SN_THROT::";
const TARGET_TAG = "::SN_TGT::";
const TARGET_NONE_TAG = "::SN_TGT_NONE::";
const SURFACE_TAG = "::SN_SURF::";
const BODY_TAG = "::SN_BODY::";

const DEFAULT_TIMEOUT_MS = 6_000;

/**
 * Resources sampled by `snapshot.fuel`. Each must exist on stock KSP; for
 * mods like RealFuels the script will print 0 / capacity 0 because kOS
 * returns "false" / 0 for unknown resources rather than raising.
 */
const FUEL_RESOURCES = [
  "LIQUIDFUEL",
  "OXIDIZER",
  "MONOPROPELLANT",
  "ELECTRICCHARGE",
  "SOLIDFUEL",
  "XENONGAS"
] as const;
export type FuelResource = (typeof FUEL_RESOURCES)[number];

export interface OrbitSnapshot {
  apoapsis: number | null;
  periapsis: number | null;
  semimajor_axis: number | null;
  inclination: number | null;
  eccentricity: number | null;
  period: number | null;
  body: string;
  eta_apoapsis: number | null;
  eta_periapsis: number | null;
}

export interface SnapshotResult<T> {
  ok: boolean;
  data: T | null;
  raw: string;
  error?: string;
}

/**
 * Build a generic "PRINT tag + a + || + b ..." statement, terminated with a
 * period. Used for the simple snapshots (everything except `target`,
 * `thermal`, `fuel`, `body` which need a small loop or an IF guard).
 */
function buildSinglePrint(tag: string, exprs: ReadonlyArray<string>): string {
  const wrapped = exprs.map((e) => `(${e}):TOSTRING`);
  return `PRINT "${tag}" + ${wrapped.join(' + "||" + ')}.`;
}

export async function snapshotOrbit(
  session: KosSession,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<SnapshotResult<OrbitSnapshot>> {
  const stmt = buildSinglePrint(ORBIT_TAG, [
    "SHIP:ORBIT:APOAPSIS",
    "SHIP:ORBIT:PERIAPSIS",
    "SHIP:ORBIT:SEMIMAJORAXIS",
    "SHIP:ORBIT:INCLINATION",
    "SHIP:ORBIT:ECCENTRICITY",
    "SHIP:ORBIT:PERIOD",
    "SHIP:ORBIT:BODY:NAME",
    "ETA:APOAPSIS",
    "ETA:PERIAPSIS"
  ]);
  const r = await runStatement(session, stmt, timeoutMs);
  return wrapSingle(r.ok, r.output, ORBIT_TAG, parseOrbitFields);
}

export function parseOrbitFields(fields: string[]): OrbitSnapshot {
  return {
    apoapsis: toNumber(fields[0]),
    periapsis: toNumber(fields[1]),
    semimajor_axis: toNumber(fields[2]),
    inclination: toNumber(fields[3]),
    eccentricity: toNumber(fields[4]),
    period: toNumber(fields[5]),
    body: fields[6] ?? "",
    eta_apoapsis: toNumber(fields[7]),
    eta_periapsis: toNumber(fields[8])
  };
}

export interface FuelEntry {
  name: FuelResource | string;
  ship_amount: number | null;
  ship_capacity: number | null;
  stage_amount: number | null;
  stage_capacity: number | null;
}

export interface FuelSnapshot {
  resources: FuelEntry[];
}

export async function snapshotFuel(
  session: KosSession,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<SnapshotResult<FuelSnapshot>> {
  const tokens: string[] = [];
  for (const name of FUEL_RESOURCES) {
    // SHIP:RESOURCE("X") doesn't exist - the standard idiom is the bound
    // variable `LIQUIDFUEL` etc, which sums over all parts. STAGE:RESOURCES
    // gives per-stage. We loop the resources Lex on the kerboscript side
    // for stage and use the bound name for total.
    tokens.push(name);
  }
  // Loop: for each requested resource, find its stage entry (or 0/0).
  const stmt = [
    "LOCAL _OUT IS \"\". ",
    `LOCAL _NAMES IS LIST(${tokens.map((n) => `"${n}"`).join(",")}). `,
    "LOCAL _SHIP IS LEXICON(). LOCAL _STAGE IS LEXICON(). ",
    'FOR _R IN SHIP:RESOURCES { SET _SHIP[_R:NAME:TOUPPER] TO LIST(_R:AMOUNT, _R:CAPACITY). } ',
    'FOR _R IN STAGE:RESOURCES { SET _STAGE[_R:NAME:TOUPPER] TO LIST(_R:AMOUNT, _R:CAPACITY). } ',
    "FOR _N IN _NAMES { ",
    "LOCAL _SA IS 0. LOCAL _SC IS 0. LOCAL _TA IS 0. LOCAL _TC IS 0. ",
    "IF _SHIP:HASKEY(_N) { SET _TA TO _SHIP[_N][0]. SET _TC TO _SHIP[_N][1]. } ",
    "IF _STAGE:HASKEY(_N) { SET _SA TO _STAGE[_N][0]. SET _SC TO _STAGE[_N][1]. } ",
    `PRINT "${FUEL_TAG}" + _N + "||" + (_TA):TOSTRING + "||" + (_TC):TOSTRING + "||" + (_SA):TOSTRING + "||" + (_SC):TOSTRING. `,
    "}"
  ].join("");
  const r = await runStatement(session, stmt, timeoutMs);
  const entries: FuelEntry[] = [];
  for (const line of extractTaggedLines(r.output, FUEL_TAG)) {
    const f = splitFields(line);
    if (!f[0]) continue;
    entries.push({
      name: f[0] ?? "",
      ship_amount: toNumber(f[1]),
      ship_capacity: toNumber(f[2]),
      stage_amount: toNumber(f[3]),
      stage_capacity: toNumber(f[4])
    });
  }
  return {
    ok: r.ok,
    data: r.ok ? { resources: entries } : null,
    raw: r.output,
    error: r.ok ? undefined : "no prompt observed"
  };
}

export interface AttitudeSnapshot {
  pitch: number | null;
  yaw: number | null;
  roll: number | null;
  /** Vector pointing "up" relative to the local body. */
  up: { x: number | null; y: number | null; z: number | null };
  /** Angle of attack (deg). 180 if velocity vector is undefined. */
  alpha: number | null;
  airspeed: number | null;
  vertical_speed: number | null;
  ground_speed: number | null;
  /** Thrust-to-weight ratio at current pressure / acceleration. */
  twr: number | null;
}

export async function snapshotAttitude(
  session: KosSession,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<SnapshotResult<AttitudeSnapshot>> {
  // ALPHA: angle between facing vector and surface velocity vector.
  // TWR:   AVAILABLETHRUST / (MASS * gravity-at-altitude). Gravity is
  //        BODY:MU / (BODY:RADIUS + ALTITUDE)^2.
  const stmt = [
    "LOCAL _G IS SHIP:BODY:MU / (SHIP:BODY:RADIUS + SHIP:ALTITUDE)^2. ",
    "LOCAL _W IS SHIP:MASS * _G. LOCAL _TWR IS 0. ",
    "IF _W > 0 { SET _TWR TO SHIP:AVAILABLETHRUST / _W. } ",
    "LOCAL _SV IS SHIP:VELOCITY:SURFACE. LOCAL _ALPHA IS 0. ",
    "IF _SV:MAG > 0.01 { SET _ALPHA TO VANG(SHIP:FACING:VECTOR, _SV). } ",
    `PRINT "${ATTITUDE_TAG}" + (SHIP:FACING:PITCH):TOSTRING + "||" + `,
    "(SHIP:FACING:YAW):TOSTRING + \"||\" + (SHIP:FACING:ROLL):TOSTRING + \"||\" + ",
    "(SHIP:UP:VECTOR:X):TOSTRING + \"||\" + (SHIP:UP:VECTOR:Y):TOSTRING + \"||\" + (SHIP:UP:VECTOR:Z):TOSTRING + \"||\" + ",
    "(_ALPHA):TOSTRING + \"||\" + (SHIP:AIRSPEED):TOSTRING + \"||\" + ",
    "(SHIP:VERTICALSPEED):TOSTRING + \"||\" + (SHIP:GROUNDSPEED):TOSTRING + \"||\" + ",
    "(_TWR):TOSTRING."
  ].join("");
  const r = await runStatement(session, stmt, timeoutMs);
  return wrapSingle(r.ok, r.output, ATTITUDE_TAG, parseAttitudeFields);
}

export function parseAttitudeFields(f: string[]): AttitudeSnapshot {
  return {
    pitch: toNumber(f[0]),
    yaw: toNumber(f[1]),
    roll: toNumber(f[2]),
    up: { x: toNumber(f[3]), y: toNumber(f[4]), z: toNumber(f[5]) },
    alpha: toNumber(f[6]),
    airspeed: toNumber(f[7]),
    vertical_speed: toNumber(f[8]),
    ground_speed: toNumber(f[9]),
    twr: toNumber(f[10])
  };
}

export interface ThermalEntry {
  name: string;
  tag: string;
  temperature: number | null;
  max_temperature: number | null;
  ratio: number | null;
}

export interface ThermalSnapshot {
  /** Hottest part (ratio = T / max_T). */
  hottest: ThermalEntry | null;
  /** Up to 5 hottest parts, descending. */
  top: ThermalEntry[];
}

export async function snapshotThermal(
  session: KosSession,
  topN: number = 5,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<SnapshotResult<ThermalSnapshot>> {
  // We can't sort on the kerboscript side cheaply. Print every part with
  // a non-zero MAXTEMP and sort on the MCP side. Capped at the same 80
  // we use for `craft.parts` to fit in the screen buffer.
  const stmt = [
    "LOCAL _C IS 0. ",
    "FOR _P IN SHIP:PARTS { ",
    "IF _P:MAXTEMP > 0 AND _C < 80 { ",
    "SET _C TO _C + 1. ",
    `PRINT "${THERMAL_TAG}" + _P:NAME + "||" + _P:TAG + "||" + `,
    "(_P:TEMPERATURE):TOSTRING + \"||\" + (_P:MAXTEMP):TOSTRING. ",
    "} }"
  ].join("");
  const r = await runStatement(session, stmt, timeoutMs);
  const entries = parseThermalEntries(r.output);
  entries.sort((a, b) => (b.ratio ?? 0) - (a.ratio ?? 0));
  const top = entries.slice(0, topN);
  return {
    ok: r.ok,
    data: r.ok ? { hottest: top[0] ?? null, top } : null,
    raw: r.output,
    error: r.ok ? undefined : "no prompt observed"
  };
}

export function parseThermalEntries(text: string): ThermalEntry[] {
  const out: ThermalEntry[] = [];
  for (const line of extractTaggedLines(text, THERMAL_TAG)) {
    const f = splitFields(line);
    if (!f[0]) continue;
    const t = toNumber(f[2]);
    const mt = toNumber(f[3]);
    const ratio = t !== null && mt !== null && mt > 0 ? t / mt : null;
    out.push({
      name: f[0] ?? "",
      tag: f[1] ?? "",
      temperature: t,
      max_temperature: mt,
      ratio
    });
  }
  return out;
}

export interface ThrottleSnapshot {
  throttle: number | null;
  steering: string;
  wheel_steering: string;
  rcs: boolean | null;
  sas: boolean | null;
  gear: boolean | null;
  brakes: boolean | null;
  lights: boolean | null;
}

export async function snapshotThrottle(
  session: KosSession,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<SnapshotResult<ThrottleSnapshot>> {
  // STEERING / WHEELSTEERING are direction objects and may print as long
  // tuples like `R(45,90,0)`. We coerce them to TOSTRING so the screen
  // length stays bounded.
  const stmt = buildSinglePrint(THROTTLE_TAG, [
    "THROTTLE",
    "STEERING",
    "WHEELSTEERING",
    "RCS",
    "SAS",
    "GEAR",
    "BRAKES",
    "LIGHTS"
  ]);
  const r = await runStatement(session, stmt, timeoutMs);
  return wrapSingle(r.ok, r.output, THROTTLE_TAG, parseThrottleFields);
}

export function parseThrottleFields(f: string[]): ThrottleSnapshot {
  return {
    throttle: toNumber(f[0]),
    steering: f[1] ?? "",
    wheel_steering: f[2] ?? "",
    rcs: toBool(f[3]),
    sas: toBool(f[4]),
    gear: toBool(f[5]),
    brakes: toBool(f[6]),
    lights: toBool(f[7])
  };
}

export interface TargetSnapshot {
  present: boolean;
  name: string;
  type: string;
  distance: number | null;
  relative_velocity: number | null;
  eta_closest_approach: number | null;
}

export async function snapshotTarget(
  session: KosSession,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<SnapshotResult<TargetSnapshot>> {
  // Closest-approach time is *not* exposed as a builtin in stock kOS - we
  // approximate via |dPos|/|dVel| while heading toward the target. When
  // moving away, we set the value to -1 so the caller can detect.
  const stmt = [
    `IF NOT HASTARGET { PRINT "${TARGET_NONE_TAG}". } ELSE { `,
    "LOCAL _D IS (TARGET:POSITION - SHIP:POSITION):MAG. ",
    "LOCAL _V IS TARGET:VELOCITY:ORBIT - SHIP:VELOCITY:ORBIT. ",
    "LOCAL _RV IS _V:MAG. LOCAL _ECA IS -1. ",
    "IF _RV > 0.01 { ",
    "LOCAL _DOT IS VDOT(TARGET:POSITION - SHIP:POSITION, _V). ",
    "IF _DOT < 0 { SET _ECA TO -_DOT / (_RV*_RV). } ",
    "} ",
    `PRINT "${TARGET_TAG}" + TARGET:NAME + "||" + TARGET:TYPE + "||" + `,
    "(_D):TOSTRING + \"||\" + (_RV):TOSTRING + \"||\" + (_ECA):TOSTRING. ",
    "}"
  ].join("");
  const r = await runStatement(session, stmt, timeoutMs);
  const noneSeen = extractTaggedLines(r.output, TARGET_NONE_TAG).length > 0;
  if (noneSeen) {
    return {
      ok: r.ok,
      data: {
        present: false,
        name: "",
        type: "",
        distance: null,
        relative_velocity: null,
        eta_closest_approach: null
      },
      raw: r.output
    };
  }
  return wrapSingle(r.ok, r.output, TARGET_TAG, (f) => ({
    present: true,
    name: f[0] ?? "",
    type: f[1] ?? "",
    distance: toNumber(f[2]),
    relative_velocity: toNumber(f[3]),
    eta_closest_approach: toNumber(f[4])
  }));
}

export interface SurfaceSnapshot {
  altitude: number | null;
  alt_radar: number | null;
  latitude: number | null;
  longitude: number | null;
  vertical_speed: number | null;
  ground_speed: number | null;
  /** Local terrain slope (deg). Best-effort; null if we can't compute. */
  slope: number | null;
}

export async function snapshotSurface(
  session: KosSession,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<SnapshotResult<SurfaceSnapshot>> {
  // SLOPE: angle between SHIP:UP:VECTOR and the upward terrain normal at
  // the ship's geoposition. Stock kOS exposes GEOPOSITION:TERRAINHEIGHT
  // which gives terrain altitude; we don't have a direct normal so we
  // approximate slope as 0 when the terrain doesn't change in a tiny
  // sample neighbourhood. Sufficient for "are we landed on a slope?"
  // questions.
  const stmt = [
    "LOCAL _GP IS SHIP:GEOPOSITION. ",
    "LOCAL _SLOPE IS 0. ",
    "LOCAL _STEP IS 0.0005. ",
    "LOCAL _BASE IS _GP:TERRAINHEIGHT. ",
    "LOCAL _DLAT IS LATLNG(_GP:LAT + _STEP, _GP:LNG):TERRAINHEIGHT - _BASE. ",
    "LOCAL _DLNG IS LATLNG(_GP:LAT, _GP:LNG + _STEP):TERRAINHEIGHT - _BASE. ",
    "LOCAL _DIST IS _STEP * (CONSTANT:PI / 180) * SHIP:BODY:RADIUS. ",
    "IF _DIST > 0 { SET _SLOPE TO ARCTAN(SQRT(_DLAT*_DLAT + _DLNG*_DLNG) / _DIST). } ",
    `PRINT "${SURFACE_TAG}" + (SHIP:ALTITUDE):TOSTRING + "||" + `,
    "(ALT:RADAR):TOSTRING + \"||\" + (_GP:LAT):TOSTRING + \"||\" + (_GP:LNG):TOSTRING + \"||\" + ",
    "(SHIP:VERTICALSPEED):TOSTRING + \"||\" + (SHIP:GROUNDSPEED):TOSTRING + \"||\" + ",
    "(_SLOPE):TOSTRING."
  ].join("");
  const r = await runStatement(session, stmt, timeoutMs);
  return wrapSingle(r.ok, r.output, SURFACE_TAG, (f) => ({
    altitude: toNumber(f[0]),
    alt_radar: toNumber(f[1]),
    latitude: toNumber(f[2]),
    longitude: toNumber(f[3]),
    vertical_speed: toNumber(f[4]),
    ground_speed: toNumber(f[5]),
    slope: toNumber(f[6])
  }));
}

export interface BodySnapshot {
  name: string;
  radius: number | null;
  mu: number | null;
  /** Atmosphere ceiling in m. 0 if no atmosphere. */
  atm_height: number | null;
  /** True if the body has any atmosphere at all. */
  has_atmosphere: boolean | null;
  rotation_period: number | null;
}

export async function snapshotBody(
  session: KosSession,
  name?: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<SnapshotResult<BodySnapshot>> {
  // BODY(name) returns a Body. If unset, default to SHIP:BODY.
  const bodyExpr = name ? `BODY(${kosString(name)})` : "SHIP:BODY";
  const stmt = [
    `LOCAL _B IS ${bodyExpr}. `,
    "LOCAL _AH IS 0. LOCAL _HA IS FALSE. ",
    "IF _B:ATM:EXISTS { SET _AH TO _B:ATM:HEIGHT. SET _HA TO TRUE. } ",
    `PRINT "${BODY_TAG}" + _B:NAME + "||" + `,
    "(_B:RADIUS):TOSTRING + \"||\" + (_B:MU):TOSTRING + \"||\" + ",
    "(_AH):TOSTRING + \"||\" + (_HA):TOSTRING + \"||\" + (_B:ROTATIONPERIOD):TOSTRING."
  ].join("");
  const r = await runStatement(session, stmt, timeoutMs);
  return wrapSingle(r.ok, r.output, BODY_TAG, (f) => ({
    name: f[0] ?? "",
    radius: toNumber(f[1]),
    mu: toNumber(f[2]),
    atm_height: toNumber(f[3]),
    has_atmosphere: toBool(f[4]),
    rotation_period: toNumber(f[5])
  }));
}

export interface AllSnapshot {
  orbit: OrbitSnapshot | null;
  fuel: FuelSnapshot | null;
  attitude: AttitudeSnapshot | null;
  thermal: ThermalSnapshot | null;
  throttle: ThrottleSnapshot | null;
  target: TargetSnapshot | null;
  surface: SurfaceSnapshot | null;
  body: BodySnapshot | null;
}

/**
 * One-shot collection of every snapshot. Sequential to avoid interleaved
 * telnet I/O - each snapshot blocks on its own prompt.
 */
export async function snapshotAll(
  session: KosSession,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<SnapshotResult<AllSnapshot>> {
  const orbit = await snapshotOrbit(session, timeoutMs);
  const fuel = await snapshotFuel(session, timeoutMs);
  const attitude = await snapshotAttitude(session, timeoutMs);
  const thermal = await snapshotThermal(session, 5, timeoutMs);
  const throttle = await snapshotThrottle(session, timeoutMs);
  const target = await snapshotTarget(session, timeoutMs);
  const surface = await snapshotSurface(session, timeoutMs);
  const body = await snapshotBody(session, undefined, timeoutMs);
  const all: AllSnapshot = {
    orbit: orbit.data,
    fuel: fuel.data,
    attitude: attitude.data,
    thermal: thermal.data,
    throttle: throttle.data,
    target: target.data,
    surface: surface.data,
    body: body.data
  };
  // Combined ok-ness: every probe must have produced output. The raw payload
  // is intentionally compact (just the 8 raw screens joined) because the
  // detail is already structured in `data`.
  const okAll =
    orbit.ok && fuel.ok && attitude.ok && thermal.ok && throttle.ok && target.ok && surface.ok && body.ok;
  return {
    ok: okAll,
    data: all,
    raw: [orbit.raw, fuel.raw, attitude.raw, thermal.raw, throttle.raw, target.raw, surface.raw, body.raw].join(
      "\n--snapshot-boundary--\n"
    )
  };
}

function wrapSingle<T>(
  ok: boolean,
  output: string,
  tag: string,
  parser: (fields: string[]) => T
): SnapshotResult<T> {
  if (!ok) {
    return { ok: false, data: null, raw: output, error: "no prompt observed" };
  }
  const line = extractTaggedLine(output, tag);
  if (line === null) {
    return { ok: false, data: null, raw: output, error: `tag ${tag} not found in screen` };
  }
  const fields = splitFields(line);
  return { ok: true, data: parser(fields), raw: output };
}

/**
 * Exposed so callers (and tests) can inspect or re-emit the kerboscript
 * statement without going through the live session. Useful for screenshots,
 * diff testing, etc.
 */
export const TAGS = {
  ORBIT: ORBIT_TAG,
  FUEL: FUEL_TAG,
  ATTITUDE: ATTITUDE_TAG,
  THERMAL: THERMAL_TAG,
  THROTTLE: THROTTLE_TAG,
  TARGET: TARGET_TAG,
  TARGET_NONE: TARGET_NONE_TAG,
  SURFACE: SURFACE_TAG,
  BODY: BODY_TAG
} as const;

export const FUEL_RESOURCE_NAMES: ReadonlyArray<FuelResource> = FUEL_RESOURCES;
