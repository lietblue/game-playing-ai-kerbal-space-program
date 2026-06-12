#!/usr/bin/env node
/**
 * One-shot docs index builder.
 *
 *   tsx src/docs/index_build.ts            (dev)
 *   node dist/docs/index_build.js          (after `npm run build`)
 *
 * Reads every `KOS_DOC/_sources/**\/*.rst.txt`, parses it via
 * `parser.ts`, and persists three artefacts under `src/docs/index/`:
 *
 *   entries.json   - DocEntry[] + ExampleBlock[]
 *   bm25.json      - MiniSearch.toJSON()
 *   vectors.bin    - packed Float32 embeddings  (KOSV format)
 *   meta.json      - schema_version, build_time, model, counters
 *
 * Embedding is best-effort: if @xenova/transformers can't load the
 * model (offline, sharp install failure, etc.) the meta records the
 * skip reason and downstream queries fall back to lex-only search.
 */

import path from "node:path";
import { promises as fs } from "node:fs";
import { fileURLToPath } from "node:url";
import MiniSearch from "minisearch";

import { parseRst, type DocEntry, type ExampleBlock } from "./parser.js";
import { BM25_FIELDS, BM25_OPTIONS } from "./bm25_options.js";
import {
  buildEmbeddingText,
  INDEX_SCHEMA_VERSION,
  type IndexMeta
} from "./store.js";
import { VectorStore } from "./vectors.js";
import {
  DEFAULT_EMBED_DIM,
  DEFAULT_EMBED_MODEL,
  EmbedderUnavailable,
  createEmbedder
} from "./embedder.js";

interface BuildOptions {
  rstRoot: string;
  outDir: string;
  cacheDir: string;
  model: string;
  skipEmbedding: boolean;
  batchSize: number;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_DOCS_DIR = path.resolve(HERE);

function defaultOptions(): BuildOptions {
  // SRC_DOCS_DIR is `<repo>/src/docs` in dev (tsx) and `<repo>/dist/docs`
  // when running the compiled output. In both cases we want to write the
  // index into `<repo>/src/docs/index/` so it's reused at runtime by
  // index_load.ts.
  const repoRoot = path.resolve(SRC_DOCS_DIR, "..", "..");
  return {
    rstRoot: path.join(repoRoot, "KOS_DOC", "_sources"),
    outDir: path.join(repoRoot, "src", "docs", "index"),
    cacheDir: path.join(repoRoot, ".cache", "transformers"),
    model: DEFAULT_EMBED_MODEL,
    skipEmbedding: process.env["KOS_DOCS_SKIP_EMBED"] === "1",
    batchSize: 32
  };
}

async function main(): Promise<void> {
  const opts = defaultOptions();
  const t0 = Date.now();
  log(`scan ${opts.rstRoot}`);
  const files = await collectRstFiles(opts.rstRoot);
  log(`found ${files.length} .rst.txt files`);

  const rawEntries: DocEntry[] = [];
  const rawExamples: ExampleBlock[] = [];
  for (const file of files) {
    const slug = toSlug(opts.rstRoot, file);
    const raw = await fs.readFile(file, "utf-8");
    try {
      const parsed = parseRst(raw, slug);
      rawEntries.push(...parsed.entries);
      rawExamples.push(...parsed.examples);
    } catch (err) {
      log(`! parse failed for ${slug}: ${(err as Error).message}`);
    }
  }
  const { entries, mergedCount } = dedupeEntries(rawEntries);
  const examples = dedupeExamples(rawExamples);
  log(
    `parsed: ${entries.length} entries (${mergedCount} merged), ${examples.length} examples in ${
      Date.now() - t0
    } ms`
  );

  await fs.mkdir(opts.outDir, { recursive: true });
  await fs.writeFile(
    path.join(opts.outDir, "entries.json"),
    JSON.stringify({ entries, examples })
  );
  log(`wrote entries.json (${entries.length} entries, ${examples.length} examples)`);

  const bm25 = buildBm25(entries, examples);
  await fs.writeFile(
    path.join(opts.outDir, "bm25.json"),
    JSON.stringify(bm25.toJSON())
  );
  log(`wrote bm25.json (${countTerms(bm25)} terms)`);

  let embeddingStatus: "ok" | "skipped" = "skipped";
  let embeddingDim = DEFAULT_EMBED_DIM;
  let embeddingSkipReason: string | undefined;

  if (opts.skipEmbedding) {
    embeddingSkipReason = "KOS_DOCS_SKIP_EMBED=1 set; vectors.bin not built";
    log(embeddingSkipReason);
  } else {
    try {
      const t1 = Date.now();
      log(`load embedder ${opts.model} (cache ${opts.cacheDir})`);
      const embedder = await createEmbedder({
        model: opts.model,
        cacheDir: opts.cacheDir,
        quantized: true
      });
      embeddingDim = embedder.dim;
      const all: { id: string; vector: Float32Array }[] = [];
      const items: { id: string; text: string }[] = [
        ...entries.map((e) => ({ id: e.id, text: buildEmbeddingText(e) })),
        ...examples.map((e) => ({ id: e.id, text: buildEmbeddingText(e) }))
      ];
      let done = 0;
      const total = items.length;
      const batch = opts.batchSize;
      for (let i = 0; i < items.length; i += batch) {
        const slice = items.slice(i, i + batch);
        const vecs = await embedder.embedBatch(slice.map((s) => s.text));
        for (let k = 0; k < slice.length; k++) {
          all.push({ id: slice[k]!.id, vector: vecs[k]! });
        }
        done += slice.length;
        if (done % (batch * 4) === 0 || done === total) {
          log(
            `embed ${done}/${total} (${(done / ((Date.now() - t1) / 1000)).toFixed(1)} item/s)`
          );
        }
      }
      const store = VectorStore.fromEntries(all);
      await store.save(path.join(opts.outDir, "vectors.bin"));
      embeddingStatus = "ok";
      log(`wrote vectors.bin (${all.length} vectors x ${store.dim}d)`);
      await embedder.close();
    } catch (err) {
      embeddingStatus = "skipped";
      embeddingSkipReason =
        err instanceof EmbedderUnavailable
          ? `${err.reason}: ${(err.cause as Error)?.message ?? ""}`
          : `${(err as Error).message}`;
      log(`! embedding skipped: ${embeddingSkipReason}`);
      if (process.env["KOS_DOCS_DEBUG_EMBED"]) {
        log(`stack: ${(err as Error).stack ?? "(no stack)"}`);
      }
    }
  }

  const meta: IndexMeta = {
    schema_version: INDEX_SCHEMA_VERSION,
    build_time: new Date().toISOString(),
    model: opts.model,
    entry_count: entries.length,
    example_count: examples.length,
    embedding_dim: embeddingDim,
    embedding_status: embeddingStatus,
    ...(embeddingSkipReason ? { embedding_skip_reason: embeddingSkipReason } : {})
  };
  await fs.writeFile(path.join(opts.outDir, "meta.json"), JSON.stringify(meta, null, 2));
  log(`wrote meta.json (schema_version=${INDEX_SCHEMA_VERSION})`);
  log(`done in ${Date.now() - t0} ms`);
  log(`index dir: ${opts.outDir}`);
  log(`sizes:`);
  for (const f of ["entries.json", "bm25.json", "vectors.bin", "meta.json"]) {
    try {
      const st = await fs.stat(path.join(opts.outDir, f));
      log(`  ${f.padEnd(14)} ${formatBytes(st.size)}`);
    } catch {
      log(`  ${f.padEnd(14)} (missing)`);
    }
  }
}

async function collectRstFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    let ents: import("node:fs").Dirent[];
    try {
      ents = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    for (const ent of ents) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) await walk(full);
      else if (ent.isFile() && ent.name.endsWith(".rst.txt")) out.push(full);
    }
  }
  await walk(root);
  out.sort();
  return out;
}

function toSlug(root: string, file: string): string {
  const rel = path.relative(root, file).replace(/\\/g, "/");
  return rel.replace(/\.rst\.txt$/, "");
}

/**
 * Merge entries that share the same id. The kOS docs frequently re-declare
 * a symbol multiple times to document overloads (eg `RUNPATH(path)` and
 * `RUNPATH(path, args...)`); we keep the first hit canonical and append
 * the rest of the prose / examples / signatures into it so MiniSearch
 * gets a unique id and the rendered markdown still surfaces every variant.
 */
function dedupeEntries(entries: DocEntry[]): { entries: DocEntry[]; mergedCount: number } {
  const out: DocEntry[] = [];
  const byId = new Map<string, DocEntry>();
  let merged = 0;
  for (const e of entries) {
    const cur = byId.get(e.id);
    if (!cur) {
      byId.set(e.id, e);
      out.push(e);
      continue;
    }
    merged++;
    if (e.signature && e.signature !== cur.signature) {
      cur.signature = cur.signature
        ? `${cur.signature}\n${e.signature}`
        : e.signature;
    }
    if (e.description) {
      cur.description = cur.description
        ? `${cur.description}\n\n${e.description}`
        : e.description;
    }
    for (const ex of e.examples) {
      if (!cur.examples.includes(ex)) cur.examples.push(ex);
    }
    for (const ref of e.see_also) {
      if (!cur.see_also.includes(ref)) cur.see_also.push(ref);
    }
    if (!cur.type && e.type) cur.type = e.type;
    if (!cur.access && e.access) cur.access = e.access;
    if (!cur.summary && e.summary) cur.summary = e.summary;
  }
  return { entries: out, mergedCount: merged };
}

function dedupeExamples(examples: ExampleBlock[]): ExampleBlock[] {
  const seen = new Set<string>();
  const out: ExampleBlock[] = [];
  for (const ex of examples) {
    if (seen.has(ex.id)) continue;
    seen.add(ex.id);
    out.push(ex);
  }
  return out;
}

function buildBm25(entries: DocEntry[], examples: ExampleBlock[]): MiniSearch {
  const ms = new MiniSearch({
    fields: [...BM25_FIELDS],
    ...BM25_OPTIONS
  });
  const docs: Array<Record<string, unknown>> = [];
  for (const e of entries) {
    docs.push({
      id: e.id,
      kind: e.kind,
      name: e.name,
      parent: e.parent ?? "",
      slug: e.slug,
      section_path: e.section_path.join(" / "),
      description: e.description,
      code: e.examples.join("\n"),
      signature: e.signature ?? ""
    });
  }
  for (const ex of examples) {
    docs.push({
      id: ex.id,
      kind: "example",
      name: `${ex.parent_kind}:${ex.parent_name}`,
      parent: ex.parent_name,
      slug: ex.slug,
      section_path: ex.section_path.join(" / "),
      description: "",
      code: ex.code,
      signature: ""
    });
  }
  ms.addAll(docs);
  return ms;
}

function countTerms(ms: MiniSearch): number {
  // MiniSearch.toJSON returns { index: { ... } }; we just count the radix
  // tree's surface keys at the root for a quick health metric.
  const json = ms.toJSON();
  const idx = (json as unknown as { index: unknown[] }).index;
  return Array.isArray(idx) ? idx.length : 0;
}

function log(line: string): void {
  process.stderr.write(`[docs.build] ${line}\n`);
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

main().catch((err: unknown) => {
  process.stderr.write(`[docs.build] fatal: ${(err as Error).stack ?? String(err)}\n`);
  process.exit(1);
});
