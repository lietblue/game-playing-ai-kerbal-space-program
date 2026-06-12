import { describe, expect, it } from "vitest";

import {
  buildCanRevertScript,
  buildQuickSaveListScript,
  buildRateListScript,
  buildTimewarpStatusScript,
  formatNumber,
  parseBoolean,
  parseCanRevert,
  parseQuickSaveList,
  parseRateList,
  parseTimewarpStatus,
  validateQuickSaveName
} from "../src/kuniverse/kuniverse_ops.js";
import { pickClosestRateIndex } from "../src/kuniverse/timewarp_ops.js";

describe("kerboscript builders", () => {
  it("buildQuickSaveListScript wraps the FOR loop with BEGIN/END markers", () => {
    const s = buildQuickSaveListScript();
    expect(s).toContain("KUNIVERSE:QUICKSAVELIST");
    expect(s).toContain("::QSLIST_BEGIN::");
    expect(s).toContain("::QSITEM::");
    expect(s).toContain("::QSLIST_END::");
    expect(s).toContain("FOR _X IN _QSL");
  });

  it("buildTimewarpStatusScript prints the 5 fields delimited by |", () => {
    const s = buildTimewarpStatusScript();
    expect(s).toContain("::TWSTATUS::");
    expect(s).toContain("KUNIVERSE:TIMEWARP:RATE");
    expect(s).toContain("KUNIVERSE:TIMEWARP:WARP");
    expect(s).toContain("KUNIVERSE:TIMEWARP:MODE");
    expect(s).toContain("KUNIVERSE:TIMEWARP:ISSETTLED");
    expect(s).toContain("TIME:SECONDS");
  });

  it("buildRateListScript switches sources by mode argument", () => {
    expect(buildRateListScript("current")).toContain("KUNIVERSE:TIMEWARP:RATELIST");
    expect(buildRateListScript("rails")).toContain("KUNIVERSE:TIMEWARP:RAILSRATELIST");
    expect(buildRateListScript("physics")).toContain("KUNIVERSE:TIMEWARP:PHYSICSRATELIST");
  });

  it("buildCanRevertScript queries all three boolean attributes", () => {
    const s = buildCanRevertScript();
    expect(s).toContain("KUNIVERSE:CANREVERT");
    expect(s).toContain("KUNIVERSE:CANREVERTTOLAUNCH");
    expect(s).toContain("KUNIVERSE:CANREVERTTOEDITOR");
    expect(s).toContain("::REV::");
  });
});

describe("parseQuickSaveList", () => {
  it("parses the delimited multi-line form (primary path)", () => {
    const screen = [
      'PRINT "::QSLIST_BEGIN::".',
      "::QSLIST_BEGIN::",
      "::QSITEM::quicksave",
      "::QSITEM::pre_burn",
      "::QSITEM::post_capture",
      "::QSLIST_END::",
      "kOS>"
    ].join("\n");
    expect(parseQuickSaveList(screen)).toEqual(["quicksave", "pre_burn", "post_capture"]);
  });

  it("ignores items outside the BEGIN/END markers", () => {
    const screen = [
      "::QSITEM::stale_before",
      "::QSLIST_BEGIN::",
      "::QSITEM::a",
      "::QSITEM::b",
      "::QSLIST_END::",
      "::QSITEM::stale_after",
      "kOS>"
    ].join("\n");
    expect(parseQuickSaveList(screen)).toEqual(["a", "b"]);
  });

  it("falls back to the LIST of N items: [i] = name format", () => {
    const screen = [
      "LIST of 3 items:",
      " [0] = quicksave",
      " [1] = pre_eject",
      " [2] = post_capture",
      "kOS>"
    ].join("\n");
    expect(parseQuickSaveList(screen)).toEqual(["quicksave", "pre_eject", "post_capture"]);
  });

  it("sorts the [i] = name fallback by index even when out of order", () => {
    const screen = [
      "LIST of 3 items:",
      " [2] = c",
      " [0] = a",
      " [1] = b",
      "kOS>"
    ].join("\n");
    expect(parseQuickSaveList(screen)).toEqual(["a", "b", "c"]);
  });

  it("falls back to the LIST(a, b, c) tuple form", () => {
    const screen = "PRINT KUNIVERSE:QUICKSAVELIST.\nLIST(quicksave, pre_burn, post_capture)\nkOS>";
    expect(parseQuickSaveList(screen)).toEqual(["quicksave", "pre_burn", "post_capture"]);
  });

  it("returns [] for empty / unparseable screens", () => {
    expect(parseQuickSaveList("kOS>\n")).toEqual([]);
    expect(parseQuickSaveList("")).toEqual([]);
    expect(parseQuickSaveList("nothing useful here")).toEqual([]);
  });

  it("preserves CRLF screens (kOS prints \\r\\n over the wire)", () => {
    const screen = ["::QSLIST_BEGIN::", "::QSITEM::a", "::QSITEM::b", "::QSLIST_END::"].join("\r\n");
    expect(parseQuickSaveList(screen)).toEqual(["a", "b"]);
  });
});

describe("parseTimewarpStatus", () => {
  it("parses a healthy status line with floats and booleans", () => {
    const screen = "::TWSTATUS::100|4|RAILS|True|123456.789\nkOS>";
    expect(parseTimewarpStatus(screen)).toEqual({
      rate: 100,
      warp_index: 4,
      mode: "RAILS",
      is_settled: true,
      current_time: 123456.789
    });
  });

  it("handles non-integer rates and is_settled=false", () => {
    const screen = "::TWSTATUS::1.5|0|PHYSICS|False|42";
    expect(parseTimewarpStatus(screen)).toEqual({
      rate: 1.5,
      warp_index: 0,
      mode: "PHYSICS",
      is_settled: false,
      current_time: 42
    });
  });

  it("uppercases mode regardless of how kOS printed it", () => {
    const result = parseTimewarpStatus("::TWSTATUS::5|1|rails|True|1.0");
    expect(result?.mode).toBe("RAILS");
  });

  it("returns null for malformed status frames", () => {
    expect(parseTimewarpStatus("nothing useful")).toBeNull();
    expect(parseTimewarpStatus("::TWSTATUS::oops")).toBeNull();
    expect(parseTimewarpStatus("::TWSTATUS::1|2|RAILS|notabool|3")).toBeNull();
  });
});

describe("parseRateList", () => {
  it("reads the delimited block in order", () => {
    const screen = [
      "::TWRL_BEGIN::",
      "::TWRL::1",
      "::TWRL::5",
      "::TWRL::10",
      "::TWRL::50",
      "::TWRL::100",
      "::TWRL_END::",
      "kOS>"
    ].join("\n");
    expect(parseRateList(screen)).toEqual([1, 5, 10, 50, 100]);
  });

  it("falls back to scanning bare ::TWRL:: lines if markers got truncated", () => {
    const screen = ["::TWRL::1", "::TWRL::2", "::TWRL::3"].join("\n");
    expect(parseRateList(screen)).toEqual([1, 2, 3]);
  });

  it("skips entries that don't parse as numbers", () => {
    const screen = ["::TWRL_BEGIN::", "::TWRL::1", "::TWRL::xyz", "::TWRL::3", "::TWRL_END::"].join("\n");
    expect(parseRateList(screen)).toEqual([1, 3]);
  });

  it("returns [] when nothing matches", () => {
    expect(parseRateList("kOS>")).toEqual([]);
  });
});

describe("parseCanRevert", () => {
  it("decodes the three booleans into a typed struct", () => {
    expect(parseCanRevert("::REV::True|True|False")).toEqual({
      can_revert: true,
      can_revert_to_launch: true,
      can_revert_to_editor: false
    });
    expect(parseCanRevert("::REV::false|false|false")).toEqual({
      can_revert: false,
      can_revert_to_launch: false,
      can_revert_to_editor: false
    });
  });

  it("returns null when the format is wrong or a value is unparseable", () => {
    expect(parseCanRevert("not the right format")).toBeNull();
    expect(parseCanRevert("::REV::True|True|garbage")).toBeNull();
    expect(parseCanRevert("::REV::True|True")).toBeNull();
  });
});

describe("parseBoolean", () => {
  it("is case-insensitive but strict", () => {
    expect(parseBoolean("True")).toBe(true);
    expect(parseBoolean("TRUE")).toBe(true);
    expect(parseBoolean("false")).toBe(false);
    expect(parseBoolean(" True ")).toBe(true);
    expect(parseBoolean("yes")).toBeNull();
    expect(parseBoolean("1")).toBeNull();
    expect(parseBoolean("")).toBeNull();
  });
});

describe("validateQuickSaveName", () => {
  it("accepts ordinary names (letters, digits, hyphen, underscore, dot)", () => {
    expect(() => validateQuickSaveName("ok")).not.toThrow();
    expect(() => validateQuickSaveName("a-b_c.42")).not.toThrow();
    expect(() => validateQuickSaveName("My Save 1")).not.toThrow();
  });

  it("rejects characters that would break the kerboscript string literal", () => {
    expect(() => validateQuickSaveName("")).toThrow();
    expect(() => validateQuickSaveName('a"b')).toThrow(/double-quote/);
    expect(() => validateQuickSaveName("a\\b")).toThrow(/backslash/);
    expect(() => validateQuickSaveName("a\nb")).toThrow(/CR\/LF/);
    expect(() => validateQuickSaveName("a\rb")).toThrow();
    expect(() => validateQuickSaveName("a\tb")).toThrow();
  });
});

describe("formatNumber", () => {
  it("preserves integers without a decimal point", () => {
    expect(formatNumber(0)).toBe("0");
    expect(formatNumber(42)).toBe("42");
    expect(formatNumber(-7)).toBe("-7");
  });

  it("formats floats to 3 decimals and strips trailing zeros", () => {
    expect(formatNumber(3.14)).toBe("3.14");
    expect(formatNumber(3.14159)).toBe("3.142");
    expect(formatNumber(0.5)).toBe("0.5");
  });

  it("avoids scientific notation for large values", () => {
    expect(formatNumber(150_000_000)).toBe("150000000");
    expect(formatNumber(1.5e8 + 0.5)).toBe("150000000.5");
  });

  it("throws on non-finite values", () => {
    expect(() => formatNumber(NaN)).toThrow();
    expect(() => formatNumber(Infinity)).toThrow();
  });
});

describe("pickClosestRateIndex", () => {
  it("picks the exact match when present", () => {
    expect(pickClosestRateIndex([1, 5, 10, 50, 100, 1000], 100)).toEqual({ index: 4, rate: 100 });
    expect(pickClosestRateIndex([1, 5, 10, 50, 100, 1000], 1)).toEqual({ index: 0, rate: 1 });
  });

  it("picks the closer neighbour when the target falls between two rates", () => {
    expect(pickClosestRateIndex([1, 5, 10, 50, 100], 89)).toEqual({ index: 4, rate: 100 });
    // 30 is equidistant from 10 and 50 (diff=20 each); first-hit tiebreak picks 10.
    expect(pickClosestRateIndex([1, 5, 10, 50, 100], 30)).toEqual({ index: 2, rate: 10 });
    // 35 strictly closer to 50 (diff=15) than to 10 (diff=25).
    expect(pickClosestRateIndex([1, 5, 10, 50, 100], 35)).toEqual({ index: 3, rate: 50 });
    // 7 closer to 5 (diff=2) than to 10 (diff=3).
    expect(pickClosestRateIndex([1, 5, 10, 50, 100], 7)).toEqual({ index: 1, rate: 5 });
    // 8 closer to 10 (diff=2) than to 5 (diff=3).
    expect(pickClosestRateIndex([1, 5, 10, 50, 100], 8)).toEqual({ index: 2, rate: 10 });
  });

  it("breaks ties by returning the first hit (lower index)", () => {
    expect(pickClosestRateIndex([10, 30], 20)).toEqual({ index: 0, rate: 10 });
  });

  it("works with PHYSICS rate lists (small integers)", () => {
    expect(pickClosestRateIndex([1, 2, 3, 4], 3.4)).toEqual({ index: 2, rate: 3 });
  });

  it("returns null for empty input", () => {
    expect(pickClosestRateIndex([], 5)).toBeNull();
  });
});
