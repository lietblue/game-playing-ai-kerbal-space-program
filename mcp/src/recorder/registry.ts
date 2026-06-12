import { promises as fs } from "node:fs";
import path from "node:path";

import type { BootChannel } from "./bootgen.js";
import type { RecorderState } from "./tail.js";

export interface RecorderSession {
  id: string;
  recorder_cpu_tag: string | null;
  channels: BootChannel[];
  hz: number;
  ring_size_bytes: number;
  flush_to_archive: boolean;
  /** kOS path of data CSV (e.g. `0:/recorder/<id>/data.csv`). */
  data_path: string;
  /** kOS path of cmd JSON. */
  cmd_path: string;
  /** kOS path of status file. */
  status_path: string;
  /** Local-FS absolute path of data CSV, when archive root is known. */
  data_fs_path: string | null;
  cmd_fs_path: string | null;
  status_fs_path: string | null;
  state: RecorderState;
  created_at: number;
}

const INDEX_REL = "recorder/_index.json";

interface PersistedIndex {
  version: 1;
  sessions: RecorderSession[];
}

/**
 * In-memory map of active recorder sessions, optionally backed by a JSON
 * index on the archive volume so MCP restarts do not lose track of running
 * recorders. The index is a best-effort cache - the on-disk data files are
 * the source of truth; if the index is stale/corrupt we just rebuild it.
 */
export class RecorderRegistry {
  private readonly sessions = new Map<string, RecorderSession>();

  list(): RecorderSession[] {
    return [...this.sessions.values()].sort((a, b) => a.created_at - b.created_at);
  }

  get(id: string): RecorderSession | undefined {
    return this.sessions.get(id);
  }

  upsert(session: RecorderSession): void {
    this.sessions.set(session.id, session);
  }

  remove(id: string): boolean {
    return this.sessions.delete(id);
  }

  patch(id: string, changes: Partial<RecorderSession>): RecorderSession | undefined {
    const cur = this.sessions.get(id);
    if (!cur) return undefined;
    const next = { ...cur, ...changes };
    this.sessions.set(id, next);
    return next;
  }

  /**
   * Hydrate the in-memory map from `0:/recorder/_index.json`. Silently
   * tolerates a missing or malformed file - the registry just stays empty.
   */
  async loadFromArchive(archiveRoot: string): Promise<void> {
    const indexPath = path.join(archiveRoot, INDEX_REL);
    try {
      const raw = await fs.readFile(indexPath, "utf-8");
      const parsed = JSON.parse(raw) as Partial<PersistedIndex>;
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.sessions)) return;
      for (const s of parsed.sessions) {
        if (!s || typeof s.id !== "string") continue;
        this.sessions.set(s.id, s);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      // Don't throw - a broken index file shouldn't take the server down.
    }
  }

  /** Persist the current sessions list to `0:/recorder/_index.json`. */
  async saveToArchive(archiveRoot: string): Promise<void> {
    const indexPath = path.join(archiveRoot, INDEX_REL);
    await fs.mkdir(path.dirname(indexPath), { recursive: true });
    const payload: PersistedIndex = { version: 1, sessions: this.list() };
    await fs.writeFile(indexPath, JSON.stringify(payload, null, 2), "utf-8");
  }
}
