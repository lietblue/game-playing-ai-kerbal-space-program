/**
 * Glue layer between the MCP tools and the on-disk index.
 *
 * Owns three lifecycle phases:
 *  1. **Background load** - kicked off at server build time. Reads meta.json
 *     + entries.json + bm25.json + vectors.bin into a `DocsStore`. Failures
 *     are stored as a status string instead of throwing - the rest of the
 *     MCP keeps working without docs.
 *  2. **Lazy embedder boot** - the MiniLM ONNX runtime is only loaded on
 *     the first `mode != "lex"` query. Saves ~3-5s of cold startup time.
 *  3. **In-process rebuild** - the `kos_docs_rebuild_index` tool spawns the
 *     compiled / tsx index_build script as a detached child so the agent
 *     can refresh the index without restarting the server.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { promises as fs, existsSync } from "node:fs";

import { loadIndex, type LoadStatus } from "./index_load.js";
import { Searcher, type SearchOptions } from "./search.js";
import { createEmbedder, EmbedderUnavailable, type Embedder } from "./embedder.js";
import type { DocsStore } from "./store.js";

export type DocsStatus =
  | { kind: "uninitialised" }
  | { kind: "loading" }
  | { kind: "ready"; store: DocsStore; index_dir: string }
  | { kind: "missing"; reason: string; index_dir: string }
  | { kind: "schema_mismatch"; reason: string; index_dir: string }
  | { kind: "error"; reason: string; index_dir: string };

export interface DocsServiceOptions {
  /** Directory containing meta.json + friends. Defaults to `<repo>/src/docs/index`. */
  indexDir?: string;
  /** Cache directory for the embedder. Defaults to `<repo>/.cache/transformers`. */
  cacheDir?: string;
  /** Embedding model id. Defaults to the one baked into `embedder.ts`. */
  model?: string;
  /** Repository root, used by `rebuild_index` to locate the build script. */
  repoRoot?: string;
}

export class DocsService {
  readonly indexDir: string;
  readonly cacheDir: string;
  readonly repoRoot: string;
  readonly model?: string;

  private status: DocsStatus = { kind: "uninitialised" };
  private loading: Promise<void> | null = null;
  private embedder: Embedder | null = null;
  private embedderTried = false;
  private embedderError: string | null = null;
  private searcher: Searcher | null = null;
  private rebuildInFlight: { startedAt: number; pid: number | null } | null = null;

  constructor(opts: DocsServiceOptions = {}) {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const fallbackRoot = path.resolve(here, "..", "..");
    this.repoRoot = opts.repoRoot ?? fallbackRoot;
    this.indexDir = opts.indexDir ?? path.join(this.repoRoot, "src", "docs", "index");
    this.cacheDir = opts.cacheDir ?? path.join(this.repoRoot, ".cache", "transformers");
    if (opts.model) this.model = opts.model;
  }

  /** Schedule a non-blocking load. Safe to call multiple times. */
  startLoad(): Promise<void> {
    if (this.loading) return this.loading;
    this.status = { kind: "loading" };
    this.loading = (async () => {
      try {
        const result: LoadStatus = await loadIndex(this.indexDir);
        if (result.status === "ok") {
          this.status = {
            kind: "ready",
            store: result.store,
            index_dir: result.index_dir
          };
          this.searcher = null; // rebuild lazily once embedder decision is made
        } else if (result.status === "missing") {
          this.status = {
            kind: "missing",
            reason: result.reason,
            index_dir: result.index_dir
          };
        } else if (result.status === "schema_mismatch") {
          this.status = {
            kind: "schema_mismatch",
            reason: result.reason,
            index_dir: result.index_dir
          };
        }
      } catch (err) {
        this.status = {
          kind: "error",
          reason: (err as Error).message,
          index_dir: this.indexDir
        };
      }
    })();
    return this.loading;
  }

  getStatus(): DocsStatus {
    return this.status;
  }

  /**
   * Make sure we have a `ready` store. Returns null if the index is
   * unavailable; the caller is expected to surface that as a typed error.
   */
  async ensureReady(): Promise<DocsStore | null> {
    if (this.status.kind === "uninitialised") this.startLoad();
    if (this.loading) await this.loading;
    return this.status.kind === "ready" ? this.status.store : null;
  }

  /**
   * Lazily boot the embedder. Returns null on permanent failure so the
   * caller can degrade to lex-only mode without crashing.
   */
  async getEmbedder(): Promise<Embedder | null> {
    if (this.embedder) return this.embedder;
    if (this.embedderTried) return null;
    this.embedderTried = true;
    try {
      this.embedder = await createEmbedder({
        cacheDir: this.cacheDir,
        ...(this.model ? { model: this.model } : {}),
        quantized: true,
        onLog: (s) => process.stderr.write(s + "\n")
      });
      this.embedderError = null;
      return this.embedder;
    } catch (err) {
      const reason =
        err instanceof EmbedderUnavailable
          ? `${err.reason}: ${(err.cause as Error)?.message ?? ""}`
          : `${(err as Error).message}`;
      this.embedderError = reason;
      process.stderr.write(`[docs] embedder unavailable: ${reason}\n`);
      return null;
    }
  }

  async getSearcher(needSemantic: boolean): Promise<Searcher | null> {
    const store = await this.ensureReady();
    if (!store) return null;
    if (needSemantic) {
      const emb = await this.getEmbedder();
      this.searcher = new Searcher({ store, embedder: emb });
    } else if (!this.searcher) {
      this.searcher = new Searcher({ store, embedder: null });
    }
    return this.searcher;
  }

  async runSearch(opts: SearchOptions) {
    const need =
      opts.mode === undefined || opts.mode === "hybrid" || opts.mode === "sem";
    const searcher = await this.getSearcher(need);
    if (!searcher) return null;
    return searcher.search(opts);
  }

  /** Spawn `node dist/docs/index_build.js` (or tsx fallback) detached. */
  rebuild(): { ok: true; pid: number | null } | { ok: false; error: string } {
    if (this.rebuildInFlight) {
      return { ok: false, error: "rebuild already in progress" };
    }
    const distScript = path.join(this.repoRoot, "dist", "docs", "index_build.js");
    const tsxScript = path.join(this.repoRoot, "src", "docs", "index_build.ts");
    let cmd = "node";
    let args = [distScript];
    if (!fileExistsSync(distScript)) {
      // Fall back to tsx (dev mode).
      const tsxBin = path.join(this.repoRoot, "node_modules", ".bin", "tsx");
      if (fileExistsSync(tsxBin)) {
        cmd = tsxBin;
        args = [tsxScript];
      }
    }
    try {
      const child = spawn(cmd, args, {
        cwd: this.repoRoot,
        stdio: ["ignore", "ignore", "inherit"],
        detached: true,
        env: process.env
      });
      child.on("exit", () => {
        this.rebuildInFlight = null;
        // Reload the index after the rebuild finishes.
        this.loading = null;
        this.startLoad();
      });
      child.on("error", () => {
        this.rebuildInFlight = null;
      });
      child.unref();
      this.rebuildInFlight = { startedAt: Date.now(), pid: child.pid ?? null };
      return { ok: true, pid: child.pid ?? null };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  rebuildState(): { in_flight: boolean; pid: number | null; started_at: number | null } {
    if (!this.rebuildInFlight) return { in_flight: false, pid: null, started_at: null };
    return {
      in_flight: true,
      pid: this.rebuildInFlight.pid,
      started_at: this.rebuildInFlight.startedAt
    };
  }

  embedderStatus(): { available: boolean; tried: boolean; error: string | null } {
    return {
      available: !!this.embedder,
      tried: this.embedderTried,
      error: this.embedderError
    };
  }
}

function fileExistsSync(p: string): boolean {
  try {
    return existsSync(p);
  } catch {
    return false;
  }
}

/** Async existence check used by tests. */
export async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}
