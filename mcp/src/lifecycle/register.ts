import { z } from "zod";

import type { ToolContext, ToolRegistrar } from "../registrar.js";
import { kosCompile, kosEval, kosRun, kosTerminate } from "./runner.js";
import { deleteFile, diskStatus, listFiles, powerStatus } from "./volumes.js";
import { readFile as kosReadFile, writeFile as kosWriteFile } from "./transfer.js";

/**
 * Register every `kos_program_*` tool. Behaviour is identical to the
 * pre-refactor implementation; only the surface (ctx-based registrar) changed.
 */
export function registerLifecycleTools(r: ToolRegistrar, _ctx: ToolContext): void {
  r.define(
    "kos_program_eval",
    "Evaluate a single kerboscript expression with PRINT (...) and return the printed value.",
    {
      expression: z
        .string()
        .describe("kerboscript expression. Trailing periods are stripped."),
      timeout_ms: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Override default wait timeout.")
    },
    async ({ expression, timeout_ms }, ctx) => {
      const result = await kosEval(ctx.session, expression, {
        timeoutMs: timeout_ms ?? undefined
      });
      if (!result.ok) {
        return {
          ok: false,
          error: {
            code: result.timed_out ? "eval_timeout" : "eval_failed",
            message: result.timed_out
              ? "expression evaluation timed out"
              : "no prompt observed",
            details: { raw: result.raw }
          }
        };
      }
      return { ok: true, value: result.value, raw: result.raw };
    }
  );

  r.define(
    "kos_program_write_file",
    "Upload a kerboscript file to a kOS volume. Picks fs vs telnet automatically.",
    {
      path: z
        .string()
        .describe("Destination path, e.g. `0:/launch.ks` or `1:/boot/recorder.ks`."),
      code: z.string().describe("File contents (UTF-8)."),
      mode: z
        .enum(["auto", "fs", "telnet"])
        .optional()
        .describe("Force a specific upload strategy."),
      compile: z
        .boolean()
        .optional()
        .describe("When true, run COMPILE on the file after writing it."),
      target_volume: z
        .string()
        .optional()
        .describe(
          "Default volume to use when `path` has no `<vol>:` prefix. Use `0` for archive, `1`/`2`/... for local kOS disks."
        )
    },
    async ({ path, code, mode, compile, target_volume }, ctx) => {
      const result = await kosWriteFile(
        { session: ctx.session, archiveRoot: ctx.archiveRoot },
        path,
        code,
        {
          mode: mode ?? "auto",
          compile: !!compile,
          targetVolume: target_volume ?? "0"
        }
      );
      if (!result.ok) {
        return {
          ok: false,
          error: {
            code: "write_failed",
            message: result.error ?? "unknown write failure",
            details: result
          }
        };
      }
      return {
        ok: true,
        kos_path: result.kos_path,
        bytes: result.bytes,
        strategy: result.strategy,
        compiled_to: result.compiled_to,
        duration_ms: result.duration_ms
      };
    }
  );

  r.define(
    "kos_program_read_file",
    "Read a kerboscript file. For paths on the archive volume we read directly from disk; for local kOS disks we route through telnet.",
    {
      path: z
        .string()
        .describe("Source path, e.g. `0:/launch.ks` or `1:/boot/recorder.ks`.")
    },
    async ({ path }, ctx) => {
      const result = await kosReadFile(
        { session: ctx.session, archiveRoot: ctx.archiveRoot },
        path
      );
      if (!result.ok) {
        return {
          ok: false,
          error: {
            code: "read_failed",
            message: result.error ?? "unknown read failure",
            details: result
          }
        };
      }
      return {
        ok: true,
        kos_path: result.kos_path,
        fs_path: result.fs_path,
        content: result.content,
        strategy: result.strategy,
        duration_ms: result.duration_ms
      };
    }
  );

  r.define(
    "kos_program_list_files",
    "Run `LIST FILES IN <vol>.` and return the parsed table.",
    {
      volume: z
        .union([z.number().int().nonnegative(), z.string()])
        .optional()
        .describe("Volume id (number) or name (string). Defaults to 0 (archive).")
    },
    async ({ volume }, ctx) => {
      const v = volume ?? 0;
      const r2 = await listFiles(ctx.session, v);
      if (!r2.ok) {
        return {
          ok: false,
          error: {
            code: "list_failed",
            message: "no prompt observed",
            details: { raw: r2.raw }
          }
        };
      }
      return { ok: true, volume: v, files: r2.files };
    }
  );

  r.define(
    "kos_program_delete_file",
    "Delete a file or directory via DELETEPATH(...).",
    {
      path: z.string().describe("Absolute kOS path to delete.")
    },
    async ({ path }, ctx) => {
      const r2 = await deleteFile(ctx.session, path);
      if (!r2.ok) {
        return {
          ok: false,
          error: {
            code: "delete_failed",
            message: r2.timed_out ? "timed out" : "no prompt",
            details: { output: r2.output }
          }
        };
      }
      return { ok: true, path };
    }
  );

  r.define(
    "kos_program_run",
    "RUNPATH a saved script. detached=true returns immediately; otherwise we wait for the prompt.",
    {
      path: z.string().describe("Script path, e.g. `0:/launch.ks`."),
      args: z
        .array(z.union([z.string(), z.number(), z.boolean()]))
        .optional()
        .describe("Optional positional arguments forwarded to the script."),
      detached: z
        .boolean()
        .optional()
        .describe(
          "When true, do not wait for the prompt. Combine with watch/recorder for long programs."
        ),
      timeout_ms: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Override default wait timeout.")
    },
    async ({ path, args, detached, timeout_ms }, ctx) => {
      const r2 = await kosRun(ctx.session, path, args ?? [], {
        detached: !!detached,
        timeoutMs: timeout_ms ?? undefined
      });
      if (!r2.ok && !detached) {
        return {
          ok: false,
          error: {
            code: r2.timed_out ? "run_timeout" : "run_failed",
            message: r2.timed_out
              ? "RUNPATH did not return to prompt within timeout"
              : "no prompt observed",
            details: { output: r2.output }
          }
        };
      }
      return { ok: true, detached: !!detached, output: r2.output };
    }
  );

  r.define(
    "kos_program_terminate",
    "Send Ctrl-C to break the currently running script.",
    {},
    (_input, ctx) => {
      kosTerminate(ctx.session);
      return { ok: true };
    }
  );

  r.define(
    "kos_program_compile",
    "Run COMPILE <src> [TO <dst>]. Returns the resolved destination path.",
    {
      src: z.string().describe("Source path, e.g. `0:/launch.ks`."),
      dst: z
        .string()
        .optional()
        .describe("Destination path. Defaults to <src> with .ksm extension."),
      timeout_ms: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Override default wait timeout.")
    },
    async ({ src, dst, timeout_ms }, ctx) => {
      const r2 = await kosCompile(ctx.session, src, dst ?? undefined, {
        timeoutMs: timeout_ms ?? undefined
      });
      if (!r2.ok) {
        return {
          ok: false,
          error: {
            code: r2.timed_out ? "compile_timeout" : "compile_failed",
            message: r2.timed_out
              ? "COMPILE did not return to prompt within timeout"
              : "no prompt observed",
            details: { output: r2.output }
          }
        };
      }
      return { ok: true, src, dst: r2.dst, output: r2.output };
    }
  );

  r.define(
    "kos_program_disk_status",
    "Print capacity and free space for every visible volume.",
    {},
    async (_input, ctx) => {
      const r2 = await diskStatus(ctx.session);
      if (!r2.ok) {
        return {
          ok: false,
          error: {
            code: "disk_status_failed",
            message: "no prompt",
            details: { raw: r2.raw }
          }
        };
      }
      return { ok: true, volumes: r2.volumes };
    }
  );

  r.define(
    "kos_program_power_status",
    "Print the MODE of every kOSProcessor on the active vessel.",
    {},
    async (_input, ctx) => {
      const r2 = await powerStatus(ctx.session);
      if (!r2.ok) {
        return {
          ok: false,
          error: {
            code: "power_status_failed",
            message: "no prompt",
            details: { raw: r2.raw }
          }
        };
      }
      return { ok: true, processors: r2.processors };
    }
  );
}
