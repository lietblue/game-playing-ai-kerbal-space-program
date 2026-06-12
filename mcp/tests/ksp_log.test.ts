import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { kspLogPath, describeKspLog } from "../src/ksp/log_path.js";
import {
  applyFilter,
  grepLog,
  parseLogText,
  tailLog,
  tailSinceMarker
} from "../src/ksp/log_tail.js";

describe("ksp log_path", () => {
  it("returns a non-empty platform-shaped path", () => {
    const p = kspLogPath();
    expect(p.length).toBeGreaterThan(0);
    expect(p.endsWith("Player.log")).toBe(true);
  });

  it("describeKspLog reports exists=false for a missing file", async () => {
    const tmp = path.join(os.tmpdir(), `ksplog_missing_${Date.now()}.txt`);
    const info = await describeKspLog(tmp);
    expect(info.exists).toBe(false);
    expect(info.size_bytes).toBeNull();
  });
});

describe("ksp log parsing", () => {
  it("classifies lines into error / warn / info buckets", () => {
    const text = [
      "[INFO] kOS: Vessel loaded",
      "Warning: throttle is zero",
      "NullReferenceException at Foo.Bar()",
      "  at Foo.Bar() <0x000>",
      "Loading scenes",
      ""
    ].join("\n");
    const entries = parseLogText(text);
    expect(entries).toHaveLength(5);
    expect(entries[0]?.level).toBe("info");
    expect(entries[1]?.level).toBe("warn");
    expect(entries[2]?.level).toBe("error");
    expect(entries[3]?.level).toBe("error");
  });

  it("extracts a source tag like 'kOS:'", () => {
    const entries = parseLogText("kOS: vessel staged\nUnitySomething");
    expect(entries[0]?.source).toBe("kOS");
    expect(entries[1]?.source).toBeNull();
  });

  it("filters by level and message_pattern", () => {
    const entries = parseLogText(
      [
        "kOS: hello",
        "Warning: bad voltage",
        "Error: explosion at thruster"
      ].join("\n")
    );
    const errs = applyFilter(entries, { level: "error" });
    expect(errs).toHaveLength(1);
    expect(errs[0]?.message).toContain("explosion");

    const matched = applyFilter(entries, { message_pattern: "voltage" });
    expect(matched).toHaveLength(1);
    expect(matched[0]?.level).toBe("warn");
  });
});

describe("ksp log tailing on disk", () => {
  let dir: string;
  let p: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ksp_log_"));
    p = path.join(dir, "Player.log");
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("tailLog returns empty for missing file (no throw)", async () => {
    const r = await tailLog(p);
    expect(r.entries).toEqual([]);
    expect(r.file_size).toBe(0);
  });

  it("tailLog reads the last N lines respecting kb cap", async () => {
    const lines = Array.from({ length: 200 }, (_, i) => `kOS: line ${i}`);
    await fs.writeFile(p, lines.join("\n") + "\n", "utf-8");

    const r = await tailLog(p, { n_lines: 10, kb: 64 });
    expect(r.entries.length).toBeLessThanOrEqual(10);
    const last = r.entries[r.entries.length - 1];
    expect(last?.message).toContain("line 199");
  });

  it("tailSinceMarker returns only bytes added after the marker", async () => {
    await fs.writeFile(p, "Older content\n", "utf-8");
    const stat = await fs.stat(p);
    const marker = { byte_offset: stat.size, set_at_ms: Date.now() };

    await fs.appendFile(p, "Brand new error: kaboom\n", "utf-8");
    const r = await tailSinceMarker(p, marker);
    expect(r.bytes).toBeGreaterThan(0);
    expect(r.entries.some((e) => e.message.includes("kaboom"))).toBe(true);
  });

  it("grepLog returns matches with line numbers", async () => {
    await fs.writeFile(
      p,
      ["one", "Error: bad", "two", "Error: worse", "three"].join("\n") + "\n",
      "utf-8"
    );
    const r = await grepLog(p, "Error", { max_matches: 10, max_kb: 64 });
    expect(r.total_matches).toBe(2);
    expect(r.matches.length).toBe(2);
    expect(r.matches[0]?.message).toContain("Error");
  });

  it("grepLog gracefully handles invalid regex", async () => {
    await fs.writeFile(p, "anything\n", "utf-8");
    const r = await grepLog(p, "[unterminated");
    expect(r.matches).toEqual([]);
    expect(r.total_matches).toBe(0);
  });
});
