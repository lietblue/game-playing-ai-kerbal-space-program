import { describe, expect, it } from "vitest";

import {
  buildAddInjection,
  buildRemoveInjection,
  newWatchId,
  parseWatchEntries,
  symbolNames as watchSymbolNames,
  WatchRegistry
} from "../src/watch/expressions.js";
import {
  BgRegistry,
  buildKillInjection,
  buildStartInjection,
  newBgName,
  symbolNames as bgSymbolNames
} from "../src/watch/bg.js";
import {
  escapeRegex,
  generateId,
  kosString,
  validateExpr,
  validateLabel,
  validateName,
  WatchValidationError
} from "../src/watch/shared.js";
import { ReplState } from "../src/watch/repl.js";
import type { HistoryEntry } from "../src/types.js";

describe("watch shared validation", () => {
  it("validateName accepts valid identifiers and rejects junk", () => {
    expect(() => validateName("a")).not.toThrow();
    expect(() => validateName("wabc12")).not.toThrow();
    expect(() => validateName("_with_underscore")).toThrow(WatchValidationError);
    expect(() => validateName("1starts_with_digit")).toThrow(WatchValidationError);
    expect(() => validateName("has space")).toThrow(WatchValidationError);
    expect(() => validateName("has-dash")).toThrow(WatchValidationError);
    expect(() => validateName("has.dot")).toThrow(WatchValidationError);
    expect(() => validateName("a".repeat(40))).toThrow(WatchValidationError);
  });

  it("validateLabel rejects characters that would break the parser", () => {
    expect(() => validateLabel("plain text")).not.toThrow();
    expect(() => validateLabel("with: colon and , comma")).not.toThrow();
    expect(() => validateLabel("with]bracket")).toThrow(WatchValidationError);
    expect(() => validateLabel("with\nnewline")).toThrow(WatchValidationError);
    expect(() => validateLabel("with\rcr")).toThrow(WatchValidationError);
  });

  it("validateExpr forbids quotes, embedded newlines and trailing periods", () => {
    expect(() => validateExpr("SHIP:ALTITUDE")).not.toThrow();
    expect(() => validateExpr("  SHIP:ALTITUDE  ")).not.toThrow();
    expect(() => validateExpr("SHIP:ALTITUDE\n")).not.toThrow(); // trailing whitespace is trimmed
    expect(() => validateExpr("")).toThrow(WatchValidationError);
    expect(() => validateExpr("   ")).toThrow(WatchValidationError);
    expect(() => validateExpr('PRINT "x"')).toThrow(WatchValidationError);
    expect(() => validateExpr("SHIP:\nALTITUDE")).toThrow(WatchValidationError);
    expect(() => validateExpr("SHIP:ALTITUDE.")).toThrow(WatchValidationError);
  });

  it("generateId yields valid kerboscript identifiers and is unique", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 200; i++) ids.add(generateId("w"));
    expect(ids.size).toBe(200);
    for (const id of ids) {
      expect(id).toMatch(/^w[a-z0-9]{5}$/);
    }
  });

  it("escapeRegex protects every meta character", () => {
    const raw = "a.b*c+?(d)|[e]\\f^g${h}";
    const re = new RegExp(`^${escapeRegex(raw)}$`);
    expect(re.test(raw)).toBe(true);
  });

  it("kosString matches lifecycle's escaping rules", () => {
    expect(kosString('hello "world"')).toBe('"hello \\"world\\""');
    expect(kosString("a\nb\tc")).toBe('"a\\nb\\tc"');
  });
});

describe("watch.add kerboscript generation", () => {
  it("renders SET / SET / WHEN injection on one line at 1 Hz", () => {
    const inj = buildAddInjection({
      id: "wabc12",
      expr: "SHIP:ALTITUDE",
      hz: 1,
      label: "alt"
    });
    expect(inj).toBe(
      "SET _W_wabc12_RUN TO TRUE. " +
        "SET _W_wabc12_LAST TO 0. " +
        "WHEN _W_wabc12_RUN AND (TIME:SECONDS - _W_wabc12_LAST > 1) THEN { " +
        "SET _W_wabc12_LAST TO TIME:SECONDS. " +
        'PRINT "[W:wabc12:alt] " + (SHIP:ALTITUDE):TOSTRING. ' +
        "PRESERVE. }"
    );
    expect(inj.includes("\n")).toBe(false);
  });

  it("uses 1/hz for the interval check at 5 Hz", () => {
    const inj = buildAddInjection({
      id: "wxyz99",
      expr: "SHIP:VELOCITY:SURFACE:MAG",
      hz: 5,
      label: ""
    });
    expect(inj).toContain("> 0.2)");
    expect(inj).toContain('"[W:wxyz99:] "');
    expect(inj).toContain("(SHIP:VELOCITY:SURFACE:MAG):TOSTRING");
  });

  it("symbolNames matches the snippet (run + last globals)", () => {
    const names = watchSymbolNames("wfoo01");
    expect(names.run).toBe("_W_wfoo01_RUN");
    expect(names.last).toBe("_W_wfoo01_LAST");
  });

  it("buildAddInjection rejects bad expr / label / hz", () => {
    expect(() =>
      buildAddInjection({ id: "wabc12", expr: "X.", hz: 1, label: "" })
    ).toThrow(WatchValidationError);
    expect(() =>
      buildAddInjection({ id: "wabc12", expr: "X", hz: 1, label: "bad]" })
    ).toThrow(WatchValidationError);
    expect(() =>
      buildAddInjection({ id: "wabc12", expr: "X", hz: 0, label: "" })
    ).toThrow(WatchValidationError);
    expect(() =>
      buildAddInjection({ id: "1bad", expr: "X", hz: 1, label: "" })
    ).toThrow(WatchValidationError);
  });

  it("buildRemoveInjection only flips the run flag", () => {
    expect(buildRemoveInjection("wabc12")).toBe("SET _W_wabc12_RUN TO FALSE.");
    expect(() => buildRemoveInjection("bad name")).toThrow(WatchValidationError);
  });

  it("newWatchId produces ids that match the generator's contract", () => {
    const id = newWatchId();
    expect(id).toMatch(/^w[a-z0-9]{5}$/);
  });
});

describe("WatchRegistry book-keeping", () => {
  it("add / list / remove / clear behaves like a Map sorted by created_at", () => {
    const reg = new WatchRegistry();
    reg.add({
      id: "wA",
      expr: "X",
      hz: 1,
      label: "a",
      symbols: { run: "_W_wA_RUN", last: "_W_wA_LAST" },
      created_at: 10
    });
    reg.add({
      id: "wB",
      expr: "Y",
      hz: 2,
      label: "b",
      symbols: { run: "_W_wB_RUN", last: "_W_wB_LAST" },
      created_at: 5
    });
    expect(reg.list().map((e) => e.id)).toEqual(["wB", "wA"]);
    expect(reg.get("wA")?.expr).toBe("X");
    expect(reg.remove("wA")).toBe(true);
    expect(reg.remove("wA")).toBe(false);
    expect(reg.list().map((e) => e.id)).toEqual(["wB"]);
    const cleared = reg.clear();
    expect(cleared.map((e) => e.id)).toEqual(["wB"]);
    expect(reg.list()).toEqual([]);
  });
});

describe("watch read history parser", () => {
  const entries: HistoryEntry[] = [
    {
      ts_ms: 1_700_000_000_000,
      text: "kOS> some preamble\r\n[W:wabc12:alt] 12345.678\r\nkOS>"
    },
    {
      ts_ms: 1_700_000_001_000,
      text:
        "[W:wabc12:alt] 12500.0\r\n" +
        "[W:wxyz99:vel] 10.5\r\n" +
        "kOS>"
    },
    {
      ts_ms: 1_700_000_002_000,
      text: "noise here, no matches"
    }
  ];

  it("extracts every match across history entries with timestamps", () => {
    const all = parseWatchEntries(entries);
    expect(all).toEqual([
      { ts_ms: 1_700_000_000_000, id: "wabc12", label: "alt", value: "12345.678" },
      { ts_ms: 1_700_000_001_000, id: "wabc12", label: "alt", value: "12500.0" },
      { ts_ms: 1_700_000_001_000, id: "wxyz99", label: "vel", value: "10.5" }
    ]);
  });

  it("filters by id when requested", () => {
    const just = parseWatchEntries(entries, { id: "wxyz99" });
    expect(just).toEqual([
      { ts_ms: 1_700_000_001_000, id: "wxyz99", label: "vel", value: "10.5" }
    ]);
  });

  it("respects the limit and keeps the most recent rows", () => {
    const limited = parseWatchEntries(entries, { limit: 2 });
    expect(limited.map((r) => r.value)).toEqual(["12500.0", "10.5"]);
  });

  it("handles empty / malformed labels gracefully", () => {
    const odd: HistoryEntry[] = [
      { ts_ms: 1, text: "[W:wblank:] empty-label\r\n[W:wonly:tag-only] " }
    ];
    const out = parseWatchEntries(odd);
    expect(out).toEqual([
      { ts_ms: 1, id: "wblank", label: "", value: "empty-label" },
      { ts_ms: 1, id: "wonly", label: "tag-only", value: "" }
    ]);
  });
});

describe("bg.start kerboscript generation", () => {
  it("wraps a single-statement code body with the WHEN trigger and PRESERVE", () => {
    const inj = buildStartInjection({
      name: "spool",
      code: "PRINT TIME:SECONDS",
      run_until: "TRUE"
    });
    expect(inj).toBe(
      "SET _BG_spool_RUN TO TRUE. " +
        "WHEN _BG_spool_RUN AND (TRUE) THEN { PRINT TIME:SECONDS. PRESERVE. }"
    );
    expect(bgSymbolNames("spool").run).toBe("_BG_spool_RUN");
  });

  it("normalises newlines inside multi-statement code to spaces", () => {
    const inj = buildStartInjection({
      name: "alarm",
      code: "SET X TO X + 1.\nPRINT X.\n",
      run_until: "X < 10"
    });
    expect(inj).toBe(
      "SET _BG_alarm_RUN TO TRUE. " +
        "WHEN _BG_alarm_RUN AND (X < 10) THEN { SET X TO X + 1. PRINT X. PRESERVE. }"
    );
  });

  it("rejects bad name / empty code / bogus run_until", () => {
    expect(() =>
      buildStartInjection({ name: "bad name", code: "X", run_until: "TRUE" })
    ).toThrow(WatchValidationError);
    expect(() =>
      buildStartInjection({ name: "alarm", code: "   ", run_until: "TRUE" })
    ).toThrow(WatchValidationError);
    expect(() =>
      buildStartInjection({ name: "alarm", code: "X", run_until: "" })
    ).toThrow(WatchValidationError);
    expect(() =>
      buildStartInjection({ name: "alarm", code: "X", run_until: 'FOO = "x"' })
    ).toThrow(WatchValidationError);
  });

  it("buildKillInjection only flips the run flag", () => {
    expect(buildKillInjection("spool")).toBe("SET _BG_spool_RUN TO FALSE.");
  });

  it("newBgName picks a kerboscript-safe identifier", () => {
    expect(newBgName()).toMatch(/^bg_[a-z0-9]{5}$/);
  });
});

describe("BgRegistry book-keeping", () => {
  it("rejects duplicate names by overwriting and returns a sorted list", () => {
    const reg = new BgRegistry();
    reg.add({
      name: "first",
      code: "X",
      run_until: "TRUE",
      symbols: { run: "_BG_first_RUN" },
      created_at: 5
    });
    reg.add({
      name: "second",
      code: "Y",
      run_until: "TRUE",
      symbols: { run: "_BG_second_RUN" },
      created_at: 1
    });
    expect(reg.list().map((e) => e.name)).toEqual(["second", "first"]);
    expect(reg.remove("second")).toBe(true);
    expect(reg.list().map((e) => e.name)).toEqual(["first"]);
  });
});

describe("ReplState", () => {
  it("tracks names case-sensitively, returns sorted, and forgets all on reset", () => {
    const s = new ReplState();
    s.track("alpha");
    s.track("beta");
    s.track("alpha");
    expect(s.trackedNames()).toEqual(["alpha", "beta"]);
    s.forgetAll();
    expect(s.trackedNames()).toEqual([]);
  });
});
