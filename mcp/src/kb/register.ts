import { z } from "zod";

import type { ToolContext, ToolRegistrar } from "../registrar.js";
import { KbError, KbStore } from "./store.js";

/**
 * Wire up `kos_kb_*` tools. The store is constructed lazily on the first
 * call so that MCP startup does not fail when the archive root is missing -
 * we want the server to come up and surface the error per-tool instead.
 */
export function registerKbTools(r: ToolRegistrar, ctx: ToolContext): void {
  const getStore = (): KbStore | null => {
    if (!ctx.archiveRoot) return null;
    return new KbStore(ctx.archiveRoot);
  };

  const noArchive = () => ({
    ok: false as const,
    error: {
      code: "no_archive_root",
      message:
        "kos.kb requires an archive root - configure archive.ksp_install_dir (or let auto-detect find one) to enable knowledge-base storage."
    }
  });

  r.define(
    "kos_kb_write",
    "Write or update a knowledge-base topic. Stored as `<archive>/kb/<topic>.md` plus an index entry. Topic must match `[a-zA-Z0-9_-]+`, max 60 chars.",
    {
      topic: z.string().describe("Topic identifier (`[a-zA-Z0-9_-]+`, max 60 chars). Doubles as the markdown filename."),
      content: z.string().describe("Markdown body."),
      tags: z
        .array(z.string())
        .optional()
        .describe("Free-form tags for later filtering. Max 32 entries are kept."),
      summary: z
        .string()
        .optional()
        .describe("One-line summary shown in `kos_kb_list`. Truncated to 500 chars."),
      mode: z
        .enum(["create", "update", "append"])
        .optional()
        .describe(
          "`create` errors if the topic exists. `update` (default) replaces. `append` concatenates with a blank-line separator."
        )
    },
    async ({ topic, content, tags, summary, mode }) => {
      const store = getStore();
      if (!store) return noArchive();
      try {
        const r2 = await store.write({
          topic,
          content,
          ...(tags === undefined ? {} : { tags }),
          ...(summary === undefined ? {} : { summary }),
          ...(mode === undefined ? {} : { mode })
        });
        return {
          ok: true as const,
          topic: r2.topic,
          fs_path: r2.fs_path,
          bytes: r2.bytes,
          created: r2.created,
          mode: r2.mode
        };
      } catch (err) {
        return toolError(err);
      }
    }
  );

  r.define(
    "kos_kb_read",
    "Read a knowledge-base topic. Returns the markdown body plus its index metadata.",
    {
      topic: z.string()
    },
    async ({ topic }) => {
      const store = getStore();
      if (!store) return noArchive();
      try {
        const r2 = await store.read(topic);
        return {
          ok: true as const,
          topic: r2.topic,
          content: r2.content,
          fs_path: r2.fs_path,
          entry: r2.entry
        };
      } catch (err) {
        return toolError(err);
      }
    }
  );

  r.define(
    "kos_kb_list",
    "List knowledge-base entries from the index, optionally filtered by tag and capped by limit. Sorted newest-updated first.",
    {
      tag: z
        .string()
        .optional()
        .describe("Case-insensitive exact-match tag filter."),
      limit: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Max entries returned. No default - returns everything when omitted.")
    },
    async ({ tag, limit }) => {
      const store = getStore();
      if (!store) return noArchive();
      try {
        const entries = await store.list({
          ...(tag === undefined ? {} : { tag }),
          ...(limit === undefined ? {} : { limit })
        });
        return { ok: true as const, count: entries.length, entries };
      } catch (err) {
        return toolError(err);
      }
    }
  );

  r.define(
    "kos_kb_delete",
    "Delete a knowledge-base topic (markdown file + index entry). Idempotent: returns `removed:false` when the topic was not present.",
    {
      topic: z.string()
    },
    async ({ topic }) => {
      const store = getStore();
      if (!store) return noArchive();
      try {
        const r2 = await store.delete(topic);
        return { ok: true as const, ...r2 };
      } catch (err) {
        return toolError(err);
      }
    }
  );

  r.define(
    "kos_kb_search",
    "Plain regex grep over every knowledge-base entry. Returns one row per matching line.",
    {
      query: z.string().describe("JS regex source. The match is case-insensitive."),
      max_matches: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Cap on total returned matches. Default 200.")
    },
    async ({ query, max_matches }) => {
      const store = getStore();
      if (!store) return noArchive();
      try {
        const matches = await store.search(query);
        const max = max_matches ?? 200;
        const trimmed = matches.length > max ? matches.slice(0, max) : matches;
        return {
          ok: true as const,
          query,
          total_matches: matches.length,
          returned: trimmed.length,
          matches: trimmed
        };
      } catch (err) {
        return toolError(err);
      }
    }
  );
}

function toolError(err: unknown) {
  if (err instanceof KbError) {
    return {
      ok: false as const,
      error: { code: err.code, message: err.message }
    };
  }
  return {
    ok: false as const,
    error: {
      code: "kb_failed",
      message: (err as Error)?.message ?? String(err)
    }
  };
}
