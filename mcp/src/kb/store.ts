import { promises as fs } from "node:fs";
import path from "node:path";

export const KB_REL = "kb";
export const KB_INDEX_REL = path.join(KB_REL, "_index.json");
const TOPIC_RE = /^[a-zA-Z0-9_-]+$/;
const MAX_TOPIC_LEN = 60;

export interface KbEntry {
  topic: string;
  tags: string[];
  created_at: number;
  updated_at: number;
  summary: string | null;
  /** Local-disk path of the markdown file (NOT serialized in the index). */
  fs_path?: string;
}

interface PersistedIndex {
  version: 1;
  entries: KbEntry[];
}

export class KbError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "KbError";
  }
}

/**
 * Validate a topic identifier. Topics double as filenames so they must:
 *  - Match `[a-zA-Z0-9_-]+` (no slashes, no dots, no spaces).
 *  - Be at most 60 characters long.
 *
 * Throws `KbError` on bad input so callers can produce a structured tool
 * result without an extra layer of try/catch.
 */
export function validateTopic(topic: string): void {
  if (typeof topic !== "string" || topic.length === 0) {
    throw new KbError("invalid_topic", "topic must be a non-empty string");
  }
  if (topic.length > MAX_TOPIC_LEN) {
    throw new KbError(
      "invalid_topic",
      `topic must be at most ${MAX_TOPIC_LEN} characters (got ${topic.length})`
    );
  }
  if (!TOPIC_RE.test(topic)) {
    throw new KbError(
      "invalid_topic",
      "topic must match [a-zA-Z0-9_-]+ (no slashes, dots, or spaces)"
    );
  }
}

export type WriteMode = "create" | "update" | "append";

export interface WriteResult {
  topic: string;
  fs_path: string;
  bytes: number;
  created: boolean;
  mode: WriteMode;
}

/**
 * In-process knowledge-base backed by `<archive>/kb/`. Each topic gets:
 *   - `<archive>/kb/<topic>.md` — markdown body
 *   - an entry in `<archive>/kb/_index.json` — { topic, tags, summary, ts }
 *
 * The index is read on every operation to stay consistent with manual edits
 * an agent might make to the markdown files outside of the MCP. Writes
 * acquire no lock (the parent registrar already serializes via the global
 * MCP mutex), so we never see concurrent writers.
 */
export class KbStore {
  constructor(private readonly archiveRoot: string) {}

  private filePath(topic: string): string {
    return path.join(this.archiveRoot, KB_REL, `${topic}.md`);
  }

  private indexPath(): string {
    return path.join(this.archiveRoot, KB_INDEX_REL);
  }

  private async readIndex(): Promise<KbEntry[]> {
    try {
      const raw = await fs.readFile(this.indexPath(), "utf-8");
      const parsed = JSON.parse(raw) as Partial<PersistedIndex>;
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) return [];
      return parsed.entries.filter((e) => e && typeof e.topic === "string") as KbEntry[];
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
  }

  private async writeIndex(entries: KbEntry[]): Promise<void> {
    await fs.mkdir(path.dirname(this.indexPath()), { recursive: true });
    const payload: PersistedIndex = { version: 1, entries };
    await fs.writeFile(this.indexPath(), JSON.stringify(payload, null, 2), "utf-8");
  }

  async write(opts: {
    topic: string;
    content: string;
    tags?: string[];
    summary?: string;
    mode?: WriteMode;
  }): Promise<WriteResult> {
    validateTopic(opts.topic);
    const mode: WriteMode = opts.mode ?? "update";
    const fp = this.filePath(opts.topic);
    await fs.mkdir(path.dirname(fp), { recursive: true });

    const exists = await fileExists(fp);
    if (mode === "create" && exists) {
      throw new KbError(
        "topic_exists",
        `topic '${opts.topic}' already exists; pass mode='update' or 'append' to overwrite`
      );
    }

    let finalContent = opts.content;
    if (mode === "append" && exists) {
      const existing = await fs.readFile(fp, "utf-8");
      const sep = existing.endsWith("\n") ? "\n" : "\n\n";
      finalContent = existing + sep + opts.content;
    }
    await fs.writeFile(fp, finalContent, "utf-8");

    const now = Date.now();
    const index = await this.readIndex();
    const idx = index.findIndex((e) => e.topic === opts.topic);
    const created = idx === -1;
    const tags = sanitizeTags(opts.tags);
    const summary = sanitizeSummary(opts.summary);
    if (created) {
      index.push({
        topic: opts.topic,
        tags,
        summary,
        created_at: now,
        updated_at: now
      });
    } else {
      const cur = index[idx] as KbEntry;
      index[idx] = {
        topic: opts.topic,
        // Tags and summary update only when the caller provided values.
        tags: opts.tags === undefined ? cur.tags : tags,
        summary: opts.summary === undefined ? cur.summary : summary,
        created_at: cur.created_at,
        updated_at: now
      };
    }
    await this.writeIndex(index);

    return {
      topic: opts.topic,
      fs_path: fp,
      bytes: Buffer.byteLength(finalContent, "utf-8"),
      created,
      mode
    };
  }

  async read(topic: string): Promise<{ topic: string; content: string; entry: KbEntry | null; fs_path: string }> {
    validateTopic(topic);
    const fp = this.filePath(topic);
    let content: string;
    try {
      content = await fs.readFile(fp, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new KbError("not_found", `no kb entry for topic '${topic}'`);
      }
      throw err;
    }
    const index = await this.readIndex();
    const entry = index.find((e) => e.topic === topic) ?? null;
    return { topic, content, entry, fs_path: fp };
  }

  async list(opts: { tag?: string; limit?: number } = {}): Promise<KbEntry[]> {
    const index = await this.readIndex();
    let filtered = index;
    if (opts.tag !== undefined) {
      const want = opts.tag.toLowerCase();
      filtered = filtered.filter((e) => e.tags.map((t) => t.toLowerCase()).includes(want));
    }
    filtered = filtered.slice().sort((a, b) => b.updated_at - a.updated_at);
    if (opts.limit !== undefined && opts.limit > 0) {
      filtered = filtered.slice(0, opts.limit);
    }
    return filtered;
  }

  async delete(topic: string): Promise<{ topic: string; removed: boolean }> {
    validateTopic(topic);
    const fp = this.filePath(topic);
    let removed = false;
    try {
      await fs.unlink(fp);
      removed = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const index = await this.readIndex();
    const next = index.filter((e) => e.topic !== topic);
    if (next.length !== index.length) {
      removed = true;
      await this.writeIndex(next);
    }
    return { topic, removed };
  }

  async search(query: string): Promise<{ topic: string; line_number: number; preview: string }[]> {
    if (!query || query.trim() === "") return [];
    const re = safeRegex(query);
    if (!re) return [];
    const index = await this.readIndex();
    const out: { topic: string; line_number: number; preview: string }[] = [];
    for (const entry of index) {
      const fp = this.filePath(entry.topic);
      let content = "";
      try {
        content = await fs.readFile(fp, "utf-8");
      } catch {
        continue;
      }
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? "";
        if (re.test(line)) {
          out.push({
            topic: entry.topic,
            line_number: i + 1,
            preview: line.length > 200 ? line.slice(0, 200) + "..." : line
          });
        }
      }
    }
    return out;
  }
}

function sanitizeTags(tags: string[] | undefined): string[] {
  if (!Array.isArray(tags)) return [];
  return tags
    .filter((t): t is string => typeof t === "string")
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .slice(0, 32);
}

function sanitizeSummary(summary: string | undefined): string | null {
  if (typeof summary !== "string") return null;
  const trimmed = summary.trim();
  if (trimmed === "") return null;
  return trimmed.slice(0, 500);
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

function safeRegex(pattern: string): RegExp | null {
  try {
    return new RegExp(pattern, "i");
  } catch {
    return null;
  }
}
