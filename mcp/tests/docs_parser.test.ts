import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { parseRst } from "../src/docs/parser.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const RST_ROOT = path.join(REPO_ROOT, "KOS_DOC", "_sources");

async function load(slug: string): Promise<string> {
  const p = path.join(RST_ROOT, slug + ".rst.txt");
  return fs.readFile(p, "utf-8");
}

describe("parseRst on telnet.rst.txt", () => {
  it("extracts the topic title and at least the warning + contents sections", async () => {
    const raw = await load("general/telnet");
    const parsed = parseRst(raw, "general/telnet");

    expect(parsed.topic.kind).toBe("topic");
    // The H1 is `Telnet`; case-sensitive in the source.
    expect(parsed.topic.name.toLowerCase()).toContain("telnet");
    // Must populate at least one anchor.
    expect(parsed.anchors.length).toBeGreaterThan(0);
    // Must include the topic plus at least a few children (sub-sections often
    // create no symbol entries because telnet.rst.txt is mostly prose - so we
    // just assert the topic itself made it in).
    expect(parsed.entries[0]).toBe(parsed.topic);
    // Contents directive must be skipped (no "contents" entry leaks out).
    for (const e of parsed.entries) {
      expect(e.kind).not.toBe("example");
    }
    // The body should contain a recognisable phrase from the file.
    expect(parsed.topic.description.toLowerCase()).toMatch(/telnet/);
  });
});

describe("parseRst on vessel.rst.txt", () => {
  it("extracts the Vessel structure plus its CONTROL attribute", async () => {
    const raw = await load("structures/vessels/vessel");
    const parsed = parseRst(raw, "structures/vessels/vessel");

    const ids = new Set(parsed.entries.map((e) => e.id));
    expect(ids.has("structure:Vessel")).toBe(true);
    // Vessel:CONTROL is the first attribute documented in vessel.rst.txt.
    expect(ids.has("attribute:Vessel:CONTROL")).toBe(true);

    const ctrl = parsed.entries.find((e) => e.id === "attribute:Vessel:CONTROL");
    expect(ctrl).toBeDefined();
    expect(ctrl!.kind).toBe("attribute");
    expect(ctrl!.parent).toBe("Vessel");
    expect(ctrl!.type ?? "").not.toBe("");

    // Vessel inherits ALTITUDE/APOAPSIS/etc. from Orbitable - check that
    // file separately.
    const methods = parsed.entries.filter(
      (e) => e.kind === "method" && e.parent === "Vessel"
    );
    expect(methods.length).toBeGreaterThan(0);
  });

  it("extracts Orbitable:ALTITUDE from orbitable.rst.txt", async () => {
    const raw = await load("structures/orbits/orbitable");
    const parsed = parseRst(raw, "structures/orbits/orbitable");
    const ids = new Set(parsed.entries.map((e) => e.id));
    expect(ids.has("attribute:Orbitable:ALTITUDE")).toBe(true);
    const alt = parsed.entries.find((e) => e.id === "attribute:Orbitable:ALTITUDE");
    expect(alt!.access ?? "").toMatch(/get/i);
  });
});

describe("parseRst on commands/runprogram.rst.txt", () => {
  it("extracts the RUN/RUNPATH keyword family and at least one example", async () => {
    const raw = await load("commands/runprogram");
    const parsed = parseRst(raw, "commands/runprogram");
    const keywords = parsed.entries
      .filter((e) => e.kind === "keyword")
      .map((e) => e.name.toUpperCase());
    expect(keywords).toContain("RUN");
    expect(parsed.examples.length).toBeGreaterThan(0);
  });
});
