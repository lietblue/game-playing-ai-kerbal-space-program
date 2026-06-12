import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { KbError, KbStore, validateTopic } from "../src/kb/store.js";

describe("kb topic validation", () => {
  it("rejects empty / oversized / dotted topics", () => {
    expect(() => validateTopic("")).toThrow(KbError);
    expect(() => validateTopic("a".repeat(61))).toThrow(KbError);
    expect(() => validateTopic("has.dot")).toThrow(KbError);
    expect(() => validateTopic("with space")).toThrow(KbError);
    expect(() => validateTopic("with/slash")).toThrow(KbError);
  });

  it("accepts well-formed topics", () => {
    expect(() => validateTopic("a")).not.toThrow();
    expect(() => validateTopic("ascent_v2")).not.toThrow();
    expect(() => validateTopic("hohmann-burn")).not.toThrow();
  });
});

describe("KbStore lifecycle", () => {
  let dir: string;
  let store: KbStore;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "kb_"));
    store = new KbStore(dir);
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("write+read round-trips content and metadata", async () => {
    await store.write({
      topic: "ascent",
      content: "# Ascent notes\nbody",
      tags: ["launch", "kerbin"],
      summary: "How we ascend"
    });

    const r = await store.read("ascent");
    expect(r.content).toContain("Ascent notes");
    expect(r.entry?.tags).toEqual(["launch", "kerbin"]);
    expect(r.entry?.summary).toBe("How we ascend");
  });

  it("write mode=create rejects existing topic", async () => {
    await store.write({ topic: "x", content: "1" });
    await expect(
      store.write({ topic: "x", content: "2", mode: "create" })
    ).rejects.toThrow(KbError);
  });

  it("write mode=append concatenates with separator", async () => {
    await store.write({ topic: "x", content: "first" });
    await store.write({ topic: "x", content: "second", mode: "append" });
    const r = await store.read("x");
    expect(r.content).toContain("first");
    expect(r.content).toContain("second");
  });

  it("list filters by tag and respects limit", async () => {
    await store.write({ topic: "a", content: "x", tags: ["red"] });
    await store.write({ topic: "b", content: "x", tags: ["blue"] });
    await store.write({ topic: "c", content: "x", tags: ["red"] });

    const reds = await store.list({ tag: "red" });
    expect(reds.map((e) => e.topic).sort()).toEqual(["a", "c"]);

    const limited = await store.list({ limit: 2 });
    expect(limited.length).toBe(2);
  });

  it("delete removes both file and index entry; idempotent", async () => {
    await store.write({ topic: "x", content: "1" });
    const r1 = await store.delete("x");
    expect(r1.removed).toBe(true);

    const r2 = await store.delete("x");
    expect(r2.removed).toBe(false);

    await expect(store.read("x")).rejects.toThrow(KbError);
  });

  it("search returns line-level matches across topics", async () => {
    await store.write({ topic: "a", content: "alpha\nbravo CHARLIE\ndelta" });
    await store.write({ topic: "b", content: "echo\nbravo foxtrot" });
    const matches = await store.search("bravo");
    const topics = matches.map((m) => m.topic).sort();
    expect(topics).toEqual(["a", "b"]);
  });

  it("read of missing topic produces a not_found KbError", async () => {
    await expect(store.read("never_written")).rejects.toMatchObject({
      code: "not_found"
    });
  });

  it("persists to <archive>/kb/_index.json", async () => {
    await store.write({ topic: "x", content: "y" });
    const indexPath = path.join(dir, "kb", "_index.json");
    const raw = await fs.readFile(indexPath, "utf-8");
    const parsed = JSON.parse(raw);
    expect(parsed.version).toBe(1);
    expect(parsed.entries[0].topic).toBe("x");
  });
});
