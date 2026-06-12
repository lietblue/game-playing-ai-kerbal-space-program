import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";

import type { ToolContext, ToolRegistrar } from "../registrar.js";
import { formatKerboscript } from "./format.js";
import { lintKerboscript } from "./lint.js";

/**
 * Wire up `kos_authoring_*` tools. These never touch telnet - they operate
 * purely on text the agent supplies (or pulls from the archive volume).
 */
export function registerAuthoringTools(r: ToolRegistrar, _ctx: ToolContext): void {
  r.define(
    "kos_authoring_lint",
    "Run the kerboscript static linter against an in-memory snippet. Returns a list of diagnostics with stable error codes (`unbalanced_brace`, `missing_period`, `unterminated_string`, `undeclared_variable`, `cooked_steering_trigger`, etc).",
    {
      code: z.string().describe("Kerboscript source to lint."),
      max_diagnostics: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Cap on the number of diagnostics returned. Defaults to 200.")
    },
    ({ code, max_diagnostics }) => {
      const diags = lintKerboscript(code, {
        ...(max_diagnostics === undefined ? {} : { max_diagnostics })
      });
      return {
        ok: true as const,
        diagnostic_count: diags.length,
        error_count: diags.filter((d) => d.severity === "error").length,
        warning_count: diags.filter((d) => d.severity === "warning").length,
        info_count: diags.filter((d) => d.severity === "info").length,
        diagnostics: diags
      };
    }
  );

  r.define(
    "kos_authoring_format",
    "Pretty-print kerboscript: uppercase keywords, 2-space indent, `}` on its own line, statements terminated with `.`, and strings/comments preserved. The formatter is idempotent.",
    {
      code: z.string().describe("Kerboscript source to format."),
      indent_size: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Spaces per indent level. Defaults to 2."),
      use_tabs: z
        .boolean()
        .optional()
        .describe("Use a literal tab character per indent level instead of spaces.")
    },
    ({ code, indent_size, use_tabs }) => {
      const formatted = formatKerboscript(code, {
        ...(indent_size === undefined ? {} : { indent_size }),
        ...(use_tabs === undefined ? {} : { use_tabs })
      });
      return {
        ok: true as const,
        formatted,
        bytes_in: Buffer.byteLength(code, "utf-8"),
        bytes_out: Buffer.byteLength(formatted, "utf-8")
      };
    }
  );

  r.define(
    "kos_authoring_lint_file",
    "Read a file from the archive volume (or any local path) and lint it. Useful before re-uploading a recently edited script.",
    {
      path: z
        .string()
        .describe(
          "Local-disk path to a `.ks` file. If `archive_relative` is true, this is resolved relative to the configured archive root."
        ),
      archive_relative: z
        .boolean()
        .optional()
        .describe(
          "When true, treat `path` as relative to the archive root (`<KSP>/Ships/Script/`)."
        ),
      max_diagnostics: z.number().int().positive().optional()
    },
    async ({ path: rawPath, archive_relative, max_diagnostics }, ctx) => {
      const resolved = resolvePath(ctx.archiveRoot, rawPath, !!archive_relative);
      if (!resolved.ok) return resolved;
      try {
        const content = await fs.readFile(resolved.path, "utf-8");
        const diags = lintKerboscript(content, {
          ...(max_diagnostics === undefined ? {} : { max_diagnostics })
        });
        return {
          ok: true as const,
          path: resolved.path,
          bytes: Buffer.byteLength(content, "utf-8"),
          diagnostic_count: diags.length,
          error_count: diags.filter((d) => d.severity === "error").length,
          warning_count: diags.filter((d) => d.severity === "warning").length,
          info_count: diags.filter((d) => d.severity === "info").length,
          diagnostics: diags
        };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        return {
          ok: false as const,
          error: {
            code: code === "ENOENT" ? "file_not_found" : "lint_file_failed",
            message: (err as Error).message,
            details: { path: resolved.path }
          }
        };
      }
    }
  );
}

function resolvePath(
  archiveRoot: string | null,
  rawPath: string,
  archiveRelative: boolean
):
  | { ok: true; path: string }
  | {
      ok: false;
      error: { code: string; message: string; details?: unknown };
    } {
  if (archiveRelative) {
    if (!archiveRoot) {
      return {
        ok: false,
        error: {
          code: "no_archive_root",
          message:
            "archive_relative=true requires archive.ksp_install_dir to be configured (or auto-detected)"
        }
      };
    }
    const cleaned = rawPath.replace(/^[\\/]+/, "").replace(/\\/g, "/");
    return { ok: true, path: path.join(archiveRoot, cleaned) };
  }
  return { ok: true, path: rawPath };
}
