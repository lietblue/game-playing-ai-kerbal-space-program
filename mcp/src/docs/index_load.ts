/**
 * Load a previously-built docs index from disk.
 *
 * Layout:
 *   <indexDir>/meta.json     - schema version + build timestamp + model name
 *   <indexDir>/entries.json  - { entries: DocEntry[], examples: ExampleBlock[] }
 *   <indexDir>/bm25.json     - MiniSearch.toJSON() output
 *   <indexDir>/vectors.bin   - Float32 packed embeddings (KOSV format)
 *
 * Loading is best-effort: if the vectors file or the BM25 file is missing
 * the corresponding feature degrades gracefully rather than failing the
 * whole MCP startup.
 */

import path from "node:path";
import { promises as fs } from "node:fs";
import MiniSearch from "minisearch";

import type { DocEntry, ExampleBlock } from "./parser.js";
import { DocsStore, INDEX_SCHEMA_VERSION, type IndexMeta } from "./store.js";
import { VectorStore } from "./vectors.js";
import { BM25_FIELDS, BM25_OPTIONS } from "./bm25_options.js";

export type LoadStatus =
  | { status: "missing"; reason: string; index_dir: string }
  | { status: "schema_mismatch"; reason: string; meta: IndexMeta; index_dir: string }
  | { status: "ok"; store: DocsStore; index_dir: string };

export async function loadIndex(indexDir: string): Promise<LoadStatus> {
  const metaPath = path.join(indexDir, "meta.json");
  let metaJson: string;
  try {
    metaJson = await fs.readFile(metaPath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        status: "missing",
        reason: `meta.json not found under ${indexDir}; run \`npm run docs:build\``,
        index_dir: indexDir
      };
    }
    return {
      status: "missing",
      reason: `failed to read meta.json: ${(err as Error).message}`,
      index_dir: indexDir
    };
  }
  let meta: IndexMeta;
  try {
    meta = JSON.parse(metaJson) as IndexMeta;
  } catch (err) {
    return {
      status: "missing",
      reason: `meta.json is not valid JSON: ${(err as Error).message}`,
      index_dir: indexDir
    };
  }
  if (meta.schema_version !== INDEX_SCHEMA_VERSION) {
    return {
      status: "schema_mismatch",
      reason: `schema_version=${meta.schema_version}, this build expects ${INDEX_SCHEMA_VERSION}`,
      meta,
      index_dir: indexDir
    };
  }

  const entriesPath = path.join(indexDir, "entries.json");
  const raw = await fs.readFile(entriesPath, "utf-8");
  const data = JSON.parse(raw) as { entries: DocEntry[]; examples: ExampleBlock[] };

  let bm25: MiniSearch | null = null;
  try {
    const bm25Json = await fs.readFile(path.join(indexDir, "bm25.json"), "utf-8");
    bm25 = MiniSearch.loadJSON(bm25Json, {
      fields: [...BM25_FIELDS],
      ...BM25_OPTIONS
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      process.stderr.write(
        `[docs] warn: failed to load bm25.json: ${(err as Error).message}\n`
      );
    }
  }

  let vectors: VectorStore | null = null;
  if (meta.embedding_status === "ok") {
    try {
      vectors = await VectorStore.load(path.join(indexDir, "vectors.bin"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        process.stderr.write(
          `[docs] warn: failed to load vectors.bin: ${(err as Error).message}\n`
        );
      }
    }
  }

  const store = new DocsStore({
    meta,
    entries: data.entries,
    examples: data.examples,
    bm25,
    vectors
  });
  return { status: "ok", store, index_dir: indexDir };
}
