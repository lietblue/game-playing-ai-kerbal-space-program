import { promises as fs } from "node:fs";

/**
 * Single parsed log line.
 *
 * Unity's Player.log uses several different formats interleaved together.
 * The most common ones we see in KSP + kOS land are:
 *  - Plain text from kOS or stock KSP (e.g. `kOS: Loaded ...`).
 *  - Stack traces (a header line followed by indented lines starting with
 *    `  at `).
 *  - Unity-tagged lines (`UnityEngine: ...`, `Squad: ...`, etc).
 *  - Severity-tagged lines (`(Filename: ...)` trailers, `Exception:` prefix).
 *
 * We do not try to parse the timestamp because Unity does not write one in
 * Player.log by default - timestamps in KSP only appear in KSP.log. So we
 * surface the raw text plus best-effort fields.
 */
export interface LogEntry {
  /** Zero-based line index inside the slice we read. */
  index: number;
  /** Detected severity bucket. Defaults to "info" when nothing matches. */
  level: LogLevel;
  /** Best-effort source tag, e.g. `kOS`, `UnityEngine`, `Squad`, `Mod`. */
  source: string | null;
  /** The line content (without trailing newline). */
  message: string;
}

export type LogLevel = "error" | "warn" | "info" | "debug";

// We deliberately do NOT anchor with \b boundaries: Unity/.NET log lines
// concatenate words like `NullReferenceException` and `RuntimeException`
// where the leading "error" or "exception" substring is glued to other word
// characters. A simple case-insensitive substring is good enough to bucket
// the line, with very few false positives in practice.
const ERROR_RE = /(error|exception|nullreference|stacktrace|fail(?:ed|ure)?|fatal|critical)/i;
const WARN_RE = /(warn(?:ing)?|deprecated)/i;
const SOURCE_RE = /^([A-Za-z][A-Za-z0-9_.+\-]{0,40}):\s/;

/**
 * Parse a chunk of log text into entries. The input may be partial (we never
 * receive an open line because we always slice on newline boundaries). Lines
 * are kept in the order they appear in the file so the most recent entry is
 * always at the end.
 */
export function parseLogText(text: string): LogEntry[] {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  // Drop the trailing empty string that split leaves behind when the file
  // ends with a newline (so we don't surface a phantom blank entry).
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const out: LogEntry[] = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    out.push({
      index: i,
      level: classifyLevel(raw),
      source: extractSource(raw),
      message: raw
    });
  }
  return out;
}

function classifyLevel(line: string): LogLevel {
  // Stack-trace continuation lines inherit the level of their header. We
  // bias toward "error" when in doubt because the next line might be a real
  // throw.
  if (/^\s+at\s/.test(line)) return "error";
  if (ERROR_RE.test(line)) return "error";
  if (WARN_RE.test(line)) return "warn";
  if (/^\s*\[(?:debug|trace)\]/i.test(line)) return "debug";
  return "info";
}

function extractSource(line: string): string | null {
  const m = SOURCE_RE.exec(line);
  if (!m) return null;
  // Avoid grabbing path-like prefixes such as `C:` on Windows.
  const tag = m[1] ?? "";
  if (/^[A-Z]$/.test(tag)) return null;
  return tag;
}

export interface TailOptions {
  /** Max number of bytes to read from the end of the file. */
  kb?: number;
  /** Max number of lines to return after parsing (most-recent kept). */
  n_lines?: number;
}

export interface TailResult {
  entries: LogEntry[];
  /** Total bytes the file currently holds, regardless of the slice we read. */
  file_size: number;
  /** Bytes we actually read from disk (may be less than file_size). */
  read_bytes: number;
}

/**
 * Read the last `kb` kilobytes of `path`, splitting on newline boundaries
 * so we never surface a half-line at the start. The defaults are:
 *
 *  - `kb`       = 64
 *  - `n_lines`  = 100
 *
 * Returns an empty entry list when the file is missing rather than throwing,
 * because Player.log only exists once KSP has been launched at least once.
 */
export async function tailLog(
  filePath: string,
  opts: TailOptions = {}
): Promise<TailResult> {
  const kb = clampInt(opts.kb ?? 64, 1, 16 * 1024);
  const nLines = clampInt(opts.n_lines ?? 100, 1, 100_000);
  const sliceBytes = kb * 1024;

  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    return { entries: [], file_size: 0, read_bytes: 0 };
  }
  const fileSize = stat.size;
  if (fileSize === 0) {
    return { entries: [], file_size: 0, read_bytes: 0 };
  }

  const start = Math.max(0, fileSize - sliceBytes);
  const length = fileSize - start;
  const handle = await fs.open(filePath, "r");
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, start);
    let chunk = buf.subarray(0, bytesRead).toString("utf-8");
    if (start > 0) {
      // Drop the (probably partial) first line so we never emit a half-line.
      const idx = chunk.indexOf("\n");
      if (idx >= 0) chunk = chunk.slice(idx + 1);
    }
    const entries = parseLogText(chunk);
    const trimmed = entries.length > nLines ? entries.slice(entries.length - nLines) : entries;
    return { entries: trimmed, file_size: fileSize, read_bytes: bytesRead };
  } finally {
    await handle.close();
  }
}

export interface FilterSpec {
  level?: LogLevel;
  source_pattern?: string;
  message_pattern?: string;
}

/** Apply user-supplied filters to a list of entries. */
export function applyFilter(entries: LogEntry[], filter: FilterSpec | undefined): LogEntry[] {
  if (!filter) return entries;
  const levelRank: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
  const minLevel = filter.level ? levelRank[filter.level] : -1;
  const sourceRe = filter.source_pattern ? safeRegex(filter.source_pattern) : null;
  const messageRe = filter.message_pattern ? safeRegex(filter.message_pattern) : null;
  return entries.filter((e) => {
    if (minLevel >= 0 && levelRank[e.level] < minLevel) return false;
    if (sourceRe) {
      if (!e.source || !sourceRe.test(e.source)) return false;
    }
    if (messageRe && !messageRe.test(e.message)) return false;
    return true;
  });
}

export interface GrepResult {
  matches: { line_number: number; level: LogLevel; source: string | null; message: string }[];
  total_matches: number;
  scanned_bytes: number;
  truncated: boolean;
}

/**
 * Plain `grep`-equivalent over the entire log. Reads up to `maxKb` KB of the
 * tail (default 1024 KB) so we don't blow memory on multi-hundred-MB logs;
 * `truncated` becomes true when we hit the cap.
 */
export async function grepLog(
  filePath: string,
  pattern: string,
  opts: { max_matches?: number; max_kb?: number } = {}
): Promise<GrepResult> {
  const maxMatches = clampInt(opts.max_matches ?? 200, 1, 100_000);
  const maxKb = clampInt(opts.max_kb ?? 1024, 1, 16 * 1024);
  const maxBytes = maxKb * 1024;

  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    return { matches: [], total_matches: 0, scanned_bytes: 0, truncated: false };
  }
  if (stat.size === 0) {
    return { matches: [], total_matches: 0, scanned_bytes: 0, truncated: false };
  }
  const re = safeRegex(pattern);
  if (!re) return { matches: [], total_matches: 0, scanned_bytes: 0, truncated: false };

  const start = Math.max(0, stat.size - maxBytes);
  const length = stat.size - start;
  const handle = await fs.open(filePath, "r");
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, start);
    let chunk = buf.subarray(0, bytesRead).toString("utf-8");
    let lineOffset = 0;
    if (start > 0) {
      const idx = chunk.indexOf("\n");
      if (idx >= 0) {
        chunk = chunk.slice(idx + 1);
        lineOffset = 1;
      }
    }
    const lines = chunk.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const matches: GrepResult["matches"] = [];
    let total = 0;
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i] ?? "";
      if (!re.test(raw)) continue;
      total += 1;
      if (matches.length < maxMatches) {
        matches.push({
          line_number: lineOffset + i,
          level: classifyLevel(raw),
          source: extractSource(raw),
          message: raw
        });
      }
    }
    return {
      matches,
      total_matches: total,
      scanned_bytes: bytesRead,
      truncated: start > 0
    };
  } finally {
    await handle.close();
  }
}

/**
 * In-memory marker: the byte offset (and timestamp) we last set with
 * `log_clear_marker`. The intent is to let agents ask "show me everything new
 * since the last time I called clear_marker", which is a much cleaner UX than
 * doing diff-by-tail-window.
 */
export interface LogMarker {
  byte_offset: number;
  set_at_ms: number;
}

export interface SinceMarkerResult {
  entries: LogEntry[];
  start_offset: number;
  end_offset: number;
  bytes: number;
  truncated: boolean;
}

/**
 * Read everything in the file from `marker.byte_offset` to EOF. If the file
 * has shrunk (game restarted), we transparently restart from byte 0. Caller
 * must clamp via `max_kb` to avoid massive returns.
 */
export async function tailSinceMarker(
  filePath: string,
  marker: LogMarker | null,
  opts: { max_kb?: number } = {}
): Promise<SinceMarkerResult> {
  const maxBytes = clampInt(opts.max_kb ?? 256, 1, 16 * 1024) * 1024;
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    return { entries: [], start_offset: 0, end_offset: 0, bytes: 0, truncated: false };
  }
  let start = marker?.byte_offset ?? stat.size;
  if (start > stat.size) start = 0; // file rotated/shrunk
  const available = stat.size - start;
  const truncated = available > maxBytes;
  const length = Math.min(available, maxBytes);
  if (length <= 0) {
    return { entries: [], start_offset: start, end_offset: stat.size, bytes: 0, truncated: false };
  }
  const handle = await fs.open(filePath, "r");
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, start);
    const chunk = buf.subarray(0, bytesRead).toString("utf-8");
    return {
      entries: parseLogText(chunk),
      start_offset: start,
      end_offset: start + bytesRead,
      bytes: bytesRead,
      truncated
    };
  } finally {
    await handle.close();
  }
}

function clampInt(n: number, lo: number, hi: number): number {
  if (!Number.isFinite(n)) return lo;
  return Math.max(lo, Math.min(hi, Math.floor(n)));
}

function safeRegex(pattern: string): RegExp | null {
  try {
    return new RegExp(pattern);
  } catch {
    return null;
  }
}
