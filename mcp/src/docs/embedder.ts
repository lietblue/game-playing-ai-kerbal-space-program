/**
 * Thin wrapper around `@xenova/transformers` feature-extraction pipeline.
 *
 * The library is loaded lazily because:
 *   1. It pulls in a ~3 MB JS bundle plus an ONNX runtime; we don't want
 *      the MCP cold-start cost when `kos_docs_*` is never invoked.
 *   2. The first call also downloads the model weights (~30 MB for the
 *      quantised all-MiniLM-L6-v2). We cache that under
 *      `<index_dir>/.cache/` so subsequent runs are offline.
 *   3. If the import or the model download fails (corp firewall, no
 *      internet, broken sharp install), we want the caller to get a
 *      typed `EmbedderUnavailable` error instead of a stack trace.
 */

import path from "node:path";
import { promises as fs } from "node:fs";

export const DEFAULT_EMBED_MODEL = "Xenova/all-MiniLM-L6-v2";
export const DEFAULT_EMBED_DIM = 384;

export interface EmbedderOptions {
  model?: string;
  cacheDir?: string;
  /** When true (the default), use 8-bit quantised weights (~30 MB). */
  quantized?: boolean;
  /** Send progress events here. Defaults to `process.stderr`. */
  onLog?: (line: string) => void;
}

export class EmbedderUnavailable extends Error {
  override readonly name = "EmbedderUnavailable";
  constructor(public readonly reason: string, public override readonly cause?: unknown) {
    super(reason);
  }
}

export interface Embedder {
  readonly dim: number;
  readonly model: string;
  embedBatch(texts: string[]): Promise<Float32Array[]>;
  close(): Promise<void>;
}

export async function createEmbedder(opts: EmbedderOptions = {}): Promise<Embedder> {
  const model = opts.model ?? DEFAULT_EMBED_MODEL;
  const cacheDir = opts.cacheDir ?? path.resolve(".cache/transformers");
  const quantized = opts.quantized ?? true;
  const log = opts.onLog ?? ((s) => process.stderr.write(s + "\n"));

  let mod: typeof import("@xenova/transformers");
  try {
    mod = await import("@xenova/transformers");
  } catch (err) {
    throw new EmbedderUnavailable(
      "failed to import @xenova/transformers (is the dependency installed?)",
      err
    );
  }

  await fs.mkdir(cacheDir, { recursive: true });

  // Configure the global env so the model gets cached offline next time.
  const env = (mod as unknown as { env: Record<string, unknown> }).env;
  env.cacheDir = cacheDir;
  env.allowLocalModels = true;
  env.allowRemoteModels = true;
  // Disable browser cache mechanism (we're in node).
  (env as Record<string, unknown>).useBrowserCache = false;

  let pipe: unknown;
  try {
    pipe = await mod.pipeline("feature-extraction", model, {
      quantized,
      progress_callback: (p: { status?: string; file?: string; progress?: number }) => {
        if (p && p.status === "progress" && p.progress !== undefined) {
          log(
            `[docs.embedder] ${p.status} ${p.file ?? ""} ${p.progress.toFixed(1)}%`
          );
        } else if (p && p.status) {
          log(`[docs.embedder] ${p.status} ${p.file ?? ""}`);
        }
      }
    } as never);
  } catch (err) {
    throw new EmbedderUnavailable(
      `failed to load model ${model} (offline cache miss + no network?)`,
      err
    );
  }

  const dim = await probeDim(pipe);

  return {
    dim,
    model,
    async embedBatch(texts: string[]): Promise<Float32Array[]> {
      if (!texts.length) return [];
      const fn = pipe as (
        input: string | string[],
        opts?: Record<string, unknown>
      ) => Promise<unknown>;
      const out = await fn(texts, { pooling: "mean", normalize: true });
      const { data, dims } = readTensor(out);
      // Output shape is [N, D] flattened into data.
      const stride = dims.length >= 2 ? dims[dims.length - 1]! : data.length / texts.length;
      const result: Float32Array[] = [];
      for (let i = 0; i < texts.length; i++) {
        result.push(data.slice(i * stride, (i + 1) * stride));
      }
      return result;
    },
    async close() {
      // Pipeline doesn't expose a close; rely on GC.
    }
  };
}

interface TensorLike {
  data: Float32Array;
  dims: number[];
}

/**
 * The transformers.js pipeline returns a `Tensor` instance. Some versions
 * stash the array as `tensor.dims` (a plain `number[]`); others expose only
 * `tensor.size` plus an internal `tensor._data`. We coerce the shape into
 * something we can iterate over without caring about which version we got.
 */
function readTensor(value: unknown): TensorLike {
  if (!value || typeof value !== "object") {
    throw new Error("embedder pipeline returned a non-object");
  }
  const t = value as Record<string, unknown>;
  const data = pickFloat32(t["data"] ?? t["_data"]);
  const dims = pickDims(t["dims"] ?? t["_dims"]);
  if (!data) throw new Error("embedder tensor has no .data");
  if (!dims.length) throw new Error("embedder tensor has no .dims");
  return { data, dims };
}

function pickFloat32(value: unknown): Float32Array | null {
  if (value instanceof Float32Array) return value;
  if (Array.isArray(value)) return Float32Array.from(value as number[]);
  if (value && typeof value === "object" && "buffer" in (value as object)) {
    const buf = (value as { buffer: ArrayBufferLike }).buffer;
    return new Float32Array(buf);
  }
  return null;
}

function pickDims(value: unknown): number[] {
  if (Array.isArray(value)) return value as number[];
  if (value && typeof value === "object" && Symbol.iterator in (value as object)) {
    return [...(value as Iterable<number>)];
  }
  return [];
}

async function probeDim(pipe: unknown): Promise<number> {
  const fn = pipe as (
    input: string,
    opts?: Record<string, unknown>
  ) => Promise<unknown>;
  const out = await fn("dim probe", { pooling: "mean", normalize: true });
  const { dims } = readTensor(out);
  return dims[dims.length - 1] ?? DEFAULT_EMBED_DIM;
}
