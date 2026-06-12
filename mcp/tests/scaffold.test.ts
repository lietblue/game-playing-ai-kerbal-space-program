import { describe, expect, it } from "vitest";

import { loadTemplate, renderTemplate } from "../src/scaffold/engine.js";
import {
  TEMPLATES,
  TEMPLATE_NAMES,
  getTemplate,
  summarizeParams
} from "../src/scaffold/templates.js";

describe("scaffold templates registry", () => {
  it("ships exactly 8 mission templates", () => {
    expect(TEMPLATE_NAMES.length).toBe(8);
    expect(new Set(TEMPLATE_NAMES).size).toBe(8);
  });

  it("every template has a non-empty description and notes", () => {
    for (const t of TEMPLATES) {
      expect(t.description.length).toBeGreaterThan(0);
      expect(t.notes.length).toBeGreaterThan(0);
    }
  });

  it("summarizeParams emits param/type/default rows", () => {
    const launch = getTemplate("launch");
    expect(launch).toBeDefined();
    if (!launch) return;
    const params = summarizeParams(launch);
    const target = params.find((p) => p.param === "target_altitude_m");
    expect(target?.type).toBe("number");
    expect(target?.default).toBe(80_000);
  });
});

describe("scaffold render engine", () => {
  it("substitutes {{var}} placeholders", () => {
    const r = renderTemplate("hi {{name}}!", { name: "Mun" });
    expect(r.rendered).toBe("hi Mun!");
    expect(r.used_vars).toContain("name");
    expect(r.missing_vars).toEqual([]);
  });

  it("reports missing vars without throwing", () => {
    const r = renderTemplate("a={{a}} b={{b}}", { a: 1 });
    expect(r.missing_vars).toEqual(["b"]);
    expect(r.rendered).toContain("<<missing:b>>");
  });

  it("reports unknown vars passed in but not used", () => {
    const r = renderTemplate("only={{x}}", { x: 1, extra: 2 });
    expect(r.unknown_vars).toEqual(["extra"]);
  });

  it("stringifies non-string values predictably", () => {
    const r = renderTemplate("n={{n}} b={{b}}", { n: 42, b: true });
    expect(r.rendered).toBe("n=42 b=true");
  });
});

describe("scaffold launch template renders", () => {
  it("loads and renders launch.ks with full params", async () => {
    const raw = await loadTemplate("launch");
    expect(raw.length).toBeGreaterThan(100);

    const r = renderTemplate(raw, {
      target_altitude_m: 100_000,
      target_heading_deg: 90,
      turn_start_alt: 1_000,
      turn_end_alt: 45_000,
      countdown_secs: 3
    });
    expect(r.missing_vars).toEqual([]);
    expect(r.rendered).toContain("LOCAL TARGET_ALT IS 100000.");
    expect(r.rendered).toContain("LOCAL TARGET_HDG IS 90.");
    expect(r.rendered).toContain("FROM { LOCAL T IS 3. }");
  });
});
