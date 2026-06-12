import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  BootGenError,
  recorderPaths,
  renderBootScript,
  validateChannels,
  validateSessionId
} from "../src/recorder/bootgen.js";
import {
  dumpFromFs,
  parseCsv,
  readStatusFromFs,
  tailFromFs
} from "../src/recorder/tail.js";
import { RecorderRegistry } from "../src/recorder/registry.js";

describe("recorder bootgen", () => {
  it("rejects bad session ids and channels", () => {
    expect(() => validateSessionId("bad id")).toThrow(BootGenError);
    expect(() => validateSessionId("ok_id-2")).not.toThrow();

    expect(() => validateChannels([])).toThrow(/at least one/);
    expect(() => validateChannels([{ name: "bad name", expr: "1" }])).toThrow(/channel name/);
    expect(() => validateChannels([{ name: "alt", expr: "" }])).toThrow(/empty/);
    expect(() => validateChannels([{ name: "alt", expr: "SHIP:ALTITUDE." }])).toThrow(/period/);
    expect(() => validateChannels([{ name: "alt", expr: "SHIP:\nALT" }])).toThrow(/forbidden/);
    expect(() =>
      validateChannels([
        { name: "alt", expr: "SHIP:ALTITUDE" },
        { name: "alt", expr: "SHIP:ALTITUDE" }
      ])
    ).toThrow(/duplicate/);
  });

  it("renders the boot script with statically expanded channels at 2 Hz", () => {
    const text = renderBootScript({
      sessionId: "demo",
      hz: 2,
      channels: [
        { name: "alt", expr: "SHIP:ALTITUDE" },
        { name: "vel", expr: "SHIP:VELOCITY:SURFACE:MAG" },
        { name: "fuel", expr: "SHIP:LIQUIDFUEL" }
      ]
    });
    expect(text).toContain('LOCAL SESS IS "demo".');
    expect(text).toContain('LOCAL HEADER IS "t,alt,vel,fuel".');
    expect(text).toContain('SET LINE TO LINE + "," + (SHIP:ALTITUDE):TOSTRING.');
    expect(text).toContain('SET LINE TO LINE + "," + (SHIP:VELOCITY:SURFACE:MAG):TOSTRING.');
    expect(text).toContain('SET LINE TO LINE + "," + (SHIP:LIQUIDFUEL):TOSTRING.');
    expect(text).toContain("WAIT 0.5.");
    expect(text).toContain('IF C:HASKEY("stop") AND C["stop"]');
    expect(text).toContain('IF C:HASKEY("clear") AND C["clear"]');
    expect(text).toContain("LOG \"READY:\" + TIME:SECONDS TO SPATH.");
  });

  it("recorderPaths produces canonical archive paths", () => {
    const p = recorderPaths("abc-123");
    expect(p).toEqual({
      dataKos: "0:/recorder/abc-123/data.csv",
      cmdKos: "0:/recorder/abc-123/cmd.json",
      statusKos: "0:/recorder/abc-123/status",
      rel: "recorder/abc-123"
    });
  });
});

describe("recorder tail", () => {
  it("parses csv into typed rows and tracks latest_t", () => {
    const csv = "t,alt,vel\n0.0,100,0\n0.5,110.5,3.2\n1.1,120,7.0";
    const parsed = parseCsv(csv);
    expect(parsed.header).toEqual(["t", "alt", "vel"]);
    expect(parsed.rows).toHaveLength(3);
    expect(parsed.rows[1]).toEqual({ t: 0.5, alt: 110.5, vel: 3.2 });
    expect(parsed.latest_t).toBe(1.1);
  });

  it("filters by since_t and respects limit when reading from disk", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ksm-rec-"));
    const file = path.join(dir, "data.csv");
    try {
      await fs.writeFile(
        file,
        ["t,alt", "0.0,100", "1.0,110", "2.0,120", "3.0,130"].join("\n"),
        "utf-8"
      );
      const r = await tailFromFs(file, { sinceT: 1.0 });
      expect(r.rows).toEqual([
        { t: 2, alt: 120 },
        { t: 3, alt: 130 }
      ]);
      expect(r.latest_t).toBe(3);
      expect(r.total_rows).toBe(4);

      const limited = await tailFromFs(file, { limit: 2 });
      expect(limited.rows.map((row) => row["t"])).toEqual([2, 3]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("dumpFromFs renders csv / json / ndjson", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ksm-rec-"));
    const file = path.join(dir, "data.csv");
    try {
      await fs.writeFile(file, "t,alt\n0.0,100\n1.0,110\n", "utf-8");

      const csv = await dumpFromFs(file, "csv");
      expect(csv.format).toBe("csv");
      expect(csv.content.split("\n")).toEqual(["t,alt", "0,100", "1,110"]);

      const json = await dumpFromFs(file, "json");
      expect(json.format).toBe("json");
      expect(JSON.parse(json.content)).toEqual([
        { t: 0, alt: 100 },
        { t: 1, alt: 110 }
      ]);

      const nd = await dumpFromFs(file, "ndjson");
      expect(nd.format).toBe("ndjson");
      expect(nd.content.split("\n").map((l) => JSON.parse(l))).toEqual([
        { t: 0, alt: 100 },
        { t: 1, alt: 110 }
      ]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("tailFromFs returns empty when the file is missing", async () => {
    const r = await tailFromFs(path.join(os.tmpdir(), `nope-${Date.now()}.csv`));
    expect(r.rows).toEqual([]);
    expect(r.latest_t).toBe(0);
    expect(r.total_rows).toBe(0);
  });

  it("readStatusFromFs reflects READY / STOPPED transitions", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ksm-rec-"));
    const file = path.join(dir, "status");
    try {
      await fs.writeFile(file, "READY:42.5\n", "utf-8");
      let s = await readStatusFromFs(file);
      expect(s.state).toBe("running");
      expect(s.latest_event_t).toBe(42.5);

      await fs.writeFile(file, "READY:42.5\nSTOPPED:60.0\n", "utf-8");
      s = await readStatusFromFs(file);
      expect(s.state).toBe("stopped");
      expect(s.latest_event_t).toBe(60.0);

      const missing = await readStatusFromFs(path.join(dir, "absent"));
      expect(missing.state).toBe("unknown");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("recorder registry persistence", () => {
  let archiveRoot = "";

  beforeEach(async () => {
    archiveRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ksm-arc-"));
  });
  afterEach(async () => {
    await fs.rm(archiveRoot, { recursive: true, force: true });
  });

  it("round-trips sessions through 0:/recorder/_index.json", async () => {
    const a = new RecorderRegistry();
    a.upsert({
      id: "alpha",
      recorder_cpu_tag: "rec",
      channels: [{ name: "alt", expr: "SHIP:ALTITUDE" }],
      hz: 2,
      ring_size_bytes: 600,
      flush_to_archive: true,
      data_path: "0:/recorder/alpha/data.csv",
      cmd_path: "0:/recorder/alpha/cmd.json",
      status_path: "0:/recorder/alpha/status",
      data_fs_path: null,
      cmd_fs_path: null,
      status_fs_path: null,
      state: "running",
      created_at: 1
    });
    a.upsert({
      id: "beta",
      recorder_cpu_tag: null,
      channels: [{ name: "vel", expr: "SHIP:VELOCITY:SURFACE:MAG" }],
      hz: 5,
      ring_size_bytes: 600,
      flush_to_archive: true,
      data_path: "0:/recorder/beta/data.csv",
      cmd_path: "0:/recorder/beta/cmd.json",
      status_path: "0:/recorder/beta/status",
      data_fs_path: null,
      cmd_fs_path: null,
      status_fs_path: null,
      state: "stopped",
      created_at: 2
    });
    await a.saveToArchive(archiveRoot);

    const b = new RecorderRegistry();
    await b.loadFromArchive(archiveRoot);
    const list = b.list().map((s) => s.id);
    expect(list).toEqual(["alpha", "beta"]);
    expect(b.get("alpha")?.state).toBe("running");
    b.remove("alpha");
    expect(b.list().map((s) => s.id)).toEqual(["beta"]);
  });

  it("loadFromArchive tolerates missing or malformed indices", async () => {
    const r = new RecorderRegistry();
    await r.loadFromArchive(archiveRoot);
    expect(r.list()).toEqual([]);

    const indexPath = path.join(archiveRoot, "recorder", "_index.json");
    await fs.mkdir(path.dirname(indexPath), { recursive: true });
    await fs.writeFile(indexPath, "{not json", "utf-8");
    await r.loadFromArchive(archiveRoot);
    expect(r.list()).toEqual([]);
  });
});

describe("cmd.json round-trip via fs", () => {
  it("the boot loop's expected JSON shape parses cleanly both directions", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ksm-cmd-"));
    const file = path.join(dir, "cmd.json");
    try {
      await fs.writeFile(file, JSON.stringify({ stop: true }), "utf-8");
      const back = JSON.parse(await fs.readFile(file, "utf-8")) as { stop?: boolean };
      expect(back).toEqual({ stop: true });

      await fs.writeFile(file, JSON.stringify({ clear: true }), "utf-8");
      expect(JSON.parse(await fs.readFile(file, "utf-8"))).toEqual({ clear: true });

      await fs.writeFile(file, JSON.stringify({ state: "running" }), "utf-8");
      expect(JSON.parse(await fs.readFile(file, "utf-8"))).toEqual({ state: "running" });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
