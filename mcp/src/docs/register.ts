/**
 * Wire up the `kos_docs_*` namespace.
 *
 * The DocsService is built once (per buildServer invocation) and shared
 * across every tool through the closure. Loading the on-disk index is
 * fired off in the background so server startup is not blocked even when
 * the index is missing or malformed.
 */

import { z } from "zod";

import type { ToolContext, ToolRegistrar } from "../registrar.js";
import { DocsService } from "./service.js";
import { renderEntryMarkdown } from "./render.js";
import { symbolAt } from "./symbol_at.js";
import type { DocEntry, ExampleBlock } from "./parser.js";
import type { DocsStore } from "./store.js";

const SEARCH_MODE_VALUES = ["hybrid", "lex", "sem"] as const;
const CATEGORY_VALUES = [
  "all",
  "structure",
  "attribute",
  "method",
  "function",
  "keyword",
  "topic",
  "example"
] as const;

export function registerDocsTools(r: ToolRegistrar, _ctx: ToolContext): void {
  const svc = new DocsService();
  // Fire-and-forget background load. Failures land in `getStatus()`.
  void svc.startLoad();

  const requireStore = async () => {
    const store = await svc.ensureReady();
    if (!store) return { ok: false as const, error: indexNotReadyError(svc) };
    return { ok: true as const, store };
  };

  r.define(
    "kos_docs_search",
    "Hybrid kOS docs search. mode='hybrid' (default) does BM25 recall (top 30) then semantic rerank with all-MiniLM-L6-v2; mode='lex' is BM25 only; mode='sem' is pure cosine. Set category to filter by entry kind.",
    {
      query: z.string().min(1).describe("Free-text query."),
      top_k: z.number().int().positive().max(50).optional(),
      category: z.enum(CATEGORY_VALUES).optional(),
      mode: z.enum(SEARCH_MODE_VALUES).optional()
    },
    async ({ query, top_k, category, mode }) => {
      const ready = await requireStore();
      if (!ready.ok) return ready.error;
      const hits = await svc.runSearch({
        query,
        ...(top_k !== undefined ? { topK: top_k } : {}),
        ...(category ? { category } : {}),
        ...(mode ? { mode } : {})
      });
      if (!hits) return indexNotReadyError(svc);
      return { ok: true, query, mode: mode ?? "hybrid", count: hits.length, hits };
    }
  );

  r.define(
    "kos_docs_get_topic",
    "Return the full markdown of a topic (file-level entry) given its slug, eg `general/telnet`.",
    {
      slug: z.string().min(1).describe("File slug, eg `structures/vessels/vessel`.")
    },
    async ({ slug }) => {
      const ready = await requireStore();
      if (!ready.ok) return ready.error;
      const id = ready.store.bySlug.get(slug);
      const topic = id ? ready.store.entries.get(id) : null;
      if (!topic) return notFound("topic", slug);
      const children = ready.store
        .siblings(topic.id)
        .filter((e) => e.kind !== "topic");
      return {
        ok: true,
        slug,
        topic: serializeEntry(topic),
        markdown: renderEntryMarkdown(topic, children),
        child_count: children.length
      };
    }
  );

  r.define(
    "kos_docs_get_structure",
    "Return a full structure with its attributes, methods, and inherited siblings.",
    {
      name: z.string().min(1).describe("Structure name (case-insensitive), eg `Vessel`.")
    },
    async ({ name }) => {
      const ready = await requireStore();
      if (!ready.ok) return ready.error;
      const struct = ready.store.findStructure(name);
      if (!struct) return notFound("structure", name);
      const members = collectMembers(ready.store, struct.name);
      return {
        ok: true,
        structure: serializeEntry(struct),
        attributes: members.attributes.map(serializeEntry),
        methods: members.methods.map(serializeEntry),
        markdown: renderEntryMarkdown(struct, [
          ...members.attributes,
          ...members.methods
        ])
      };
    }
  );

  r.define(
    "kos_docs_get_method",
    "Return a method definition. Provide `parent` to disambiguate (`Vessel:STAGEDELTAV`).",
    {
      name: z.string().min(1),
      parent: z.string().optional()
    },
    async ({ name, parent }) => {
      const ready = await requireStore();
      if (!ready.ok) return ready.error;
      const m = ready.store.findMethod(name, parent);
      if (!m) return notFound("method", parent ? `${parent}:${name}` : name);
      return {
        ok: true,
        method: serializeEntry(m),
        markdown: renderEntryMarkdown(m, [])
      };
    }
  );

  r.define(
    "kos_docs_get_function",
    "Return a global function definition (eg `ABS`, `ROUND`).",
    {
      name: z.string().min(1)
    },
    async ({ name }) => {
      const ready = await requireStore();
      if (!ready.ok) return ready.error;
      const f = ready.store.findFunction(name);
      if (!f) return notFound("function", name);
      return {
        ok: true,
        function: serializeEntry(f),
        markdown: renderEntryMarkdown(f, [])
      };
    }
  );

  r.define(
    "kos_docs_get_keyword",
    "Return a kerboscript keyword/command definition (eg `RUN`, `LOCK`, `WAIT`).",
    {
      name: z.string().min(1)
    },
    async ({ name }) => {
      const ready = await requireStore();
      if (!ready.ok) return ready.error;
      const k = ready.store.findKeyword(name);
      if (!k) return notFound("keyword", name);
      return {
        ok: true,
        keyword: serializeEntry(k),
        markdown: renderEntryMarkdown(k, [])
      };
    }
  );

  r.define(
    "kos_docs_list_examples",
    "List code-block examples. Filter by topic slug or owning structure name.",
    {
      topic: z.string().optional().describe("Slug filter, eg `commands/files`."),
      structure: z
        .string()
        .optional()
        .describe("Structure name filter, eg `Vessel`."),
      limit: z.number().int().positive().max(100).optional()
    },
    async ({ topic, structure, limit }) => {
      const ready = await requireStore();
      if (!ready.ok) return ready.error;
      const all = [...ready.store.examples.values()];
      const max = limit ?? 20;
      const filtered = all.filter((ex) => {
        if (topic && ex.slug !== topic) return false;
        if (structure && ex.parent_name.toUpperCase() !== structure.toUpperCase())
          return false;
        return true;
      });
      return {
        ok: true,
        count: filtered.length,
        examples: filtered.slice(0, max).map(serializeExample)
      };
    }
  );

  r.define(
    "kos_docs_cheatsheet",
    "Compact card: name + one-line summary + first example.",
    {
      topic: z
        .string()
        .min(1)
        .describe("Slug, structure name, or symbol id (eg `Vessel` or `attribute:Vessel:CONTROL`).")
    },
    async ({ topic }) => {
      const ready = await requireStore();
      if (!ready.ok) return ready.error;
      const target = resolveTarget(ready.store, topic);
      if (!target) return notFound("topic/structure", topic);
      const card =
        target.kind === "topic"
          ? topicCheatsheet(ready.store, target)
          : entryCheatsheet(target);
      return { ok: true, ...card };
    }
  );

  r.define(
    "kos_docs_related",
    "Related entries: union of `:see also:` cross-references and same-section siblings.",
    {
      slug: z
        .string()
        .min(1)
        .describe("Topic slug or fully-qualified entry id (eg `attribute:Vessel:CONTROL`)."),
      top_k: z.number().int().positive().max(50).optional()
    },
    async ({ slug, top_k }) => {
      const ready = await requireStore();
      if (!ready.ok) return ready.error;
      const target = resolveTarget(ready.store, slug);
      if (!target) return notFound("entry", slug);
      const related = collectRelated(ready.store, target).slice(0, top_k ?? 10);
      return {
        ok: true,
        target: serializeEntry(target),
        related: related.map((e) => serializeEntry(e))
      };
    }
  );

  r.define(
    "kos_docs_symbol_at",
    "Reverse-resolve a kerboscript symbol at the given (line, col) cursor position. Walks suffix chains like `SHIP:ORBIT:APOAPSIS`.",
    {
      code: z.string(),
      line: z.number().int().min(0).describe("0-based line index."),
      col: z.number().int().min(0).describe("0-based column index.")
    },
    async ({ code, line, col }) => {
      const ready = await requireStore();
      if (!ready.ok) return ready.error;
      const result = symbolAt(ready.store, code, line, col);
      return {
        ok: true,
        token: result.token,
        chain: result.chain,
        hits: result.hits.map((h) => ({
          segment: h.segment,
          index: h.index,
          entry: serializeEntry(h.entry)
        })),
        best: result.best
          ? {
              segment: result.best.segment,
              index: result.best.index,
              entry: serializeEntry(result.best.entry),
              markdown: renderEntryMarkdown(result.best.entry, [])
            }
          : null
      };
    }
  );

  r.define(
    "kos_docs_index_status",
    "Inspect the docs index: whether it's loaded, build_time, model, entry counts.",
    {},
    async () => {
      const status = svc.getStatus();
      const embStatus = svc.embedderStatus();
      const rb = svc.rebuildState();
      if (status.kind !== "ready") {
        return {
          ok: true,
          built: false,
          state: status.kind,
          ...(status.kind !== "uninitialised" && status.kind !== "loading"
            ? { reason: status.reason, index_dir: status.index_dir }
            : {}),
          embedder: embStatus,
          rebuild: rb
        };
      }
      return {
        ok: true,
        built: true,
        state: "ready",
        index_dir: status.index_dir,
        build_time: status.store.meta.build_time,
        entry_count: status.store.meta.entry_count,
        example_count: status.store.meta.example_count,
        model: status.store.meta.model,
        embedding_status: status.store.meta.embedding_status,
        embedding_skip_reason: status.store.meta.embedding_skip_reason ?? null,
        embedder: embStatus,
        rebuild: rb
      };
    }
  );

  r.define(
    "kos_docs_rebuild_index",
    "Trigger a fresh index build in a detached child process. Returns immediately; first build downloads the MiniLM model (~30 MB), expect 1-3 minutes.",
    {},
    async () => {
      const r2 = svc.rebuild();
      if (!r2.ok) {
        return { ok: false, error: { code: "rebuild_failed", message: r2.error } };
      }
      return {
        ok: true,
        pid: r2.pid,
        note: "Build runs in background; poll kos_docs_index_status to track progress."
      };
    }
  );
}

function indexNotReadyError(svc: DocsService) {
  const status = svc.getStatus();
  if (status.kind === "ready") {
    return {
      ok: false as const,
      error: { code: "internal", message: "store ready but ensureReady returned null" }
    };
  }
  if (status.kind === "missing") {
    return {
      ok: false as const,
      error: {
        code: "docs_index_missing",
        message: status.reason,
        details: { index_dir: status.index_dir, fix: "run `npm run docs:build`" }
      }
    };
  }
  if (status.kind === "schema_mismatch") {
    return {
      ok: false as const,
      error: {
        code: "docs_index_schema_mismatch",
        message: status.reason,
        details: {
          index_dir: status.index_dir,
          fix: "run `npm run docs:build` to rebuild against the current schema"
        }
      }
    };
  }
  if (status.kind === "error") {
    return {
      ok: false as const,
      error: {
        code: "docs_index_error",
        message: status.reason,
        details: { index_dir: status.index_dir }
      }
    };
  }
  return {
    ok: false as const,
    error: { code: "docs_index_loading", message: "docs index still loading" }
  };
}

function notFound(kind: string, identifier: string) {
  return {
    ok: false as const,
    error: {
      code: "not_found",
      message: `${kind} '${identifier}' not found in docs index`
    }
  };
}

function serializeEntry(e: DocEntry) {
  return {
    id: e.id,
    kind: e.kind,
    name: e.name,
    parent: e.parent ?? null,
    slug: e.slug,
    section_path: e.section_path,
    signature: e.signature ?? null,
    type: e.type ?? null,
    access: e.access ?? null,
    summary: e.summary ?? null,
    description: e.description,
    examples: e.examples,
    see_also: e.see_also
  };
}

function serializeExample(ex: ExampleBlock) {
  return {
    id: ex.id,
    slug: ex.slug,
    parent_id: ex.parent_id,
    parent_kind: ex.parent_kind,
    parent_name: ex.parent_name,
    section_path: ex.section_path,
    language: ex.language,
    code: ex.code
  };
}

function collectMembers(
  store: DocsStore,
  parentName: string
): { attributes: DocEntry[]; methods: DocEntry[] } {
  const ids = store.byParent.get(parentName.toUpperCase()) ?? [];
  const attributes: DocEntry[] = [];
  const methods: DocEntry[] = [];
  for (const id of ids) {
    const e = store.entries.get(id);
    if (!e) continue;
    if (e.kind === "attribute") attributes.push(e);
    else if (e.kind === "method") methods.push(e);
  }
  return { attributes, methods };
}

function resolveTarget(store: DocsStore, query: string): DocEntry | null {
  // Try as id first.
  const direct = store.entries.get(query);
  if (direct) return direct;
  // Try as slug.
  const slugId = store.bySlug.get(query);
  if (slugId) return store.entries.get(slugId) ?? null;
  // Try as a structure / function / keyword name.
  return (
    store.findStructure(query) ??
    store.findFunction(query) ??
    store.findKeyword(query) ??
    null
  );
}

function topicCheatsheet(store: DocsStore, topic: DocEntry) {
  const symbols = store
    .siblings(topic.id)
    .filter((e) => e.kind !== "topic")
    .slice(0, 10);
  return {
    id: topic.id,
    slug: topic.slug,
    name: topic.name,
    summary: topic.summary ?? "",
    symbols: symbols.map((s) => ({
      id: s.id,
      kind: s.kind,
      name: s.parent ? `${s.parent}:${s.name}` : s.name,
      summary: s.summary ?? ""
    })),
    first_example:
      topic.examples[0] ?? store.siblings(topic.id).flatMap((e) => e.examples)[0] ?? null
  };
}

function entryCheatsheet(entry: DocEntry) {
  return {
    id: entry.id,
    kind: entry.kind,
    name: entry.parent ? `${entry.parent}:${entry.name}` : entry.name,
    slug: entry.slug,
    summary: entry.summary ?? "",
    signature: entry.signature ?? null,
    type: entry.type ?? null,
    first_example: entry.examples[0] ?? null
  };
}

function collectRelated(store: DocsStore, target: DocEntry): DocEntry[] {
  const out: DocEntry[] = [];
  const seen = new Set<string>([target.id]);
  for (const ref of target.see_also) {
    // ref looks like `struct:Vessel`, `attr:Vessel:NAME`, `ref:cpu vessel`, ...
    const idx = ref.indexOf(":");
    if (idx < 0) continue;
    const role = ref.slice(0, idx);
    const tail = ref.slice(idx + 1);
    let cand: DocEntry | null = null;
    if (role === "struct") cand = store.findStructure(tail);
    else if (role === "func") cand = store.findFunction(tail);
    else if (role === "key") cand = store.findKeyword(tail);
    else if (role === "attr" || role === "meth") {
      const parts = tail.split(":");
      if (parts.length === 2) {
        cand =
          role === "attr"
            ? store.findAttribute(parts[1]!, parts[0]!)
            : store.findMethod(parts[1]!, parts[0]!);
      } else {
        cand = role === "attr" ? store.findAttribute(tail) : store.findMethod(tail);
      }
    } else if (role === "ref") {
      const slugId = store.bySlug.get(tail);
      if (slugId) cand = store.entries.get(slugId) ?? null;
    }
    if (cand && !seen.has(cand.id)) {
      seen.add(cand.id);
      out.push(cand);
    }
  }
  for (const sib of store.siblings(target.id)) {
    if (sib.kind === "topic") continue;
    if (seen.has(sib.id)) continue;
    if (sib.section_path.join("/") === target.section_path.join("/")) {
      seen.add(sib.id);
      out.push(sib);
    }
  }
  return out;
}
