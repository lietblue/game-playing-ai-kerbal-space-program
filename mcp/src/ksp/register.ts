import { promises as fs } from "node:fs";
import { z } from "zod";

import type { ToolContext, ToolRegistrar } from "../registrar.js";
import { describeKspLog, kspLogPath } from "./log_path.js";
import {
  applyFilter,
  grepLog,
  type LogMarker,
  tailLog,
  tailSinceMarker
} from "./log_tail.js";

/**
 * Wire up the 6 `ksp.*` tools. The marker state is held in this closure so
 * it survives between tool calls within a single MCP server session, but is
 * intentionally NOT persisted to disk - markers are an ephemeral "since when"
 * pointer, not durable state.
 */
export function registerKspTools(r: ToolRegistrar, _ctx: ToolContext): void {
  let marker: LogMarker | null = null;

  r.define(
    "ksp_log_path",
    "Return the platform-specific Player.log path used by KSP (Unity). Includes existence + size info so the agent can decide whether it's worth tailing.",
    {
      override_path: z
        .string()
        .optional()
        .describe(
          "Inspect a specific file instead of the auto-detected location. Useful on systems where Steam runs under a custom prefix."
        )
    },
    async ({ override_path }) => {
      const p = override_path && override_path.trim() !== "" ? override_path : kspLogPath();
      const info = await describeKspLog(p);
      return {
        ok: true as const,
        path: info.path,
        exists: info.exists,
        size_bytes: info.size_bytes,
        modified_ms: info.modified_ms,
        platform: info.platform
      };
    }
  );

  r.define(
    "ksp_log_tail",
    "Read the tail of Player.log (default: last 64 KB, last 100 lines). Optional filter by level / source regex / message regex.",
    {
      override_path: z
        .string()
        .optional()
        .describe("Read from a custom file path; defaults to the auto-detected Player.log."),
      n_lines: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Cap on returned entries (most recent kept). Defaults to 100."),
      kb: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("How many kilobytes to slice from the tail before parsing. Defaults to 64."),
      filter: z
        .object({
          level: z
            .enum(["debug", "info", "warn", "error"])
            .optional()
            .describe("Drop everything below the given severity bucket."),
          source_pattern: z
            .string()
            .optional()
            .describe("JS regex; only entries whose source tag (e.g. `kOS`) matches survive."),
          message_pattern: z
            .string()
            .optional()
            .describe("JS regex; only entries whose message text matches survive.")
        })
        .optional()
        .describe("Optional filtering. Filters apply after tailing.")
    },
    async ({ override_path, n_lines, kb, filter }) => {
      const p = override_path && override_path.trim() !== "" ? override_path : kspLogPath();
      try {
        const r2 = await tailLog(p, {
          ...(n_lines === undefined ? {} : { n_lines }),
          ...(kb === undefined ? {} : { kb })
        });
        const filtered = applyFilter(r2.entries, filter);
        return {
          ok: true as const,
          path: p,
          file_size: r2.file_size,
          read_bytes: r2.read_bytes,
          count: filtered.length,
          entries: filtered
        };
      } catch (err) {
        return {
          ok: false as const,
          error: {
            code: "log_tail_failed",
            message: (err as Error).message,
            details: { path: p }
          }
        };
      }
    }
  );

  r.define(
    "ksp_log_grep",
    "Grep Player.log for a regex pattern. Reads up to `max_kb` of the tail (default 1024 KB) to avoid memory blow-up; `truncated` becomes true when the cap is hit.",
    {
      override_path: z.string().optional(),
      pattern: z
        .string()
        .min(1)
        .describe("JS regex source; matched against each line."),
      max_matches: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Cap on returned matches. Defaults to 200."),
      max_kb: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Cap on bytes scanned, in KB. Default 1024 (1 MB). Larger means slower but more historical coverage."
        )
    },
    async ({ override_path, pattern, max_matches, max_kb }) => {
      const p = override_path && override_path.trim() !== "" ? override_path : kspLogPath();
      try {
        const r2 = await grepLog(p, pattern, {
          ...(max_matches === undefined ? {} : { max_matches }),
          ...(max_kb === undefined ? {} : { max_kb })
        });
        return {
          ok: true as const,
          path: p,
          total_matches: r2.total_matches,
          returned: r2.matches.length,
          scanned_bytes: r2.scanned_bytes,
          truncated: r2.truncated,
          matches: r2.matches
        };
      } catch (err) {
        return {
          ok: false as const,
          error: {
            code: "log_grep_failed",
            message: (err as Error).message,
            details: { path: p, pattern }
          }
        };
      }
    }
  );

  r.define(
    "ksp_log_clear_marker",
    "Set an in-memory marker at the current Player.log byte offset. Subsequent calls to `ksp_log_since_marker` only return text written after this point.",
    {
      override_path: z.string().optional()
    },
    async ({ override_path }) => {
      const p = override_path && override_path.trim() !== "" ? override_path : kspLogPath();
      try {
        const stat = await fs.stat(p);
        marker = { byte_offset: stat.size, set_at_ms: Date.now() };
        return {
          ok: true as const,
          path: p,
          byte_offset: marker.byte_offset,
          set_at_ms: marker.set_at_ms
        };
      } catch {
        marker = { byte_offset: 0, set_at_ms: Date.now() };
        return {
          ok: true as const,
          path: p,
          byte_offset: 0,
          set_at_ms: marker.set_at_ms,
          note: "file did not exist when marker was set; subsequent reads start from offset 0"
        };
      }
    }
  );

  r.define(
    "ksp_log_since_marker",
    "Return everything written to Player.log since the last `ksp_log_clear_marker` call. If no marker has been set yet, behaves as if the marker were placed at the current EOF.",
    {
      override_path: z.string().optional(),
      max_kb: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Cap on bytes returned in this call. Defaults to 256. The marker is NOT advanced - call clear_marker again to reset."
        )
    },
    async ({ override_path, max_kb }) => {
      const p = override_path && override_path.trim() !== "" ? override_path : kspLogPath();
      try {
        const r2 = await tailSinceMarker(p, marker, {
          ...(max_kb === undefined ? {} : { max_kb })
        });
        return {
          ok: true as const,
          path: p,
          marker_set: marker !== null,
          start_offset: r2.start_offset,
          end_offset: r2.end_offset,
          bytes: r2.bytes,
          truncated: r2.truncated,
          count: r2.entries.length,
          entries: r2.entries
        };
      } catch (err) {
        return {
          ok: false as const,
          error: {
            code: "log_since_marker_failed",
            message: (err as Error).message,
            details: { path: p }
          }
        };
      }
    }
  );

  r.define(
    "ksp_log_marker_status",
    "Inspect the in-memory marker (byte offset, set timestamp). Useful for debugging when log_since_marker returns less than expected.",
    {},
    () => {
      if (!marker) return { ok: true as const, marker_set: false };
      return {
        ok: true as const,
        marker_set: true,
        byte_offset: marker.byte_offset,
        set_at_ms: marker.set_at_ms
      };
    }
  );
}
