import { promises as fs } from "node:fs";

/**
 * CSV row produced by the recorder boot script. The first column is always
 * `t` (time in game seconds, captured via TIME:SECONDS). The remaining
 * columns map 1:1 to the `channels` passed to install_and_start.
 *
 * Numeric values are parsed where possible; otherwise the cell is kept as a
 * raw string. We do NOT enforce uniform types per column - kerboscript
 * happily prints booleans as `True`/`False` and vector structures as
 * `V(1, 2, 3)`, and the agent should be able to see those verbatim.
 */
export type RecorderRow = Record<string, number | string>;

export interface ParsedCsv {
  header: string[];
  rows: RecorderRow[];
  /** The latest `t` seen in `rows`, or 0 if no rows. */
  latest_t: number;
}

/** Parse a full CSV blob (must include header). Tolerant to blank lines and CRLF. */
export function parseCsv(text: string): ParsedCsv {
  const lines = text.split(/\r?\n/);
  let header: string[] = [];
  const rows: RecorderRow[] = [];
  let latestT = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    const cells = line.split(",");
    if (header.length === 0) {
      header = cells.map((c) => c.trim());
      continue;
    }
    const row: RecorderRow = {};
    for (let i = 0; i < header.length; i++) {
      const key = header[i] ?? `col_${i}`;
      const raw = (cells[i] ?? "").trim();
      const num = Number(raw);
      row[key] = raw !== "" && Number.isFinite(num) ? num : raw;
    }
    const t = row["t"];
    if (typeof t === "number" && t > latestT) latestT = t;
    rows.push(row);
  }
  return { header, rows, latest_t: latestT };
}

export interface TailOptions {
  /** Only return rows with `t > since_t`. Defaults to 0 (every row). */
  sinceT?: number;
  /** Cap on returned rows; we always keep the most recent ones. */
  limit?: number;
}

export interface TailResult {
  rows: RecorderRow[];
  latest_t: number;
  /** Total rows in the file at parse time (after the header). */
  total_rows: number;
  /** Bytes read from disk. */
  bytes: number;
}

/**
 * Read the entire CSV from disk and return rows after `sinceT`. We prefer
 * full-file read over incremental tail because:
 *  - the boot script writes via `:WRITELN` which kOS may buffer in chunks;
 *    chasing partial-line tails leads to torn frames.
 *  - 10kHz * 60s * 50B/row is still well under 10MB which fits in a single
 *    fs read with no measurable overhead.
 */
export async function tailFromFs(
  filePath: string,
  opts: TailOptions = {}
): Promise<TailResult> {
  const since = opts.sinceT ?? 0;
  let raw = "";
  try {
    raw = await fs.readFile(filePath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { rows: [], latest_t: 0, total_rows: 0, bytes: 0 };
    }
    throw err;
  }
  const parsed = parseCsv(raw);
  let kept = parsed.rows.filter((r) => {
    const t = r["t"];
    if (typeof t !== "number") return true;
    return t > since;
  });
  if (opts.limit && kept.length > opts.limit) {
    kept = kept.slice(kept.length - opts.limit);
  }
  return {
    rows: kept,
    latest_t: parsed.latest_t,
    total_rows: parsed.rows.length,
    bytes: Buffer.byteLength(raw, "utf-8")
  };
}

export type DumpFormat = "csv" | "json" | "ndjson";

export interface DumpResult {
  content: string;
  format: DumpFormat;
  total_rows: number;
  bytes: number;
}

/**
 * Render the (filtered) CSV as `csv`, `json` (array) or `ndjson` (one row
 * per line). Useful when the agent wants to feed the data into a chart or
 * an LLM context window.
 */
export async function dumpFromFs(
  filePath: string,
  format: DumpFormat = "csv",
  since?: number
): Promise<DumpResult> {
  let raw = "";
  try {
    raw = await fs.readFile(filePath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { content: "", format, total_rows: 0, bytes: 0 };
    }
    throw err;
  }
  const parsed = parseCsv(raw);
  const rows = since
    ? parsed.rows.filter((r) => {
        const t = r["t"];
        return typeof t === "number" ? t > since : true;
      })
    : parsed.rows;

  let content: string;
  if (format === "json") {
    content = JSON.stringify(rows, null, 2);
  } else if (format === "ndjson") {
    content = rows.map((r) => JSON.stringify(r)).join("\n");
  } else {
    const headerLine = parsed.header.join(",");
    const dataLines = rows.map((r) =>
      parsed.header.map((h) => String(r[h] ?? "")).join(",")
    );
    content = [headerLine, ...dataLines].join("\n");
  }
  return {
    content,
    format,
    total_rows: rows.length,
    bytes: Buffer.byteLength(raw, "utf-8")
  };
}

export type RecorderState = "starting" | "running" | "stopped" | "error" | "unknown";

export interface StatusFromFsResult {
  state: RecorderState;
  /** Most recent READY/STOPPED timestamp. */
  latest_event_t: number | null;
  raw_lines: string[];
}

/**
 * Parse the status file written by the boot script. Each line is one of:
 *   `READY:<TIME:SECONDS>` - boot finished, recording has begun.
 *   `STOPPED:<TIME:SECONDS>` - boot saw a stop command and is exiting.
 * Anything else is reported as `error` (defensive default).
 */
export async function readStatusFromFs(filePath: string): Promise<StatusFromFsResult> {
  let raw = "";
  try {
    raw = await fs.readFile(filePath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { state: "unknown", latest_event_t: null, raw_lines: [] };
    }
    throw err;
  }
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  let state: RecorderState = "unknown";
  let latest: number | null = null;
  for (const line of lines) {
    const m = /^(READY|STOPPED):\s*(-?\d+(?:\.\d+)?)/i.exec(line);
    if (!m) continue;
    const tag = (m[1] ?? "").toUpperCase();
    const t = Number.parseFloat(m[2] ?? "0");
    if (tag === "STOPPED") state = "stopped";
    else if (tag === "READY" && state !== "stopped") state = "running";
    if (Number.isFinite(t)) latest = t;
  }
  return { state, latest_event_t: latest, raw_lines: lines };
}
