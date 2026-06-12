import type { KosSession } from "../telnet/session.js";
import type { ProcessorPower, VolumeFileEntry, VolumeStatus } from "../types.js";
import { kosString } from "./runner.js";

const NUM_VOLUMES = 4;

interface SendStatementResult {
  ok: boolean;
  output: string;
  timed_out: boolean;
}

async function sendStatement(
  session: KosSession,
  statement: string,
  timeoutMs: number
): Promise<SendStatementResult> {
  return session.runStatement(statement, { timeoutMs });
}

/**
 * Run `LIST FILES IN <vol>.` and parse the printed table.
 */
export async function listFiles(
  session: KosSession,
  volume: string | number = 0
): Promise<{ ok: boolean; files: VolumeFileEntry[]; raw: string }> {
  const stmt = `LIST FILES IN ${volume}`;
  const r = await sendStatement(session, stmt, 5_000);
  if (!r.ok) return { ok: false, files: [], raw: r.output };
  return { ok: true, files: parseListFiles(r.output), raw: r.output };
}

const FILE_LINE_RE = /^\s*(\S.+?)\s+(\d+)\s+(File|Directory)\s*$/;

export function parseListFiles(text: string): VolumeFileEntry[] {
  const files: VolumeFileEntry[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, "");
    const m = FILE_LINE_RE.exec(line);
    if (!m) continue;
    const name = (m[1] ?? "").trim();
    if (!name || /^Name$/i.test(name) || name.startsWith("---")) continue;
    files.push({
      name,
      size: Number.parseInt(m[2] ?? "0", 10),
      is_dir: (m[3] ?? "").toLowerCase() === "directory"
    });
  }
  return files;
}

export async function deleteFile(
  session: KosSession,
  pathOrFile: string
): Promise<{ ok: boolean; output: string; timed_out: boolean }> {
  const stmt = `DELETEPATH(${kosString(pathOrFile)})`;
  return await sendStatement(session, stmt, 5_000);
}

const VOLUME_STATUS_DELIM = "::KOSVOL::";

/**
 * Iterates volumes 0..NUM_VOLUMES-1 and prints capacity/freespace as a single
 * delimited line per volume so we can parse robustly even if kOS wraps.
 */
export async function diskStatus(session: KosSession): Promise<{
  ok: boolean;
  volumes: VolumeStatus[];
  raw: string;
}> {
  const lines: string[] = [];
  for (let i = 0; i < NUM_VOLUMES; i++) {
    lines.push(
      `IF VOLUME(${i}):TYPENAME = "Volume" { PRINT "${VOLUME_STATUS_DELIM}" + ${i} + "|" + VOLUME(${i}):NAME + "|" + VOLUME(${i}):CAPACITY + "|" + VOLUME(${i}):FREESPACE. }`
    );
  }
  const stmt = lines.join(" ");
  const r = await sendStatement(session, stmt, 8_000);
  if (!r.ok) return { ok: false, volumes: [], raw: r.output };
  const volumes = parseDiskStatus(r.output);
  return { ok: true, volumes, raw: r.output };
}

export function parseDiskStatus(text: string): VolumeStatus[] {
  const out: VolumeStatus[] = [];
  const re = new RegExp(`${VOLUME_STATUS_DELIM}(\\d+)\\|([^|]*)\\|([^|]+)\\|([^\\s]+)`, "g");
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    out.push({
      volume: Number.parseInt(match[1] ?? "0", 10),
      name: (match[2] ?? "").trim() || null,
      capacity: parseNumberOrNull(match[3]),
      free: parseNumberOrNull(match[4])
    });
  }
  return out;
}

function parseNumberOrNull(value: string | undefined): number | null {
  if (value === undefined) return null;
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? n : null;
}

const PROCESSOR_DELIM = "::KOSPROC::";

/**
 * For each kOSProcessor on the current vessel, print its tag + mode in a
 * single line we can grep for.
 */
export async function powerStatus(session: KosSession): Promise<{
  ok: boolean;
  processors: ProcessorPower[];
  raw: string;
}> {
  const stmt = [
    "SET _PROCS TO LIST().",
    "LIST PROCESSORS IN _PROCS.",
    'FOR _P IN _PROCS { PRINT "' + PROCESSOR_DELIM + '" + _P:TAG + "|" + _P:MODE. }'
  ].join(" ");
  const r = await sendStatement(session, stmt, 6_000);
  if (!r.ok) return { ok: false, processors: [], raw: r.output };
  return { ok: true, processors: parsePowerStatus(r.output), raw: r.output };
}

export function parsePowerStatus(text: string): ProcessorPower[] {
  const out: ProcessorPower[] = [];
  const re = new RegExp(`${PROCESSOR_DELIM}([^|]*)\\|(\\S+)`, "g");
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    out.push({
      tag: (match[1] ?? "").trim(),
      mode: (match[2] ?? "").trim()
    });
  }
  return out;
}
