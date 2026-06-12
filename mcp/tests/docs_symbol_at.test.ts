import { describe, expect, it } from "vitest";

import type { DocEntry } from "../src/docs/parser.js";
import { DocsStore } from "../src/docs/store.js";
import { captureToken, parseTypeName, symbolAt } from "../src/docs/symbol_at.js";

function entry(over: Partial<DocEntry> & Pick<DocEntry, "id" | "kind" | "name" | "slug">): DocEntry {
  return {
    section_path: [],
    description: "",
    examples: [],
    see_also: [],
    ...over
  } as DocEntry;
}

function makeStore(): DocsStore {
  const entries: DocEntry[] = [
    entry({ id: "structure:Vessel", kind: "structure", name: "Vessel", slug: "structures/vessels/vessel" }),
    entry({
      id: "attribute:Vessel:ORBIT",
      kind: "attribute",
      name: "ORBIT",
      parent: "Vessel",
      slug: "structures/vessels/vessel",
      type: ":struct:`Orbit`",
      access: "get"
    }),
    entry({ id: "structure:Orbit", kind: "structure", name: "Orbit", slug: "structures/orbits/orbit" }),
    entry({
      id: "attribute:Orbit:APOAPSIS",
      kind: "attribute",
      name: "APOAPSIS",
      parent: "Orbit",
      slug: "structures/orbits/orbit",
      type: "scalar (m)",
      access: "get"
    })
  ];
  return new DocsStore({
    meta: {
      schema_version: 1,
      build_time: "test",
      model: "fake",
      entry_count: entries.length,
      example_count: 0,
      embedding_dim: 0,
      embedding_status: "skipped"
    },
    entries,
    examples: []
  });
}

describe("captureToken", () => {
  it("expands across colons", () => {
    expect(captureToken("set a to SHIP:ORBIT:APOAPSIS.", 0, 12)).toBe("SHIP:ORBIT:APOAPSIS");
  });

  it("strips trailing parens", () => {
    expect(captureToken("CORE:VESSEL:CONTROL().", 0, 18)).toBe("CORE:VESSEL:CONTROL");
  });

  it("returns empty when cursor is on whitespace", () => {
    expect(captureToken("   ", 0, 1)).toBe("");
  });
});

describe("parseTypeName", () => {
  it("extracts struct role types", () => {
    expect(parseTypeName(":struct:`Orbit`")).toBe("Orbit");
  });
  it("extracts struct role with display text", () => {
    expect(parseTypeName(":struct:`Vessel <vessel>`")).toBe("Vessel");
  });
  it("returns the head word for plain text", () => {
    expect(parseTypeName("Orbit")).toBe("Orbit");
  });
});

describe("symbolAt", () => {
  const store = makeStore();

  it("walks SHIP:ORBIT:APOAPSIS", () => {
    const code = "set ap to SHIP:ORBIT:APOAPSIS.";
    // Cursor sits inside `APOAPSIS`.
    const res = symbolAt(store, code, 0, 22);
    expect(res.token).toBe("SHIP:ORBIT:APOAPSIS");
    expect(res.chain).toEqual(["SHIP", "ORBIT", "APOAPSIS"]);
    const ids = res.hits.map((h) => h.entry.id);
    expect(ids).toEqual([
      "structure:Vessel",
      "attribute:Vessel:ORBIT",
      "attribute:Orbit:APOAPSIS"
    ]);
    expect(res.best?.entry.id).toBe("attribute:Orbit:APOAPSIS");
  });

  it("returns empty result on whitespace cursor", () => {
    const res = symbolAt(store, "   ", 0, 1);
    expect(res.best).toBeNull();
  });

  it("falls back to top-level attribute when no parent", () => {
    const res = symbolAt(store, "APOAPSIS", 0, 0);
    // APOAPSIS only exists as Orbit:APOAPSIS, the resolver should still pick it.
    expect(res.best?.entry.id).toBe("attribute:Orbit:APOAPSIS");
  });
});
