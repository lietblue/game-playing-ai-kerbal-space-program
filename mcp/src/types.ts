/**
 * Shared type definitions used across the kos-telnet-mcp package.
 *
 * Naming convention:
 *  - Anything that crosses the MCP boundary uses snake_case so it lines up
 *    with the JSON wire format that LLMs see.
 *  - Internal helpers stay camelCase.
 */

export interface TelnetConfig {
  host: string;
  port: number;
  terminal: string;
  rows: number;
  cols: number;
}

export interface ArchiveConfig {
  /** Absolute path to the KSP install root (the folder that contains GameData/, Ships/, etc). */
  ksp_install_dir: string | null;
  /** When true and ksp_install_dir is null, scan known locations on startup. */
  auto_detect: boolean;
}

export interface SessionConfig {
  /** Maximum size of the in-memory rolling history buffer in kilobytes. */
  history_kb: number;
  /** Default timeout used by wait_for and other blocking helpers. */
  default_wait_timeout_ms: number;
}

export interface KosMcpConfig {
  telnet: TelnetConfig;
  archive: ArchiveConfig;
  session: SessionConfig;
}

/** A row from the kOS welcome menu. */
export interface CpuInfo {
  /** Menu index (1-based) shown in the bracketed slot, e.g. `[3]`. */
  index: number;
  /** Whether the in-game GUI window for this CPU is currently open. */
  gui_open: boolean;
  /** Number of telnet clients already attached to this CPU. */
  other_telnets: number;
  /** Vessel name as printed by kOS. */
  vessel: string;
  /** CPU tag name as printed by kOS (the part inside parentheses). */
  cpu_tag: string;
}

/** The high-level state of an MCP-managed kOS session. */
export type SessionMode =
  | "menu" // sitting on the welcome menu (or just connected)
  | "attached" // attached to a specific CPU; commands are run via the sentinel runner
  | "disconnected"; // socket closed

export interface SessionState {
  mode: SessionMode;
  attached_index: number | null;
  attached_cpu: CpuInfo | null;
  cpus: CpuInfo[];
  /** Last time the screen buffer changed (ms since epoch). */
  last_update_ms: number;
}

/** kOS error captured from the screen (e.g. `Error: foo at line 12`). */
export interface KosError {
  ts_ms: number;
  message: string;
  /** Best-effort source location captured from the line; null if unknown. */
  location: string | null;
}

export interface ScreenFrame {
  /** Plain-text rendering of every visible row, joined with \n. */
  text: string;
  /** Row count (always equals telnet.rows). */
  rows: number;
  /** Column count (always equals telnet.cols). */
  cols: number;
  /** Cursor column index, 0-based. */
  cursor_x: number;
  /** Cursor row index, 0-based. */
  cursor_y: number;
}

export interface HistoryEntry {
  ts_ms: number;
  /** Decoded text (telnet/control bytes already stripped by xterm processor). */
  text: string;
}

/**
 * Standard MCP tool result envelope. We always return `{ ok }` so agents can
 * branch deterministically without having to inspect free-form errors.
 */
export type ToolResult<T = Record<string, unknown>> =
  | ({ ok: true } & T)
  | {
      ok: false;
      error: {
        code: string;
        message: string;
        details?: unknown;
      };
    };

export interface VolumeFileEntry {
  name: string;
  size: number | null;
  is_dir: boolean;
}

export interface VolumeStatus {
  volume: number;
  name: string | null;
  capacity: number | null;
  free: number | null;
}

export interface ProcessorPower {
  tag: string;
  mode: string; // OFF / READY / STARVED / WAIT etc as printed by kOS
}

/** Logical name for a special key the agent can ask us to send. */
export type SpecialKey =
  | "CTRL_C"
  | "CTRL_D"
  | "CTRL_L"
  | "CTRL_A"
  | "CTRL_E"
  | "CTRL_H"
  | "ENTER"
  | "TAB"
  | "BACKSPACE"
  | "DELETE"
  | "ARROW_UP"
  | "ARROW_DOWN"
  | "ARROW_LEFT"
  | "ARROW_RIGHT"
  | "HOME"
  | "END"
  | "PAGE_UP"
  | "PAGE_DOWN"
  | "ESCAPE";
