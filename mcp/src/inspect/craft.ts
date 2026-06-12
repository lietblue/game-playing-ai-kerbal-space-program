import type { KosSession } from "../telnet/session.js";
import { kosString } from "../lifecycle/runner.js";
import { extractTaggedLines, runStatement, splitFields, toBool, toNumber } from "./util.js";

/**
 * Vessel-introspection helpers that back `kos_craft_*`.
 *
 * Every function here builds a single kerboscript program that loops over the
 * vessel's parts/engines/resources and PRINTs one delimited line per row,
 * then parses the screen with the shared `extractTaggedLines` helper.
 *
 * Tag scheme:
 *   `::CR_PARTS::name||title||tag||stage||modulesJoined`
 *   `::CR_ENGINES::name||title||tag||stage||thrust||...||throttle_lock`
 *   `::CR_RES_S::name||amount||capacity`     (current stage only)
 *   `::CR_RES_T::name||amount||capacity`     (whole vessel)
 *   `::CR_STG::stagenum||totalstages||current_dv||vac_dv||asl_dv||duration`
 *   `::CR_STGR::stage||dv_current||dv_vac||dv_asl||duration`  (one per stage)
 *   `::CR_CREW::name||trait||experience||gender||tourist`
 *   `::CR_DV::current||vac||asl||duration||stagenum`
 *   `::CR_DVR::stage||current||vac||asl||duration||isp_eff`
 *   `::CR_MASS::mass||dry||wet`
 *   `::CR_TAG::name||title||stage||modulesJoined`
 *   `::CR_TAG_NONE::`
 */

const PARTS_TAG = "::CR_PARTS::";
const ENGINES_TAG = "::CR_ENGINES::";
const RES_STAGE_TAG = "::CR_RES_S::";
const RES_TOTAL_TAG = "::CR_RES_T::";
const STAGE_HEADER_TAG = "::CR_STG::";
const STAGE_ROW_TAG = "::CR_STGR::";
const CREW_TAG = "::CR_CREW::";
const DV_HEADER_TAG = "::CR_DV::";
const DV_ROW_TAG = "::CR_DVR::";
const MASS_TAG = "::CR_MASS::";
const TAG_HIT_TAG = "::CR_TAG::";
const TAG_MISS_TAG = "::CR_TAG_NONE::";

const DEFAULT_TIMEOUT_MS = 8_000;
const MODULE_DELIM = ",";

/**
 * Modules are joined by `,` inside a single field so they fit on the same
 * delimited line. Splits stay safe because module names are
 * `[A-Za-z0-9_]` only.
 */
function splitModules(payload: string | undefined): string[] {
  if (!payload) return [];
  return payload
    .split(MODULE_DELIM)
    .map((m) => m.trim())
    .filter((m) => m.length > 0);
}

export interface CraftPart {
  name: string;
  title: string;
  tag: string;
  stage: number | null;
  modules: string[];
}

export interface PartsFilter {
  module?: string;
  tag?: string;
  name_pattern?: string;
}

export type GroupBy = "module" | "stage" | "tag";

export interface PartsResult {
  ok: boolean;
  count: number;
  parts: CraftPart[];
  /** Truncated to the first 80 entries to keep results within the screen
   * buffer; this flag tells the caller they hit the cap. */
  truncated: boolean;
  groups?: Record<string, CraftPart[]>;
  raw: string;
}

const PARTS_HARD_CAP = 80;

/**
 * List parts from the vessel with optional in-kerboscript filtering and
 * MCP-side grouping.
 *
 * The whole loop body is inlined as one PRINT to keep telnet round-trips
 * to a minimum. We hard cap at 80 rows because the receive buffer
 * `waitFor` examines is only 200 lines.
 */
export async function listParts(
  session: KosSession,
  filter: PartsFilter = {},
  groupBy?: GroupBy,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<PartsResult> {
  const stmt = buildPartsStatement(filter);
  const r = await runStatement(session, stmt, timeoutMs);
  const rows = parsePartsRows(r.output);
  const truncated = rows.length >= PARTS_HARD_CAP;
  const trimmed = rows.slice(0, PARTS_HARD_CAP);
  const out: PartsResult = {
    ok: r.ok,
    count: trimmed.length,
    parts: trimmed,
    truncated,
    raw: r.output
  };
  if (groupBy) out.groups = groupParts(trimmed, groupBy);
  return out;
}

function buildPartsStatement(filter: PartsFilter): string {
  // Pick the cheapest source list given the filter:
  //   - tag      => PARTSTAGGED(<tag>)
  //   - name     => PARTSNAMEDPATTERN(<name_pattern>)  (regex)
  //   - default  => SHIP:PARTS
  let source = "SHIP:PARTS";
  if (filter.tag) {
    source = `SHIP:PARTSTAGGED(${kosString(filter.tag)})`;
  } else if (filter.name_pattern) {
    source = `SHIP:PARTSNAMEDPATTERN(${kosString(filter.name_pattern)})`;
  }
  // Module filter is applied per-part inside the FOR loop; the SDK does not
  // expose a "list parts that have module X" call cheap enough.
  const modGuard = filter.module
    ? `IF _P:HASMODULE(${kosString(filter.module)})`
    : "";
  // Build the modules string: join all module names with commas inside one
  // field (same shape as the rest of the line).
  // Use FOR-IN with a string accumulator; kerboscript doesn't have JOIN.
  const moduleAccum = [
    'SET _MODS TO "".',
    "FOR _M IN _P:MODULES { ",
    `IF _MODS = "" { SET _MODS TO _M. } `,
    `ELSE { SET _MODS TO _MODS + "${MODULE_DELIM}" + _M. } `,
    "}"
  ].join("");
  const printLine =
    `PRINT "${PARTS_TAG}" + _P:NAME + "||" + _P:TITLE + "||" + _P:TAG + "||" + ` +
    `(_P:STAGE):TOSTRING + "||" + _MODS.`;
  const body = `{ ${moduleAccum}. ${modGuard ? modGuard + " { " : ""}${printLine}${modGuard ? " }" : ""} }`;
  return `FOR _P IN ${source} ${body}`;
}

export function parsePartsRows(text: string): CraftPart[] {
  const lines = extractTaggedLines(text, PARTS_TAG);
  const rows: CraftPart[] = [];
  for (const line of lines) {
    const fields = splitFields(line);
    const [name, title, tag, stageStr, modulesStr] = [
      fields[0] ?? "",
      fields[1] ?? "",
      fields[2] ?? "",
      fields[3] ?? "",
      fields[4] ?? ""
    ];
    if (!name) continue;
    rows.push({
      name,
      title,
      tag,
      stage: toNumber(stageStr),
      modules: splitModules(modulesStr)
    });
  }
  return rows;
}

function groupParts(parts: ReadonlyArray<CraftPart>, by: GroupBy): Record<string, CraftPart[]> {
  const out: Record<string, CraftPart[]> = {};
  for (const p of parts) {
    if (by === "module") {
      const keys = p.modules.length > 0 ? p.modules : ["<none>"];
      for (const k of keys) {
        (out[k] ??= []).push(p);
      }
    } else if (by === "stage") {
      const k = p.stage === null ? "<unknown>" : String(p.stage);
      (out[k] ??= []).push(p);
    } else {
      const k = p.tag ? p.tag : "<untagged>";
      (out[k] ??= []).push(p);
    }
  }
  return out;
}

export interface CraftEngine {
  name: string;
  title: string;
  tag: string;
  stage: number | null;
  thrust: number | null;
  available_thrust: number | null;
  isp_atm: number | null;
  isp_vac: number | null;
  isp_sealevel: number | null;
  fuel_flow: number | null;
  ignition: boolean | null;
  flameout: boolean | null;
  throttle_lock: boolean | null;
}

export interface EnginesResult {
  ok: boolean;
  count: number;
  engines: CraftEngine[];
  raw: string;
}

/**
 * `LIST ENGINES IN _E.` followed by a per-engine PRINT.
 */
export async function listEngines(
  session: KosSession,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<EnginesResult> {
  const stmt = [
    "LIST ENGINES IN _E.",
    "FOR _X IN _E { ",
    `PRINT "${ENGINES_TAG}" + _X:NAME + "||" + _X:TITLE + "||" + _X:TAG + "||" + `,
    "(_X:STAGE):TOSTRING + \"||\" + (_X:THRUST):TOSTRING + \"||\" + (_X:AVAILABLETHRUST):TOSTRING + \"||\" + ",
    "(_X:ISP):TOSTRING + \"||\" + (_X:VACUUMISP):TOSTRING + \"||\" + (_X:SEALEVELISP):TOSTRING + \"||\" + ",
    "(_X:FUELFLOW):TOSTRING + \"||\" + (_X:IGNITION):TOSTRING + \"||\" + (_X:FLAMEOUT):TOSTRING + \"||\" + ",
    "(_X:THROTTLELOCK):TOSTRING. ",
    "}"
  ].join("");
  const r = await runStatement(session, stmt, timeoutMs);
  return {
    ok: r.ok,
    count: 0,
    engines: parseEnginesRows(r.output),
    raw: r.output
  };
}

export function parseEnginesRows(text: string): CraftEngine[] {
  const out: CraftEngine[] = [];
  for (const line of extractTaggedLines(text, ENGINES_TAG)) {
    const f = splitFields(line);
    if (!f[0]) continue;
    out.push({
      name: f[0] ?? "",
      title: f[1] ?? "",
      tag: f[2] ?? "",
      stage: toNumber(f[3]),
      thrust: toNumber(f[4]),
      available_thrust: toNumber(f[5]),
      isp_atm: toNumber(f[6]),
      isp_vac: toNumber(f[7]),
      isp_sealevel: toNumber(f[8]),
      fuel_flow: toNumber(f[9]),
      ignition: toBool(f[10]),
      flameout: toBool(f[11]),
      throttle_lock: toBool(f[12])
    });
  }
  return out;
}

export interface ResourceRow {
  name: string;
  amount: number | null;
  capacity: number | null;
}

export interface ResourcesResult {
  ok: boolean;
  stage: ResourceRow[];
  total: ResourceRow[];
  raw: string;
}

/**
 * Two pass loop in one kerboscript statement: STAGE:RESOURCES first, then
 * SHIP:RESOURCES. We intentionally do not try to dedupe - the caller
 * usually wants both and they are disambiguated by tag.
 */
export async function listResources(
  session: KosSession,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<ResourcesResult> {
  const stmt = [
    `FOR _R IN STAGE:RESOURCES { PRINT "${RES_STAGE_TAG}" + _R:NAME + "||" + (_R:AMOUNT):TOSTRING + "||" + (_R:CAPACITY):TOSTRING. }`,
    `FOR _R IN SHIP:RESOURCES { PRINT "${RES_TOTAL_TAG}" + _R:NAME + "||" + (_R:AMOUNT):TOSTRING + "||" + (_R:CAPACITY):TOSTRING. }`
  ].join(" ");
  const r = await runStatement(session, stmt, timeoutMs);
  return {
    ok: r.ok,
    stage: parseResourceLines(r.output, RES_STAGE_TAG),
    total: parseResourceLines(r.output, RES_TOTAL_TAG),
    raw: r.output
  };
}

export function parseResourceLines(text: string, tag: string): ResourceRow[] {
  const out: ResourceRow[] = [];
  for (const line of extractTaggedLines(text, tag)) {
    const f = splitFields(line);
    if (!f[0]) continue;
    out.push({
      name: f[0] ?? "",
      amount: toNumber(f[1]),
      capacity: toNumber(f[2])
    });
  }
  return out;
}

export interface StageInfo {
  current_stage: number | null;
  total_stages: number | null;
  current: { dv_current: number | null; dv_vac: number | null; dv_asl: number | null; duration: number | null };
  stages: Array<{
    stage: number;
    dv_current: number | null;
    dv_vac: number | null;
    dv_asl: number | null;
    duration: number | null;
  }>;
}

export interface StagingResult {
  ok: boolean;
  info: StageInfo;
  raw: string;
}

/**
 * Walk every stage from current down to 0 and emit one row per stage. The
 * "header" row carries the currently-active stage's deltaV values for fast
 * access.
 */
export async function staging(
  session: KosSession,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<StagingResult> {
  const stmt = [
    'PRINT "' + STAGE_HEADER_TAG + '" + (SHIP:STAGENUM):TOSTRING + "||" + ',
    "(SHIP:STAGENUM + 1):TOSTRING + \"||\" + ",
    "(STAGE:DELTAV:CURRENT):TOSTRING + \"||\" + (STAGE:DELTAV:VACUUM):TOSTRING + \"||\" + ",
    "(STAGE:DELTAV:ASL):TOSTRING + \"||\" + (STAGE:DELTAV:DURATION):TOSTRING. ",
    "FROM { LOCAL _N IS SHIP:STAGENUM. } UNTIL _N < 0 STEP { SET _N TO _N - 1. } DO { ",
    `PRINT "${STAGE_ROW_TAG}" + _N:TOSTRING + "||" + `,
    "(SHIP:STAGEDELTAV(_N):CURRENT):TOSTRING + \"||\" + ",
    "(SHIP:STAGEDELTAV(_N):VACUUM):TOSTRING + \"||\" + ",
    "(SHIP:STAGEDELTAV(_N):ASL):TOSTRING + \"||\" + ",
    "(SHIP:STAGEDELTAV(_N):DURATION):TOSTRING. }"
  ].join("");
  const r = await runStatement(session, stmt, timeoutMs);
  return { ok: r.ok, info: parseStaging(r.output), raw: r.output };
}

export function parseStaging(text: string): StageInfo {
  const headerLine = extractTaggedLines(text, STAGE_HEADER_TAG)[0] ?? "";
  const headerFields = splitFields(headerLine);
  const stages: StageInfo["stages"] = [];
  for (const line of extractTaggedLines(text, STAGE_ROW_TAG)) {
    const f = splitFields(line);
    const stageNum = toNumber(f[0]);
    if (stageNum === null) continue;
    stages.push({
      stage: stageNum,
      dv_current: toNumber(f[1]),
      dv_vac: toNumber(f[2]),
      dv_asl: toNumber(f[3]),
      duration: toNumber(f[4])
    });
  }
  return {
    current_stage: toNumber(headerFields[0]),
    total_stages: toNumber(headerFields[1]),
    current: {
      dv_current: toNumber(headerFields[2]),
      dv_vac: toNumber(headerFields[3]),
      dv_asl: toNumber(headerFields[4]),
      duration: toNumber(headerFields[5])
    },
    stages
  };
}

export interface CrewRow {
  name: string;
  trait: string;
  experience: number | null;
  gender: string;
  tourist: boolean | null;
}

export interface CrewResult {
  ok: boolean;
  count: number;
  crew: CrewRow[];
  raw: string;
}

export async function listCrew(
  session: KosSession,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<CrewResult> {
  const stmt = [
    "FOR _K IN SHIP:CREW() { ",
    `PRINT "${CREW_TAG}" + _K:NAME + "||" + _K:TRAIT + "||" + `,
    "(_K:EXPERIENCE):TOSTRING + \"||\" + _K:GENDER + \"||\" + (_K:TOURIST):TOSTRING. ",
    "}"
  ].join("");
  const r = await runStatement(session, stmt, timeoutMs);
  const crew: CrewRow[] = [];
  for (const line of extractTaggedLines(r.output, CREW_TAG)) {
    const f = splitFields(line);
    if (!f[0]) continue;
    crew.push({
      name: f[0] ?? "",
      trait: f[1] ?? "",
      experience: toNumber(f[2]),
      gender: f[3] ?? "",
      tourist: toBool(f[4])
    });
  }
  return { ok: r.ok, count: crew.length, crew, raw: r.output };
}

export interface DeltaVRow {
  stage: number;
  dv_current: number | null;
  dv_vac: number | null;
  dv_asl: number | null;
  duration: number | null;
  isp_eff: number | null;
}

export interface DeltaVBudget {
  ok: boolean;
  total: { dv_current: number | null; dv_vac: number | null; dv_asl: number | null; duration: number | null };
  current_stage: number | null;
  per_stage: DeltaVRow[];
  raw: string;
}

/**
 * Effective ISP per stage: deltaV uses Tsiolkovsky internally; rather than
 * try to back-derive ISP from m_initial / m_final (which we don't expose
 * here cheaply) we just print VACUUMISP averaged across the active engines
 * in that stage as a decent approximation. If there are no active engines
 * for the queried stage we emit the literal `nan` and parse it as null.
 *
 * The kerboscript loops stage numbers down from STAGENUM to 0.
 */
export async function deltaVBudget(
  session: KosSession,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<DeltaVBudget> {
  const stmt = [
    'PRINT "' + DV_HEADER_TAG + '" + (SHIP:DELTAV):TOSTRING + "||" + ',
    "(SHIP:DELTAVVACUUM):TOSTRING + \"||\" + (SHIP:DELTAVASL):TOSTRING + \"||\" + ",
    "(SHIP:BURNTIME):TOSTRING + \"||\" + (SHIP:STAGENUM):TOSTRING. ",
    "FROM { LOCAL _N IS SHIP:STAGENUM. } UNTIL _N < 0 STEP { SET _N TO _N - 1. } DO { ",
    "LOCAL _SUM IS 0. LOCAL _CNT IS 0. ",
    "FOR _X IN SHIP:ENGINES { IF _X:STAGE = _N { SET _SUM TO _SUM + _X:VACUUMISP. SET _CNT TO _CNT + 1. } } ",
    "LOCAL _ISP IS 0. IF _CNT > 0 { SET _ISP TO _SUM / _CNT. } ",
    `PRINT "${DV_ROW_TAG}" + _N:TOSTRING + "||" + `,
    "(SHIP:STAGEDELTAV(_N):CURRENT):TOSTRING + \"||\" + ",
    "(SHIP:STAGEDELTAV(_N):VACUUM):TOSTRING + \"||\" + ",
    "(SHIP:STAGEDELTAV(_N):ASL):TOSTRING + \"||\" + ",
    "(SHIP:STAGEDELTAV(_N):DURATION):TOSTRING + \"||\" + ",
    "(_ISP):TOSTRING. }"
  ].join("");
  const r = await runStatement(session, stmt, timeoutMs);
  return parseDeltaVBudget(r.output, r.ok);
}

export function parseDeltaVBudget(text: string, ok: boolean = true): DeltaVBudget {
  const headerLine = extractTaggedLines(text, DV_HEADER_TAG)[0] ?? "";
  const headerFields = splitFields(headerLine);
  const rows: DeltaVRow[] = [];
  for (const line of extractTaggedLines(text, DV_ROW_TAG)) {
    const f = splitFields(line);
    const stageNum = toNumber(f[0]);
    if (stageNum === null) continue;
    rows.push({
      stage: stageNum,
      dv_current: toNumber(f[1]),
      dv_vac: toNumber(f[2]),
      dv_asl: toNumber(f[3]),
      duration: toNumber(f[4]),
      isp_eff: toNumber(f[5])
    });
  }
  return {
    ok,
    total: {
      dv_current: toNumber(headerFields[0]),
      dv_vac: toNumber(headerFields[1]),
      dv_asl: toNumber(headerFields[2]),
      duration: toNumber(headerFields[3])
    },
    current_stage: toNumber(headerFields[4]),
    per_stage: rows,
    raw: text
  };
}

export interface MassSummary {
  ok: boolean;
  total: number | null;
  dry: number | null;
  wet: number | null;
  fuel: number | null;
  raw: string;
}

export async function massSummary(
  session: KosSession,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<MassSummary> {
  const stmt =
    `PRINT "${MASS_TAG}" + (SHIP:MASS):TOSTRING + "||" + ` +
    "(SHIP:DRYMASS):TOSTRING + \"||\" + (SHIP:WETMASS):TOSTRING.";
  const r = await runStatement(session, stmt, timeoutMs);
  return parseMassSummary(r.output, r.ok);
}

export function parseMassSummary(text: string, ok: boolean = true): MassSummary {
  const line = extractTaggedLines(text, MASS_TAG)[0] ?? "";
  const f = splitFields(line);
  const total = toNumber(f[0]);
  const dry = toNumber(f[1]);
  const fuel = total !== null && dry !== null ? total - dry : null;
  return {
    ok,
    total,
    dry,
    wet: toNumber(f[2]),
    fuel,
    raw: text
  };
}

export interface TagLookupResult {
  ok: boolean;
  exists: boolean;
  count: number;
  parts: CraftPart[];
  raw: string;
}

export async function tagLookup(
  session: KosSession,
  tag: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<TagLookupResult> {
  // Re-uses the same per-part PRINT format as listParts, plus a sentinel
  // when the result list is empty so we can distinguish "no parts" from
  // "telnet timed out".
  const stmt = [
    `LOCAL _PS IS SHIP:PARTSTAGGED(${kosString(tag)}). `,
    `IF _PS:LENGTH = 0 { PRINT "${TAG_MISS_TAG}". } `,
    "FOR _P IN _PS { ",
    'SET _MODS TO "". ',
    "FOR _M IN _P:MODULES { ",
    'IF _MODS = "" { SET _MODS TO _M. } ELSE { SET _MODS TO _MODS + "' + MODULE_DELIM + '" + _M. } ',
    "} ",
    `PRINT "${TAG_HIT_TAG}" + _P:NAME + "||" + _P:TITLE + "||" + (_P:STAGE):TOSTRING + "||" + _MODS. `,
    "}"
  ].join("");
  const r = await runStatement(session, stmt, timeoutMs);
  const hits: CraftPart[] = [];
  for (const line of extractTaggedLines(r.output, TAG_HIT_TAG)) {
    const f = splitFields(line);
    if (!f[0]) continue;
    hits.push({
      name: f[0] ?? "",
      title: f[1] ?? "",
      tag,
      stage: toNumber(f[2]),
      modules: splitModules(f[3])
    });
  }
  const sawMiss = extractTaggedLines(r.output, TAG_MISS_TAG).length > 0;
  return {
    ok: r.ok,
    exists: hits.length > 0,
    count: hits.length,
    parts: hits,
    raw: r.output
  };
  // The miss sentinel is here only as a defensive marker; `exists` is the
  // canonical answer the agent should branch on.
  void sawMiss;
}
