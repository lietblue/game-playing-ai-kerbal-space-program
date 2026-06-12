/**
 * Hybrid search over the docs index.
 *
 * Three modes:
 *   - "lex"    BM25 only via MiniSearch
 *   - "sem"    cosine similarity over MiniLM embeddings
 *   - "hybrid" lex recall (top 30) + semantic rerank (top_k)
 *
 * Category filtering is layered on top of all three modes.
 */

import type { DocEntry, DocEntryKind, ExampleBlock } from "./parser.js";
import type { Embedder } from "./embedder.js";
import type { DocsStore } from "./store.js";

export type SearchMode = "hybrid" | "lex" | "sem";

export type SearchCategory =
  | "all"
  | "structure"
  | "attribute"
  | "method"
  | "function"
  | "keyword"
  | "topic"
  | "example";

export interface SearchOptions {
  query: string;
  topK?: number;
  category?: SearchCategory;
  mode?: SearchMode;
}

export interface SearchHit {
  id: string;
  kind: DocEntryKind;
  name: string;
  parent?: string;
  slug: string;
  signature?: string;
  snippet: string;
  score: number;
  matched_by: SearchMode;
}

export interface SearcherDeps {
  store: DocsStore;
  /** Lazily-initialised embedder; null if semantic search is unavailable. */
  embedder: Embedder | null;
}

export class Searcher {
  constructor(private readonly deps: SearcherDeps) {}

  async search(opts: SearchOptions): Promise<SearchHit[]> {
    const topK = opts.topK ?? 5;
    const category = opts.category ?? "all";
    const mode = opts.mode ?? "hybrid";
    const filter = makeFilter(this.deps.store, category);

    if (mode === "lex" || !this.deps.embedder || !this.deps.store.vectors) {
      return this.lex(opts.query, topK, filter, mode === "lex" ? "lex" : "lex");
    }
    if (mode === "sem") {
      return this.sem(opts.query, topK, filter);
    }
    return this.hybrid(opts.query, topK, filter);
  }

  private lex(
    query: string,
    topK: number,
    filter: (id: string) => boolean,
    matched: SearchMode
  ): SearchHit[] {
    const bm25 = this.deps.store.bm25;
    if (!bm25) return [];
    const raw = bm25.search(query, {
      prefix: true,
      fuzzy: 0.2,
      combineWith: "OR",
      filter: (r: { id: string }) => filter(r.id)
    });
    return raw.slice(0, topK).map((r) => this.toHit(r.id, r.score, matched));
  }

  private async sem(
    query: string,
    topK: number,
    filter: (id: string) => boolean
  ): Promise<SearchHit[]> {
    const vectors = this.deps.store.vectors;
    const emb = this.deps.embedder;
    if (!vectors || !emb) return [];
    const [qv] = await emb.embedBatch([query]);
    if (!qv) return [];
    const hits = vectors.search(qv, topK, filter);
    return hits.map((h) => this.toHit(h.id, h.score, "sem"));
  }

  private async hybrid(
    query: string,
    topK: number,
    filter: (id: string) => boolean
  ): Promise<SearchHit[]> {
    const bm25 = this.deps.store.bm25;
    const vectors = this.deps.store.vectors;
    const emb = this.deps.embedder;
    if (!bm25) return [];
    if (!vectors || !emb) {
      return this.lex(query, topK, filter, "hybrid");
    }

    const recall = Math.max(30, topK * 6);
    const lexHits = bm25.search(query, {
      prefix: true,
      fuzzy: 0.2,
      combineWith: "OR",
      filter: (r: { id: string }) => filter(r.id)
    });
    const recallIds: string[] = [];
    const lexScoreById = new Map<string, number>();
    for (const r of lexHits) {
      if (recallIds.length >= recall) break;
      recallIds.push(r.id);
      lexScoreById.set(r.id, r.score);
    }
    if (!recallIds.length) {
      return this.sem(query, topK, filter);
    }

    const [qv] = await emb.embedBatch([query]);
    if (!qv) return this.lex(query, topK, filter, "hybrid");
    const semScores = vectors.rerank(recallIds, qv);
    // Normalise lex scores to [0,1] across the recall set, then blend.
    const maxLex = Math.max(...recallIds.map((id) => lexScoreById.get(id) ?? 0));
    const blended = semScores.map((s) => {
      const lex = (lexScoreById.get(s.id) ?? 0) / (maxLex || 1);
      const score = 0.65 * s.score + 0.35 * lex;
      return { id: s.id, score };
    });
    blended.sort((a, b) => b.score - a.score);
    return blended.slice(0, topK).map((h) => this.toHit(h.id, h.score, "hybrid"));
  }

  private toHit(id: string, score: number, matched: SearchMode): SearchHit {
    const obj = this.deps.store.lookup(id);
    if (!obj) {
      return {
        id,
        kind: "topic",
        name: id,
        slug: "",
        snippet: "",
        score,
        matched_by: matched
      };
    }
    if ("code" in obj) {
      const ex = obj;
      return {
        id: ex.id,
        kind: "example",
        name: `${ex.parent_kind}:${ex.parent_name}`,
        parent: ex.parent_name,
        slug: ex.slug,
        snippet: ex.code.split("\n").slice(0, 6).join("\n"),
        score,
        matched_by: matched
      };
    }
    const e = obj as DocEntry;
    return {
      id: e.id,
      kind: e.kind,
      name: e.name,
      ...(e.parent ? { parent: e.parent } : {}),
      slug: e.slug,
      ...(e.signature ? { signature: e.signature } : {}),
      snippet: snippet(e),
      score,
      matched_by: matched
    };
  }
}

function snippet(e: DocEntry): string {
  if (e.summary) return e.summary;
  if (!e.description) return "";
  return e.description.slice(0, 220).replace(/\s+/g, " ").trim();
}

function makeFilter(store: DocsStore, category: SearchCategory): (id: string) => boolean {
  if (category === "all") return () => true;
  if (category === "example") return (id) => store.examples.has(id);
  return (id) => {
    const obj = store.lookup(id);
    if (!obj) return false;
    if ("code" in obj) return false; // example object, but category is not "example"
    return obj.kind === category;
  };
}

/** Filter helper available to other tools (related/list_examples). */
export { makeFilter };

/** Type re-exports used by the registrar layer. */
export type { ExampleBlock };
