import { z } from "zod";

import type { ToolContext, ToolRegistrar } from "../registrar.js";
import { RecorderRegistry, type RecorderSession } from "./registry.js";
import {
  clearSession,
  installAndStart,
  stopSession,
  uninstall,
  pickRecorderCpu,
  type InstallContext
} from "./installer.js";
import {
  dumpFromFs,
  parseCsv,
  readStatusFromFs,
  tailFromFs,
  type DumpFormat
} from "./tail.js";
import { promises as fs } from "node:fs";

const channelShape = z.object({
  name: z
    .string()
    .min(1)
    .describe("Identifier used in the CSV header. `[A-Za-z0-9_]+`."),
  expr: z
    .string()
    .min(1)
    .describe(
      "kerboscript expression evaluated each frame; wrapped in `(...):TOSTRING`."
    )
});

/**
 * Wire up the 8 `kos_recorder_*` tools. The registry is constructed once
 * per server build and shared by every tool through the closure.
 */
export function registerRecorderTools(r: ToolRegistrar, ctx: ToolContext): void {
  const registry = new RecorderRegistry();
  const installCtx = (): InstallContext => ({
    session: ctx.session,
    archiveRoot: ctx.archiveRoot,
    registry
  });

  // Hydrate from disk, but don't block tool registration if the index is
  // missing or unreadable.
  if (ctx.archiveRoot) {
    void registry.loadFromArchive(ctx.archiveRoot);
  }

  r.define(
    "kos_recorder_install_and_start",
    "Generate a recorder boot script for the given channels, deploy it onto a recorder kOSProcessor, activate it, and wait until the recorder writes its READY status.",
    {
      recorder_cpu_tag: z
        .string()
        .optional()
        .describe(
          "Tag of the recorder kOSProcessor. When omitted we pick a non-active CPU on the active vessel."
        ),
      channels: z
        .array(channelShape)
        .min(1)
        .describe(
          "Channels to log. `name` becomes the CSV column; `expr` is statically expanded into the boot script."
        ),
      schedule_hz: z
        .number()
        .positive()
        .optional()
        .describe("Sample rate in Hz. Defaults to 5."),
      ring_size_bytes: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Local-disk ring buffer size hint (bytes). v0 always writes direct to archive; this value is recorded in the registry only."
        ),
      flush_to_archive: z
        .boolean()
        .optional()
        .describe(
          "Reserved for the local-ring + archive-flush mode. v0 always flushes (writes go directly to archive). Defaults to true."
        ),
      on_existing: z
        .enum(["replace", "stop_existing", "error"])
        .optional()
        .describe(
          "Behaviour when the requested session_id already has a registered recorder. Defaults to 'replace'."
        ),
      session_id: z
        .string()
        .optional()
        .describe(
          "Optional explicit session id (`[A-Za-z0-9_-]+`). Auto-generated from the timestamp if omitted."
        )
    },
    async (input) => {
      const r2 = await installAndStart(installCtx(), {
        recorderCpuTag: input.recorder_cpu_tag,
        channels: input.channels,
        scheduleHz: input.schedule_hz ?? 5,
        ringSizeBytes: input.ring_size_bytes ?? 600,
        flushToArchive: input.flush_to_archive ?? true,
        onExisting: input.on_existing ?? "replace",
        sessionId: input.session_id
      });
      if (!r2.ok) return r2;
      const s = r2.session;
      return {
        ok: true,
        session_id: s.id,
        recorder_cpu_tag: s.recorder_cpu_tag,
        data_path: s.data_path,
        cmd_path: s.cmd_path,
        status_path: s.status_path,
        data_fs_path: s.data_fs_path,
        used_archive_fs: !!s.data_fs_path
      };
    }
  );

  r.define(
    "kos_recorder_tail",
    "Read recorder rows newer than `since_t`. Reads the CSV directly from the archive disk (does not occupy telnet).",
    {
      session_id: z.string().describe("Session id returned by install_and_start."),
      since_t: z
        .number()
        .optional()
        .describe("Filter: only rows whose `t` (TIME:SECONDS) is > this value."),
      limit: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Cap on returned rows (most recent kept).")
    },
    async ({ session_id, since_t, limit }) => {
      const session = registry.get(session_id);
      if (!session) return missingSession(session_id);
      if (!session.data_fs_path) {
        return notSupportedTelnetTail();
      }
      const r2 = await tailFromFs(session.data_fs_path, {
        sinceT: since_t,
        limit
      });
      return {
        ok: true,
        rows: r2.rows,
        latest_t: r2.latest_t,
        total_rows: r2.total_rows,
        bytes: r2.bytes
      };
    }
  );

  r.define(
    "kos_recorder_dump",
    "Return the full recorder data set in csv / json / ndjson form.",
    {
      session_id: z.string(),
      format: z
        .enum(["csv", "json", "ndjson"])
        .optional()
        .describe("Output format. Defaults to 'csv'."),
      since: z
        .number()
        .optional()
        .describe("Filter: only rows whose `t` is > this value.")
    },
    async ({ session_id, format, since }) => {
      const session = registry.get(session_id);
      if (!session) return missingSession(session_id);
      if (!session.data_fs_path) return notSupportedTelnetTail();
      const fmt: DumpFormat = format ?? "csv";
      const r2 = await dumpFromFs(session.data_fs_path, fmt, since);
      return {
        ok: true,
        content: r2.content,
        format: r2.format,
        total_rows: r2.total_rows,
        bytes: r2.bytes
      };
    }
  );

  r.define(
    "kos_recorder_status",
    "Inspect the live status of a recorder session: state (starting/running/stopped/error), frame count, latest_t, data_bytes.",
    {
      session_id: z.string()
    },
    async ({ session_id }) => {
      const session = registry.get(session_id);
      if (!session) return missingSession(session_id);
      if (session.status_fs_path) {
        const status = await readStatusFromFs(session.status_fs_path);
        let frames = 0;
        let latestT = 0;
        let dataBytes = 0;
        if (session.data_fs_path) {
          try {
            const raw = await fs.readFile(session.data_fs_path, "utf-8");
            const parsed = parseCsv(raw);
            frames = parsed.rows.length;
            latestT = parsed.latest_t;
            dataBytes = Buffer.byteLength(raw, "utf-8");
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
              return {
                ok: false,
                error: {
                  code: "fs_read_failed",
                  message: (err as Error).message
                }
              };
            }
          }
        }
        // Reconcile the registry's notion of state so list_sessions stays accurate.
        registry.patch(session_id, { state: status.state === "unknown" ? session.state : status.state });
        return {
          ok: true,
          state: status.state,
          frames,
          latest_t: latestT,
          data_bytes: dataBytes,
          latest_event_t: status.latest_event_t
        };
      }
      return {
        ok: true,
        state: session.state,
        frames: 0,
        latest_t: 0,
        data_bytes: 0,
        note: "no archive root configured; status is approximate"
      };
    }
  );

  r.define(
    "kos_recorder_stop",
    "Mark the recorder for graceful shutdown by writing `{stop:true}` into cmd.json. The boot loop polls cmd.json once per second.",
    {
      session_id: z.string()
    },
    async ({ session_id }) => {
      const session = registry.get(session_id);
      if (!session) return missingSession(session_id);
      const r2 = await stopSession(installCtx(), session);
      if (!r2.ok) {
        return {
          ok: false,
          error: { code: "stop_failed", message: r2.error ?? "unknown", details: { via: r2.via } }
        };
      }
      return { ok: true, via: r2.via };
    }
  );

  r.define(
    "kos_recorder_clear",
    "Reset the data CSV by writing `{clear:true}` into cmd.json. The boot loop deletes data.csv, recreates it with the header, and acks by overwriting cmd.json with `{state:'running'}`.",
    {
      session_id: z.string()
    },
    async ({ session_id }) => {
      const session = registry.get(session_id);
      if (!session) return missingSession(session_id);
      const r2 = await clearSession(installCtx(), session);
      if (!r2.ok) {
        return {
          ok: false,
          error: { code: "clear_failed", message: r2.error ?? "unknown", details: { via: r2.via } }
        };
      }
      return { ok: true, via: r2.via };
    }
  );

  r.define(
    "kos_recorder_uninstall",
    "Stop the recorder, clear BOOTFILENAME on the recorder CPU, delete the archive directory, and forget the session.",
    {
      session_id: z.string(),
      recorder_cpu_tag: z
        .string()
        .optional()
        .describe("Override the CPU tag if it differs from the one in the registry.")
    },
    async ({ session_id, recorder_cpu_tag }) => {
      const session = registry.get(session_id);
      if (!session) return missingSession(session_id);
      const r2 = await uninstall(installCtx(), session, {
        recorderCpuTag: recorder_cpu_tag
      });
      return r2.ok
        ? { ok: true, removed: session_id }
        : { ok: false, error: { code: "uninstall_failed", message: r2.error ?? "unknown" } };
    }
  );

  r.define(
    "kos_recorder_list_sessions",
    "List every recorder session known to this MCP instance (in-memory plus archive index).",
    {},
    async () => {
      const sessions = registry.list().map((s) => ({
        id: s.id,
        state: s.state,
        created_at: s.created_at,
        recorder_cpu_tag: s.recorder_cpu_tag,
        channels: s.channels,
        hz: s.hz,
        data_path: s.data_path,
        data_fs_path: s.data_fs_path
      }));
      return { ok: true, sessions, count: sessions.length };
    }
  );
}

function missingSession(id: string) {
  return {
    ok: false as const,
    error: {
      code: "unknown_session",
      message: `no recorder session with id ${JSON.stringify(id)}`
    }
  };
}

function notSupportedTelnetTail() {
  return {
    ok: false as const,
    error: {
      code: "no_archive_root",
      message:
        "tail/dump require fs access to the archive volume; configure archive.ksp_install_dir for free direct-read tailing."
    }
  };
}

// Re-export for tests.
export { pickRecorderCpu };
export type { RecorderSession };
