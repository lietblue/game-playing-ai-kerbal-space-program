/**
 * In-memory representation of the docs index.
 *
 * Owns:
 *  - the entry table (DocEntry by id)
 *  - the example table (ExampleBlock by id)
 *  - the lexical index (MiniSearch instance, optional)
 *  - the vector index (VectorStore, optional)
 *  - secondary lookups (slug → topic id, parent → children, name → ids)
 *
 * The index is built once by `index_build.ts` and reloaded by
 * `index_load.ts`. Search/inspect tools operate purely on this store.
 */

import type MiniSearch from "minisearch";

import type { DocEntry, DocEntryKind, ExampleBlock } from "./parser.js";
import type { VectorStore } from "./vectors.js";

export interface IndexMeta {
  schema_version: number;
  build_time: string;
  model: string;
  entry_count: number;
  example_count: number;
  embedding_dim: number;
  embedding_status: "ok" | "skipped";
  embedding_skip_reason?: string;
}

export const INDEX_SCHEMA_VERSION = 1;

export interface DocsStoreOptions {
  meta: IndexMeta;
  entries: DocEntry[];
  examples: ExampleBlock[];
  bm25?: MiniSearch | null;
  vectors?: VectorStore | null;
}

export class DocsStore {
  readonly meta: IndexMeta;
  readonly entries: Map<string, DocEntry>;
  readonly examples: Map<string, ExampleBlock>;
  readonly bm25: MiniSearch | null;
  readonly vectors: VectorStore | null;

  /** All entry ids (entries + examples) merged, in insertion order. */
  readonly allIds: string[];

  /** slug → topic entry id. */
  readonly bySlug: Map<string, string>;

  /** parent structure name (uppercased) → child entry ids. */
  readonly byParent: Map<string, string[]>;

  /** UPPERCASE name → entry ids (across all kinds). */
  readonly byName: Map<string, string[]>;

  /** kind → ids. */
  readonly byKind: Map<DocEntryKind, string[]>;

  constructor(opts: DocsStoreOptions) {
    this.meta = opts.meta;
    this.entries = new Map();
    this.examples = new Map();
    this.bm25 = opts.bm25 ?? null;
    this.vectors = opts.vectors ?? null;
    this.allIds = [];
    this.bySlug = new Map();
    this.byParent = new Map();
    this.byName = new Map();
    this.byKind = new Map();

    for (const e of opts.entries) {
      this.entries.set(e.id, e);
      this.allIds.push(e.id);
      indexInto(this.byKind, e.kind, e.id);
      indexInto(this.byName, e.name.toUpperCase(), e.id);
      if (e.parent) indexInto(this.byParent, e.parent.toUpperCase(), e.id);
      if (e.kind === "topic") this.bySlug.set(e.slug, e.id);
    }
    for (const ex of opts.examples) {
      this.examples.set(ex.id, ex);
      this.allIds.push(ex.id);
      indexInto(this.byKind, "example", ex.id);
    }
  }

  /** Resolve an id to either an entry or an example. */
  lookup(id: string): DocEntry | ExampleBlock | null {
    return this.entries.get(id) ?? this.examples.get(id) ?? null;
  }

  /** Search by structure name (case-insensitive), preferring `structure:NAME`. */
  findStructure(name: string): DocEntry | null {
    const id = `structure:${name}`;
    const exact = this.entries.get(id);
    if (exact) return exact;
    const candidates = this.byName.get(name.toUpperCase()) ?? [];
    for (const cid of candidates) {
      const e = this.entries.get(cid);
      if (e && e.kind === "structure") return e;
    }
    return null;
  }

  findFunction(name: string): DocEntry | null {
    const id = `function:${name}`;
    const exact = this.entries.get(id);
    if (exact) return exact;
    const candidates = this.byName.get(name.toUpperCase()) ?? [];
    for (const cid of candidates) {
      const e = this.entries.get(cid);
      if (e && e.kind === "function") return e;
    }
    return null;
  }

  findKeyword(name: string): DocEntry | null {
    const id = `keyword:${name}`;
    const exact = this.entries.get(id);
    if (exact) return exact;
    const candidates = this.byName.get(name.toUpperCase()) ?? [];
    for (const cid of candidates) {
      const e = this.entries.get(cid);
      if (e && e.kind === "keyword") return e;
    }
    return null;
  }

  findMethod(name: string, parent?: string): DocEntry | null {
    if (parent) {
      const id = `method:${parent}:${name}`;
      const m = this.entries.get(id);
      if (m) return m;
    }
    const candidates = this.byName.get(name.toUpperCase()) ?? [];
    const methods = candidates
      .map((id) => this.entries.get(id))
      .filter((e): e is DocEntry => !!e && e.kind === "method");
    if (parent) {
      const target = parent.toUpperCase();
      const m = methods.find((e) => (e.parent ?? "").toUpperCase() === target);
      if (m) return m;
    }
    return methods[0] ?? null;
  }

  findAttribute(name: string, parent?: string): DocEntry | null {
    if (parent) {
      const id = `attribute:${parent}:${name}`;
      const a = this.entries.get(id);
      if (a) return a;
    }
    const candidates = this.byName.get(name.toUpperCase()) ?? [];
    const attrs = candidates
      .map((id) => this.entries.get(id))
      .filter((e): e is DocEntry => !!e && e.kind === "attribute");
    if (parent) {
      const target = parent.toUpperCase();
      const a = attrs.find((e) => (e.parent ?? "").toUpperCase() === target);
      if (a) return a;
    }
    return attrs[0] ?? null;
  }

  /** Resolve a `kind:Parent:NAME` or `kind:NAME` id loosely. */
  findById(id: string): DocEntry | ExampleBlock | null {
    return this.lookup(id);
  }

  /** All entries that share the same topic slug as the given id. */
  siblings(id: string): DocEntry[] {
    const e = this.entries.get(id);
    if (!e) return [];
    return [...this.entries.values()].filter(
      (x) => x.slug === e.slug && x.id !== id
    );
  }
}

function indexInto<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const cur = map.get(key);
  if (cur) cur.push(value);
  else map.set(key, [value]);
}

/**
 * Build the canonical text fed to the embedding model. We deliberately
 * keep this in one place so build + query stay consistent.
 *
 * `ExampleBlock` is identified by the presence of a `code` field rather
 * than by `kind`, since the parser doesn't tag examples with a kind
 * (they live in their own table).
 */
export function buildEmbeddingText(e: DocEntry | ExampleBlock): string {
  if ("code" in e) {
    const ex = e as ExampleBlock;
    return `example ${ex.parent_kind}: ${ex.parent_name}\n${ex.section_path.join(" / ")}\n${ex.code.slice(0, 600)}`;
  }
  const entry = e as DocEntry;
  const head = entry.parent
    ? `${entry.kind}: ${entry.parent}:${entry.name}`
    : `${entry.kind}: ${entry.name}`;
  const desc = (entry.description ?? "").slice(0, 300);
  const firstExampleRaw = entry.examples?.[0];
  const firstExample = firstExampleRaw
    ? firstExampleRaw.split("\n").slice(0, 6).join("\n")
    : "";
  return `${head}\n${entry.section_path.join(" / ")}\n${desc}\n${firstExample}`.trim();
}
