/**
 * Brute-force cosine similarity store.
 *
 * For ~3-5k documents at 384 dimensions a tight Float32Array dot product
 * is well under 5 ms per query - no need for HNSW. The vectors arrive
 * already L2-normalised from the embedder, so cosine == dot product.
 *
 * Persistence format is a tiny custom binary so we don't pay the JSON
 * parse cost on every cold start:
 *
 *   header (24 bytes):
 *     magic    "KOSV"        (4 bytes)
 *     version  uint32 LE     (4 bytes)  current = 1
 *     count    uint32 LE     (4 bytes)
 *     dim      uint32 LE     (4 bytes)
 *     idLen    uint32 LE     (4 bytes)  total length of the joined id table
 *     reserved uint32 LE     (4 bytes)
 *   body:
 *     ids      utf-8 bytes, NUL-separated, length=idLen
 *     vectors  count * dim * float32 LE
 */

import { promises as fs } from "node:fs";

export interface VectorHit {
  id: string;
  score: number;
}

export class VectorStore {
  private readonly _ids: string[];
  private readonly _idIndex: Map<string, number>;
  private readonly _vectors: Float32Array;
  readonly dim: number;
  readonly count: number;

  constructor(ids: string[], dim: number, vectors: Float32Array) {
    if (vectors.length !== ids.length * dim) {
      throw new Error(
        `vector buffer size mismatch: expected ${ids.length * dim}, got ${vectors.length}`
      );
    }
    this._ids = ids;
    this._idIndex = new Map(ids.map((id, i) => [id, i]));
    this._vectors = vectors;
    this.dim = dim;
    this.count = ids.length;
  }

  static fromEntries(entries: { id: string; vector: Float32Array }[]): VectorStore {
    if (!entries.length) return new VectorStore([], 0, new Float32Array(0));
    const dim = entries[0]!.vector.length;
    const buf = new Float32Array(entries.length * dim);
    const ids: string[] = [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]!;
      if (e.vector.length !== dim) {
        throw new Error(
          `entry ${e.id} has dim=${e.vector.length}, expected ${dim}`
        );
      }
      buf.set(e.vector, i * dim);
      ids.push(e.id);
    }
    return new VectorStore(ids, dim, buf);
  }

  search(query: Float32Array, topK: number, filter?: (id: string) => boolean): VectorHit[] {
    if (this.count === 0) return [];
    if (query.length !== this.dim) {
      throw new Error(`query dim ${query.length} != index dim ${this.dim}`);
    }
    const vecs = this._vectors;
    const dim = this.dim;
    const out: { id: string; score: number; idx: number }[] = [];
    for (let i = 0; i < this.count; i++) {
      const id = this._ids[i]!;
      if (filter && !filter(id)) continue;
      let s = 0;
      const base = i * dim;
      for (let d = 0; d < dim; d++) s += vecs[base + d]! * query[d]!;
      out.push({ id, score: s, idx: i });
    }
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, topK).map((h) => ({ id: h.id, score: h.score }));
  }

  rerank(ids: string[], query: Float32Array): VectorHit[] {
    const dim = this.dim;
    const vecs = this._vectors;
    const out: VectorHit[] = [];
    for (const id of ids) {
      const i = this._idIndex.get(id);
      if (i === undefined) continue;
      let s = 0;
      const base = i * dim;
      for (let d = 0; d < dim; d++) s += vecs[base + d]! * query[d]!;
      out.push({ id, score: s });
    }
    out.sort((a, b) => b.score - a.score);
    return out;
  }

  vectorOf(id: string): Float32Array | null {
    const i = this._idIndex.get(id);
    if (i === undefined) return null;
    return this._vectors.slice(i * this.dim, (i + 1) * this.dim);
  }

  async save(file: string): Promise<void> {
    const idBytes = Buffer.from(this._ids.join("\0"), "utf-8");
    const headerSize = 24;
    const vectorBytes = this._vectors.byteLength;
    const total = headerSize + idBytes.length + vectorBytes;
    const buf = Buffer.alloc(total);
    buf.write("KOSV", 0, 4, "ascii");
    buf.writeUInt32LE(1, 4);
    buf.writeUInt32LE(this.count, 8);
    buf.writeUInt32LE(this.dim, 12);
    buf.writeUInt32LE(idBytes.length, 16);
    buf.writeUInt32LE(0, 20);
    idBytes.copy(buf, headerSize);
    Buffer.from(this._vectors.buffer, this._vectors.byteOffset, vectorBytes).copy(
      buf,
      headerSize + idBytes.length
    );
    await fs.writeFile(file, buf);
  }

  static async load(file: string): Promise<VectorStore> {
    const buf = await fs.readFile(file);
    if (buf.length < 24) throw new Error("vectors file too small");
    const magic = buf.toString("ascii", 0, 4);
    if (magic !== "KOSV") throw new Error(`bad magic ${magic}`);
    const version = buf.readUInt32LE(4);
    if (version !== 1) throw new Error(`unsupported version ${version}`);
    const count = buf.readUInt32LE(8);
    const dim = buf.readUInt32LE(12);
    const idLen = buf.readUInt32LE(16);
    const headerSize = 24;
    const idBytes = buf.subarray(headerSize, headerSize + idLen);
    const ids = idLen ? idBytes.toString("utf-8").split("\0") : [];
    const vecOffset = headerSize + idLen;
    const expected = count * dim * 4;
    if (vecOffset + expected !== buf.length) {
      throw new Error(
        `vector buffer length mismatch: header expects ${expected}, file has ${
          buf.length - vecOffset
        }`
      );
    }
    const vec = new Float32Array(count * dim);
    const dst = Buffer.from(vec.buffer, vec.byteOffset, expected);
    buf.copy(dst, 0, vecOffset, vecOffset + expected);
    return new VectorStore(ids, dim, vec);
  }
}
