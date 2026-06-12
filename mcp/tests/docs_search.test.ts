import { describe, expect, it } from "vitest";
import MiniSearch from "minisearch";

import { BM25_FIELDS, BM25_OPTIONS } from "../src/docs/bm25_options.js";
import type { DocEntry, ExampleBlock } from "../src/docs/parser.js";
import { Searcher } from "../src/docs/search.js";
import { DocsStore } from "../src/docs/store.js";
import { VectorStore } from "../src/docs/vectors.js";
import type { Embedder } from "../src/docs/embedder.js";

function makeEntries(): DocEntry[] {
  return [
    {
      id: "structure:Vessel",
      kind: "structure",
      name: "Vessel",
      slug: "structures/vessels/vessel",
      section_path: ["Vessel"],
      description: "A vessel in flight; the running CPU's ship.",
      examples: [],
      see_also: []
    },
    {
      id: "attribute:Vessel:ALTITUDE",
      kind: "attribute",
      name: "ALTITUDE",
      parent: "Vessel",
      slug: "structures/vessels/vessel",
      section_path: ["Vessel"],
      description: "Current altitude above sea level.",
      type: "scalar (m)",
      access: "get",
      examples: [],
      see_also: []
    },
    {
      id: "keyword:QUICKSAVE",
      kind: "keyword",
      name: "QUICKSAVE",
      slug: "commands/general",
      section_path: ["Quicksave"],
      description: "Save the current game state via the quicksave system.",
      examples: ["quicksave."],
      see_also: []
    },
    {
      id: "function:RANDOM",
      kind: "function",
      name: "RANDOM",
      slug: "math/random",
      section_path: ["Random"],
      description: "Returns a random scalar between 0 and 1.",
      examples: [],
      see_also: []
    }
  ];
}

function buildBm25(entries: DocEntry[]): MiniSearch {
  const ms = new MiniSearch({ fields: [...BM25_FIELDS], ...BM25_OPTIONS });
  ms.addAll(
    entries.map((e) => ({
      id: e.id,
      kind: e.kind,
      name: e.name,
      parent: e.parent ?? "",
      slug: e.slug,
      section_path: e.section_path.join(" / "),
      description: e.description,
      code: e.examples.join("\n"),
      signature: e.signature ?? ""
    }))
  );
  return ms;
}

/** Fake embedder that returns vectors based on a manual keyword map. */
function fakeEmbedder(entries: DocEntry[]): {
  emb: Embedder;
  vectors: VectorStore;
} {
  const dim = 4;
  const profiles: Record<string, number[]> = {
    "structure:Vessel": [1, 0, 0, 0],
    "attribute:Vessel:ALTITUDE": [0, 1, 0, 0],
    "keyword:QUICKSAVE": [0, 0, 1, 0],
    "function:RANDOM": [0, 0, 0, 1]
  };
  const all = entries.map((e) => ({
    id: e.id,
    vector: new Float32Array(profiles[e.id] ?? [0, 0, 0, 0])
  }));
  const vectors = VectorStore.fromEntries(all);

  // The embedder maps queries to the same axes via simple substring matches so
  // semantic search has something deterministic to chew on.
  const emb: Embedder = {
    dim,
    model: "fake",
    async embedBatch(texts: string[]) {
      return texts.map((t) => {
        const v = new Float32Array(dim);
        const s = t.toLowerCase();
        if (s.includes("vessel")) v[0] = 1;
        if (s.includes("altitude")) v[1] = 1;
        if (s.includes("quicksave") || s.includes("save")) v[2] = 1;
        if (s.includes("random")) v[3] = 1;
        return v;
      });
    },
    async close() {}
  };
  return { emb, vectors };
}

describe("Searcher (lex / sem / hybrid)", () => {
  const entries = makeEntries();
  const bm25 = buildBm25(entries);
  const { emb, vectors } = fakeEmbedder(entries);
  const store = new DocsStore({
    meta: {
      schema_version: 1,
      build_time: "test",
      model: "fake",
      entry_count: entries.length,
      example_count: 0,
      embedding_dim: 4,
      embedding_status: "ok"
    },
    entries,
    examples: [] as ExampleBlock[],
    bm25,
    vectors
  });

  it("lex mode finds QUICKSAVE by exact name", async () => {
    const searcher = new Searcher({ store, embedder: null });
    const hits = await searcher.search({ query: "QUICKSAVE", mode: "lex", topK: 3 });
    expect(hits[0]!.id).toBe("keyword:QUICKSAVE");
    expect(hits[0]!.matched_by).toBe("lex");
  });

  it("sem mode reranks by vector similarity for fuzzy phrasing", async () => {
    const searcher = new Searcher({ store, embedder: emb });
    const hits = await searcher.search({
      query: "save the game state",
      mode: "sem",
      topK: 2
    });
    expect(hits[0]!.id).toBe("keyword:QUICKSAVE");
    expect(hits[0]!.matched_by).toBe("sem");
  });

  it("hybrid blends lex recall + semantic rerank", async () => {
    const searcher = new Searcher({ store, embedder: emb });
    const hits = await searcher.search({
      query: "quicksave",
      mode: "hybrid",
      topK: 3
    });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.id).toBe("keyword:QUICKSAVE");
    expect(hits[0]!.matched_by).toBe("hybrid");
  });

  it("category filter excludes off-kind results", async () => {
    const searcher = new Searcher({ store, embedder: null });
    const hits = await searcher.search({
      query: "vessel",
      mode: "lex",
      category: "attribute",
      topK: 5
    });
    for (const h of hits) expect(h.kind).toBe("attribute");
  });
});
