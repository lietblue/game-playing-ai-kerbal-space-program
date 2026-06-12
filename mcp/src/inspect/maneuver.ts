import type { KosSession } from "../telnet/session.js";
import { kosRun, kosString } from "../lifecycle/runner.js";
import { writeFile as kosWriteFile } from "../lifecycle/transfer.js";
import { extractTaggedLines, runStatement, splitFields, toNumber } from "./util.js";

/**
 * Maneuver-node helpers backing `kos_maneuver_*`.
 *
 * The list/add/remove/clear ops are thin kerboscript wrappers; `execute`
 * uploads the standard `execute_node.ks` template (embedded below) and
 * RUNs it detached so the agent can poll for completion via wait_for /
 * read_history.
 *
 * Tag scheme:
 *   `::MN_NODE::eta||time||prograde||normal||radial||dvmag||dvx||dvy||dvz`
 *   `::MN_NONE::`
 *   `::MN_COUNT::n`
 *   `::MN_OK::`
 */

const NODE_TAG = "::MN_NODE::";
const NONE_TAG = "::MN_NONE::";
const COUNT_TAG = "::MN_COUNT::";
const OK_TAG = "::MN_OK::";

const DEFAULT_TIMEOUT_MS = 8_000;

export const EXECUTE_NODE_KOS_PATH = "0:/inspect/execute_node.ks";

/**
 * Embedded execute-node template. Uploaded verbatim to the archive on the
 * first `execute()` call (or whenever the file is missing). We embed rather
 * than ship a separate .ks file because:
 *   1. It keeps the build pipeline single-step (`tsc -p tsconfig.json`).
 *   2. The same pattern is already used by the recorder module
 *      (`recorder/bootgen.ts` builds its boot script from a string).
 *
 * The script accepts two arguments:
 *   - nodeIndex      : 0-based offset into ALLNODES (negative => NEXTNODE).
 *   - throttleCurve  : "constant" or "adaptive". Adaptive scales the throttle
 *                      by remaining-burn-time to soften the cutoff.
 *
 * On completion the script prints `BURN_COMPLETE:<dv_remaining>` to the
 * console so the MCP side can wait_for that token.
 */
export const EXECUTE_NODE_KOS_TEMPLATE = String.raw`// execute_node.ks
// Standard kerboscript template uploaded by kos_maneuver_execute.
// Args:
//   nodeIndex       (Scalar) - 0-based index into ALLNODES, negative => NEXTNODE
//   throttleCurve   (String) - "constant" | "adaptive"
//
// Behaviour:
//   1. Resolve target node (NEXTNODE if index < 0).
//   2. Warp to T-burnTime/2 minus 30 s (capped) so the user can intervene.
//   3. Steer to NODE:DELTAV until the burn is complete.
//   4. Prints "BURN_COMPLETE:<remaining_dv>" on the console when done so
//      the MCP-side wait_for can pick it up.
DECLARE PARAMETER nodeIndex IS -1.
DECLARE PARAMETER throttleCurve IS "adaptive".

IF NOT HASNODE {
  PRINT "BURN_COMPLETE:NO_NODE".
  WAIT 0.
  PRINT 1/0.  // intentional crash so the caller's run does not silently succeed
}

LOCAL nd IS 0.
IF nodeIndex < 0 {
  SET nd TO NEXTNODE.
} ELSE {
  IF nodeIndex >= ALLNODES:LENGTH {
    PRINT "BURN_COMPLETE:INDEX_OOB".
    PRINT 1/0.
  }
  SET nd TO ALLNODES[nodeIndex].
}

LOCAL dvTotal IS nd:DELTAV:MAG.
IF dvTotal < 0.05 {
  PRINT "BURN_COMPLETE:0".
  REMOVE nd.
  WAIT 0.
  PRINT "done".
  RETURN.
}

// Estimate burn time using F = m*a and Tsiolkovsky.
LOCAL maxAcc IS 1.
IF SHIP:AVAILABLETHRUST > 0 {
  SET maxAcc TO SHIP:AVAILABLETHRUST / SHIP:MASS.
}
LOCAL burnTime IS dvTotal / maxAcc.

// Warp ahead to leadTime before the node.
LOCAL leadTime IS MIN(60, MAX(10, burnTime / 2)).
IF nd:ETA > leadTime + 5 {
  KUNIVERSE:TIMEWARP:CANCELWARP().
  WARPTO(TIME:SECONDS + nd:ETA - leadTime).
  WAIT UNTIL nd:ETA <= leadTime.
}

// Lock steering to the burn vector while we wait for ignition.
SAS OFF.
LOCK STEERING TO nd:DELTAV.
WAIT UNTIL VANG(SHIP:FACING:VECTOR, nd:DELTAV) < 1.

// Wait until we are within ~burnTime/2 of the node.
WAIT UNTIL nd:ETA <= MAX(0.5, burnTime / 2).

LOCAL initialDv IS nd:DELTAV:MAG.
LOCK THROTTLE TO 1.
LOCAL done IS FALSE.
UNTIL done {
  LOCAL remaining IS nd:DELTAV:MAG.
  IF VDOT(nd:DELTAV, SHIP:FACING:VECTOR) < 0 OR remaining < 0.05 {
    SET done TO TRUE.
  } ELSE IF throttleCurve = "adaptive" {
    LOCAL frac IS remaining / initialDv.
    LOCK THROTTLE TO MAX(0.02, MIN(1, frac * 5)).
  }
  WAIT 0.
}

LOCK THROTTLE TO 0.
UNLOCK STEERING.
SAS ON.
LOCAL leftover IS nd:DELTAV:MAG.
REMOVE nd.
PRINT "BURN_COMPLETE:" + leftover.
`;

export interface ManeuverNodeRow {
  index: number;
  eta: number | null;
  time: number | null;
  prograde: number | null;
  normal: number | null;
  radial: number | null;
  dv_magnitude: number | null;
  /** Burn vector in ship-raw coordinates (kerboscript raw frame). */
  dv: { x: number | null; y: number | null; z: number | null };
}

export interface ListNodesResult {
  ok: boolean;
  count: number;
  nodes: ManeuverNodeRow[];
  raw: string;
}

/**
 * `FOR _N IN ALLNODES { PRINT ... }`.
 */
export async function listNodes(
  session: KosSession,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<ListNodesResult> {
  const stmt = [
    `IF ALLNODES:LENGTH = 0 { PRINT "${NONE_TAG}". } `,
    `PRINT "${COUNT_TAG}" + (ALLNODES:LENGTH):TOSTRING. `,
    "FOR _N IN ALLNODES { ",
    `PRINT "${NODE_TAG}" + (_N:ETA):TOSTRING + "||" + `,
    "(_N:TIME):TOSTRING + \"||\" + (_N:PROGRADE):TOSTRING + \"||\" + ",
    "(_N:NORMAL):TOSTRING + \"||\" + (_N:RADIALOUT):TOSTRING + \"||\" + ",
    "(_N:DELTAV:MAG):TOSTRING + \"||\" + ",
    "(_N:DELTAV:X):TOSTRING + \"||\" + (_N:DELTAV:Y):TOSTRING + \"||\" + (_N:DELTAV:Z):TOSTRING. ",
    "}"
  ].join("");
  const r = await runStatement(session, stmt, timeoutMs);
  return parseListNodes(r.output, r.ok);
}

export function parseListNodes(text: string, ok: boolean = true): ListNodesResult {
  const rows: ManeuverNodeRow[] = [];
  const lines = extractTaggedLines(text, NODE_TAG);
  lines.forEach((line, i) => {
    const f = splitFields(line);
    rows.push({
      index: i,
      eta: toNumber(f[0]),
      time: toNumber(f[1]),
      prograde: toNumber(f[2]),
      normal: toNumber(f[3]),
      radial: toNumber(f[4]),
      dv_magnitude: toNumber(f[5]),
      dv: { x: toNumber(f[6]), y: toNumber(f[7]), z: toNumber(f[8]) }
    });
  });
  return { ok, count: rows.length, nodes: rows, raw: text };
}

export interface AddNodeOptions {
  /** ETA in seconds from now. Mutually exclusive with `time`. */
  eta?: number;
  /** Absolute UT in seconds since campaign start. */
  time?: number;
  prograde?: number;
  normal?: number;
  radial?: number;
}

export interface AddNodeResult {
  ok: boolean;
  added: boolean;
  /** New total node count after the add (parsed from the printed sentinel). */
  count: number | null;
  raw: string;
  error?: string;
}

/**
 * Build `ADD NODE(time, radial, normal, prograde).` from the supplied
 * input. We always pass an absolute UT to NODE() because TimeSpan(...)
 * arithmetic is finicky over telnet.
 */
export async function addNode(
  session: KosSession,
  opts: AddNodeOptions,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<AddNodeResult> {
  if (opts.eta === undefined && opts.time === undefined) {
    return {
      ok: false,
      added: false,
      count: null,
      raw: "",
      error: "either `eta` or `time` is required"
    };
  }
  const timeExpr =
    opts.time !== undefined
      ? Number(opts.time).toString()
      : `TIME:SECONDS + ${Number(opts.eta).toString()}`;
  const radial = opts.radial ?? 0;
  const normal = opts.normal ?? 0;
  const prograde = opts.prograde ?? 0;
  const stmt = [
    `LOCAL _N IS NODE(${timeExpr}, ${radial}, ${normal}, ${prograde}). `,
    "ADD _N. ",
    `PRINT "${COUNT_TAG}" + (ALLNODES:LENGTH):TOSTRING. `,
    `PRINT "${OK_TAG}".`
  ].join("");
  const r = await runStatement(session, stmt, timeoutMs);
  const sawOk = extractTaggedLines(r.output, OK_TAG).length > 0;
  const countLine = extractTaggedLines(r.output, COUNT_TAG)[0] ?? "";
  return {
    ok: r.ok && sawOk,
    added: sawOk,
    count: toNumber(countLine.trim()),
    raw: r.output
  };
}

export interface RemoveNodeResult {
  ok: boolean;
  removed: boolean;
  remaining: number | null;
  raw: string;
}

export async function removeNode(
  session: KosSession,
  index: number | undefined,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<RemoveNodeResult> {
  // index === undefined => remove NEXTNODE.
  let removeExpr = "REMOVE NEXTNODE.";
  if (index !== undefined) {
    removeExpr = `IF ${index} < ALLNODES:LENGTH { REMOVE ALLNODES[${index}]. }`;
  }
  const stmt = [
    `IF NOT HASNODE { PRINT "${NONE_TAG}". } `,
    "ELSE { ",
    `${removeExpr} `,
    "} ",
    `PRINT "${COUNT_TAG}" + (ALLNODES:LENGTH):TOSTRING.`
  ].join("");
  const r = await runStatement(session, stmt, timeoutMs);
  const noneLine = extractTaggedLines(r.output, NONE_TAG).length > 0;
  const countLine = extractTaggedLines(r.output, COUNT_TAG)[0] ?? "";
  return {
    ok: r.ok,
    removed: !noneLine,
    remaining: toNumber(countLine.trim()),
    raw: r.output
  };
}

export interface ClearNodesResult {
  ok: boolean;
  removed: boolean;
  raw: string;
}

export async function clearNodes(
  session: KosSession,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<ClearNodesResult> {
  // kerboscript exposes both `REMOVE ALLNODES.` (deprecated wording in some
  // builds) and a portable `UNTIL NOT HASNODE { REMOVE NEXTNODE. }`. We use
  // the loop form because it works on every kOS version we tested.
  const stmt = [
    "UNTIL NOT HASNODE { REMOVE NEXTNODE. } ",
    `PRINT "${COUNT_TAG}" + (ALLNODES:LENGTH):TOSTRING. `,
    `PRINT "${OK_TAG}".`
  ].join("");
  const r = await runStatement(session, stmt, timeoutMs);
  const sawOk = extractTaggedLines(r.output, OK_TAG).length > 0;
  return { ok: r.ok && sawOk, removed: sawOk, raw: r.output };
}

export interface ExecuteNodeResult {
  ok: boolean;
  started: boolean;
  uploaded: boolean;
  template_path: string;
  message?: string;
  raw: string;
}

export interface ExecuteNodeContext {
  session: KosSession;
  archiveRoot: string | null;
}

/**
 * Upload `execute_node.ks` (idempotent - the upload always overwrites so
 * agents that tweak the template can do so by re-uploading) and RUNPATH
 * it detached. Returns once the run has been fired so the agent can poll
 * for `BURN_COMPLETE:` via wait_for.
 */
export async function executeNode(
  ctx: ExecuteNodeContext,
  index: number,
  throttleCurve: "constant" | "adaptive" = "adaptive",
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<ExecuteNodeResult> {
  const upload = await kosWriteFile(
    { session: ctx.session, archiveRoot: ctx.archiveRoot },
    EXECUTE_NODE_KOS_PATH,
    EXECUTE_NODE_KOS_TEMPLATE,
    { mode: "auto", compile: false, targetVolume: "0" }
  );
  if (!upload.ok) {
    return {
      ok: false,
      started: false,
      uploaded: false,
      template_path: EXECUTE_NODE_KOS_PATH,
      message: upload.error ?? "upload failed",
      raw: ""
    };
  }
  const run = await kosRun(
    ctx.session,
    EXECUTE_NODE_KOS_PATH,
    [index, throttleCurve],
    { detached: true, timeoutMs }
  );
  return {
    ok: run.ok,
    started: run.ok,
    uploaded: true,
    template_path: EXECUTE_NODE_KOS_PATH,
    raw: run.output
  };
}

/**
 * Helper for tests / scripts that want the same NODE() call this module
 * generates, without going through `addNode`. The output is a single
 * statement terminated with a period.
 */
export function buildAddNodeStatement(opts: AddNodeOptions): string {
  if (opts.eta === undefined && opts.time === undefined) {
    throw new Error("either `eta` or `time` is required");
  }
  const timeExpr =
    opts.time !== undefined
      ? Number(opts.time).toString()
      : `TIME:SECONDS + ${Number(opts.eta).toString()}`;
  const radial = opts.radial ?? 0;
  const normal = opts.normal ?? 0;
  const prograde = opts.prograde ?? 0;
  return `ADD NODE(${timeExpr}, ${radial}, ${normal}, ${prograde}).`;
}

// `kosString` is re-exported for tests of buildAddNodeStatement that may
// want to format their own time expressions consistently with this module.
export { kosString };
