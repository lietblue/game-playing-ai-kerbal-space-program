import { describe, expect, it } from "vitest";

import {
  parseDeltaVBudget,
  parseEnginesRows,
  parseMassSummary,
  parsePartsRows,
  parseResourceLines,
  parseStaging
} from "../src/inspect/craft.js";
import {
  buildAddNodeStatement,
  EXECUTE_NODE_KOS_PATH,
  EXECUTE_NODE_KOS_TEMPLATE,
  parseListNodes
} from "../src/inspect/maneuver.js";
import {
  parseAttitudeFields,
  parseOrbitFields,
  parseThermalEntries,
  parseThrottleFields,
  TAGS
} from "../src/inspect/snapshot.js";
import {
  extractTaggedLine,
  extractTaggedLines,
  FIELD_DELIM,
  splitFields,
  toBool,
  toNumber
} from "../src/inspect/util.js";

/**
 * Tests for `kos_craft_* / kos_maneuver_* / kos_snapshot_*`. We never touch
 * a live telnet socket - every assertion exercises the parsing layer
 * against synthetic kOS screen dumps.
 *
 * Conventions in the mock screens:
 *  - We always wrap things in CRLF so the regex matches the same way as
 *    real kOS output.
 *  - The kOS prompt line `kOS>` is appended at the end so the helpers see
 *    a screen that "ended at the prompt" (not strictly required by these
 *    parsers, but mirrors production).
 */

const NL = "\r\n";
function screen(...lines: string[]): string {
  return lines.join(NL) + NL + "kOS> ";
}

describe("inspect/util", () => {
  it("extracts every tagged line", () => {
    const text = `unrelated chatter${NL}::TAG::a||b${NL}::TAG::c||d${NL}kOS>`;
    expect(extractTaggedLines(text, "::TAG::")).toEqual(["a||b", "c||d"]);
    expect(extractTaggedLine(text, "::TAG::")).toBe("a||b");
    expect(extractTaggedLine(text, "::MISS::")).toBeNull();
  });

  it("splits delimited fields and trims whitespace", () => {
    expect(splitFields("a||b||  c  ")).toEqual(["a", "b", "c"]);
    expect(splitFields("")).toEqual([""]);
    expect(FIELD_DELIM).toBe("||");
  });

  it("parses scalars and booleans", () => {
    expect(toNumber("3.5")).toBe(3.5);
    expect(toNumber("")).toBeNull();
    expect(toNumber(undefined)).toBeNull();
    expect(toNumber("nope")).toBeNull();
    expect(toBool("True")).toBe(true);
    expect(toBool("FALSE")).toBe(false);
    expect(toBool(" ")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// craft.* parsers
// ---------------------------------------------------------------------------

describe("inspect/craft parsers", () => {
  it("parsePartsRows extracts name/title/tag/stage/modules", () => {
    const text = screen(
      "FOR _P IN SHIP:PARTS ...",
      "::CR_PARTS::probeCoreCube||Probodobodyne RoveMate||cmd||0||ModuleCommand,ModuleSAS",
      "::CR_PARTS::fuelTankSmall||FL-T400||tank||1||",
      "::CR_PARTS::liquidEngine||LV-T45||eng-bottom||1||ModuleEnginesFX,ModuleGimbal"
    );
    const parts = parsePartsRows(text);
    expect(parts).toHaveLength(3);
    expect(parts[0]).toEqual({
      name: "probeCoreCube",
      title: "Probodobodyne RoveMate",
      tag: "cmd",
      stage: 0,
      modules: ["ModuleCommand", "ModuleSAS"]
    });
    expect(parts[1]?.modules).toEqual([]);
    expect(parts[2]?.modules).toEqual(["ModuleEnginesFX", "ModuleGimbal"]);
    expect(parts[2]?.stage).toBe(1);
  });

  it("parseEnginesRows captures thrust + isp + flags", () => {
    const text = screen(
      "::CR_ENGINES::liquidEngine||LV-T45||main||1||215||215||275||320||250||0.123||True||False||False",
      "::CR_ENGINES::sepMotor1||Sepratron||sep||3||0||0||0||0||0||0||False||False||False"
    );
    const rows = parseEnginesRows(text);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      name: "liquidEngine",
      title: "LV-T45",
      tag: "main",
      stage: 1,
      thrust: 215,
      available_thrust: 215,
      isp_atm: 275,
      isp_vac: 320,
      isp_sealevel: 250,
      fuel_flow: 0.123,
      ignition: true,
      flameout: false,
      throttle_lock: false
    });
    expect(rows[1]?.ignition).toBe(false);
  });

  it("parseResourceLines handles stage / total tags independently", () => {
    const text = screen(
      "::CR_RES_S::LiquidFuel||40||45",
      "::CR_RES_S::Oxidizer||45||55",
      "::CR_RES_T::LiquidFuel||120||135",
      "::CR_RES_T::ElectricCharge||50||50"
    );
    expect(parseResourceLines(text, "::CR_RES_S::")).toEqual([
      { name: "LiquidFuel", amount: 40, capacity: 45 },
      { name: "Oxidizer", amount: 45, capacity: 55 }
    ]);
    expect(parseResourceLines(text, "::CR_RES_T::")).toEqual([
      { name: "LiquidFuel", amount: 120, capacity: 135 },
      { name: "ElectricCharge", amount: 50, capacity: 50 }
    ]);
  });

  it("parseStaging reads header and per-stage rows", () => {
    const text = screen(
      "::CR_STG::2||3||1500||1700||1300||45.2",
      "::CR_STGR::2||1500||1700||1300||45.2",
      "::CR_STGR::1||800||900||750||60",
      "::CR_STGR::0||300||320||290||25"
    );
    const info = parseStaging(text);
    expect(info.current_stage).toBe(2);
    expect(info.total_stages).toBe(3);
    expect(info.current).toEqual({
      dv_current: 1500,
      dv_vac: 1700,
      dv_asl: 1300,
      duration: 45.2
    });
    expect(info.stages).toHaveLength(3);
    expect(info.stages[1]).toEqual({
      stage: 1,
      dv_current: 800,
      dv_vac: 900,
      dv_asl: 750,
      duration: 60
    });
  });

  it("parseDeltaVBudget surfaces total + per-stage isp", () => {
    const text = screen(
      "::CR_DV::3500||3700||3300||120||2",
      "::CR_DVR::2||1500||1700||1300||45.2||320",
      "::CR_DVR::1||800||900||750||60||280",
      "::CR_DVR::0||300||320||290||25||0"
    );
    const budget = parseDeltaVBudget(text);
    expect(budget.total).toEqual({
      dv_current: 3500,
      dv_vac: 3700,
      dv_asl: 3300,
      duration: 120
    });
    expect(budget.current_stage).toBe(2);
    expect(budget.per_stage).toHaveLength(3);
    expect(budget.per_stage[2]).toEqual({
      stage: 0,
      dv_current: 300,
      dv_vac: 320,
      dv_asl: 290,
      duration: 25,
      isp_eff: 0
    });
  });

  it("parseMassSummary derives fuel from total - dry", () => {
    const text = screen("::CR_MASS::5.4||3.2||7.1");
    const m = parseMassSummary(text);
    expect(m.total).toBe(5.4);
    expect(m.dry).toBe(3.2);
    expect(m.wet).toBe(7.1);
    expect(m.fuel).toBeCloseTo(2.2, 5);
  });
});

// ---------------------------------------------------------------------------
// maneuver.* parsers + statement builder
// ---------------------------------------------------------------------------

describe("inspect/maneuver parsers", () => {
  it("parseListNodes captures eta + dv breakdown + raw vector", () => {
    const text = screen(
      "::MN_COUNT::2",
      "::MN_NODE::120||10000120||50||10||5||51.2||3||4||5",
      "::MN_NODE::3600||10003600||100||0||0||100||0||0||100"
    );
    const r = parseListNodes(text);
    expect(r.count).toBe(2);
    expect(r.nodes[0]).toEqual({
      index: 0,
      eta: 120,
      time: 10000120,
      prograde: 50,
      normal: 10,
      radial: 5,
      dv_magnitude: 51.2,
      dv: { x: 3, y: 4, z: 5 }
    });
    expect(r.nodes[1]?.prograde).toBe(100);
    expect(r.nodes[1]?.dv).toEqual({ x: 0, y: 0, z: 100 });
  });

  it("parseListNodes handles the empty-flight-plan sentinel", () => {
    const text = screen("::MN_NONE::", "::MN_COUNT::0");
    const r = parseListNodes(text);
    expect(r.count).toBe(0);
    expect(r.nodes).toEqual([]);
  });

  it("buildAddNodeStatement uses TIME:SECONDS for eta and a literal for time", () => {
    expect(buildAddNodeStatement({ eta: 120, prograde: 50 })).toBe(
      "ADD NODE(TIME:SECONDS + 120, 0, 0, 50)."
    );
    expect(
      buildAddNodeStatement({
        time: 10_000_000,
        radial: 5,
        normal: 10,
        prograde: 50
      })
    ).toBe("ADD NODE(10000000, 5, 10, 50).");
    expect(() => buildAddNodeStatement({})).toThrow(/eta.*or.*time/);
  });

  it("execute_node.ks template targets the canonical archive path and prints BURN_COMPLETE", () => {
    expect(EXECUTE_NODE_KOS_PATH).toBe("0:/inspect/execute_node.ks");
    expect(EXECUTE_NODE_KOS_TEMPLATE).toContain("DECLARE PARAMETER nodeIndex");
    expect(EXECUTE_NODE_KOS_TEMPLATE).toContain("DECLARE PARAMETER throttleCurve");
    expect(EXECUTE_NODE_KOS_TEMPLATE).toContain("LOCK STEERING TO nd:DELTAV.");
    expect(EXECUTE_NODE_KOS_TEMPLATE).toContain("LOCK THROTTLE TO 1.");
    expect(EXECUTE_NODE_KOS_TEMPLATE).toContain('PRINT "BURN_COMPLETE:"');
  });
});

// ---------------------------------------------------------------------------
// snapshot.* parsers
// ---------------------------------------------------------------------------

describe("inspect/snapshot parsers", () => {
  it("orbit fields map cleanly to OrbitSnapshot", () => {
    const fields = [
      "100050.5", // apoapsis
      "98000", // periapsis
      "699025.25", // sma
      "0.7", // inclination
      "0.001", // ecc
      "1980.6", // period
      "Kerbin", // body name
      "240.5", // eta apo
      "1240.7" // eta peri
    ];
    const orbit = parseOrbitFields(fields);
    expect(orbit).toEqual({
      apoapsis: 100050.5,
      periapsis: 98000,
      semimajor_axis: 699025.25,
      inclination: 0.7,
      eccentricity: 0.001,
      period: 1980.6,
      body: "Kerbin",
      eta_apoapsis: 240.5,
      eta_periapsis: 1240.7
    });
  });

  it("attitude includes vector components and TWR", () => {
    const fields = [
      "12.5", "33", "1.7",
      "0.1", "0.2", "0.3",
      "5", "210", "12", "208", "1.6"
    ];
    const att = parseAttitudeFields(fields);
    expect(att.pitch).toBe(12.5);
    expect(att.roll).toBe(1.7);
    expect(att.up).toEqual({ x: 0.1, y: 0.2, z: 0.3 });
    expect(att.alpha).toBe(5);
    expect(att.airspeed).toBe(210);
    expect(att.twr).toBe(1.6);
  });

  it("thermal sorts hottest-first and exposes ratio", () => {
    const text = screen(
      "::SN_THERM::heatShield||shield||500||1500",
      "::SN_THERM::nose||nose||1200||1500",
      "::SN_THERM::wing||left||100||1000"
    );
    const list = parseThermalEntries(text);
    expect(list).toHaveLength(3);
    const sorted = [...list].sort((a, b) => (b.ratio ?? 0) - (a.ratio ?? 0));
    expect(sorted[0]?.name).toBe("nose");
    expect(sorted[0]?.ratio).toBeCloseTo(0.8, 5);
    expect(sorted[1]?.ratio).toBeCloseTo(1 / 3, 5);
    expect(sorted[2]?.ratio).toBeCloseTo(0.1, 5);
  });

  it("throttle parses booleans and string fields", () => {
    const t = parseThrottleFields(["0.6", "PROGRADE", "R(0,0,0)", "True", "False", "True", "False", "True"]);
    expect(t.throttle).toBe(0.6);
    expect(t.steering).toBe("PROGRADE");
    expect(t.rcs).toBe(true);
    expect(t.sas).toBe(false);
    expect(t.gear).toBe(true);
    expect(t.lights).toBe(true);
  });

  it("snapshot tag constants stay in sync with the kerboscript prefixes", () => {
    expect(TAGS.ORBIT).toBe("::SN_ORBIT::");
    expect(TAGS.FUEL).toBe("::SN_FUEL::");
    expect(TAGS.ATTITUDE).toBe("::SN_ATT::");
    expect(TAGS.THROTTLE).toBe("::SN_THROT::");
    expect(TAGS.TARGET).toBe("::SN_TGT::");
    expect(TAGS.TARGET_NONE).toBe("::SN_TGT_NONE::");
    expect(TAGS.SURFACE).toBe("::SN_SURF::");
    expect(TAGS.BODY).toBe("::SN_BODY::");
  });
});
