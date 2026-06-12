import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { KosSession } from "../src/telnet/session.js";
import type { KosMcpConfig } from "../src/types.js";
import { parseListFiles, parseDiskStatus, parsePowerStatus } from "../src/lifecycle/volumes.js";
import { kosString } from "../src/lifecycle/runner.js";

/**
 * Synthetic kOS welcome menu used by both the parser test and the mock
 * server below. Matches the real frame shown on telnet first connect; we
 * intentionally use CRLF line endings because that is what kOS prints over
 * the wire (per its telnet RFC854 page).
 */
const MENU_LINES = [
  "Terminal: type = XTERM, size = 80x24",
  "________________________________________________________________________________",
  "              Menu GUI   Other",
  "              Pick Open Telnets  Vessel Name (CPU tagname)",
  "              ---- ---- -------  --------------------------------",
  "               [1]   no    0     Randy Viewer (CX-4181())",
  "               [2]   yes   1     Randy Viewer (probe-core)",
  "               [3]   no    0     Lander Mk2 (lander)",
  "--------------------------------------------------------------------------------",
  "Choose a CPU to attach to by typing a selection number and pressing",
  "return/enter. Or enter [Q] to quit terminal server.",
  "--------------------------------------------------------------------------------",
  ">_"
];
const WELCOME_MENU = MENU_LINES.join("\r\n");

const TEST_CFG: KosMcpConfig = {
  telnet: { host: "127.0.0.1", port: 0, terminal: "XTERM", rows: 24, cols: 80 },
  archive: { ksp_install_dir: null, auto_detect: false },
  session: { history_kb: 100, default_wait_timeout_ms: 1500 }
};

describe("kerboscript string escaping", () => {
  it("escapes quotes, backslashes and newlines", () => {
    const raw = 'hello "world"\nthird\\line';
    expect(kosString(raw)).toBe('"hello \\"world\\"\\nthird\\\\line"');
  });
});

describe("welcome menu parser", () => {
  it("extracts every CPU row including parens-only tags", () => {
    const session = new KosSession(TEST_CFG);
    const cpus = session.parseCpuMenu(WELCOME_MENU);
    expect(cpus).toEqual([
      { index: 1, gui_open: false, other_telnets: 0, vessel: "Randy Viewer", cpu_tag: "CX-4181()" },
      { index: 2, gui_open: true, other_telnets: 1, vessel: "Randy Viewer", cpu_tag: "probe-core" },
      { index: 3, gui_open: false, other_telnets: 0, vessel: "Lander Mk2", cpu_tag: "lander" }
    ]);
    void session.shutdown();
  });

  it("returns an empty list when no CPUs are visible", () => {
    const session = new KosSession(TEST_CFG);
    const empty = `Terminal: type = XTERM, size = 80x24
__________________________________________________________________________
              Menu GUI   Other
              Pick Open Telnets  Vessel Name (CPU tagname)
              ---- ---- -------  --------------------------------
                                  <NONE>`;
    const cpus = session.parseCpuMenu(empty);
    expect(cpus).toEqual([]);
    void session.shutdown();
  });
});

describe("volume table parsers", () => {
  it("parses LIST FILES output", () => {
    const text = `Name              Size Type
------------------ ---- ---------
boot.ks            128  File
launch             0    Directory
recorder.ksm       512  File`;
    const files = parseListFiles(text);
    expect(files).toEqual([
      { name: "boot.ks", size: 128, is_dir: false },
      { name: "launch", size: 0, is_dir: true },
      { name: "recorder.ksm", size: 512, is_dir: false }
    ]);
  });

  it("parses disk_status delimited lines", () => {
    const screen = `kOS> ::KOSVOL::0|archive|999999|123456
::KOSVOL::1|local|1024|512
kOS>`;
    const volumes = parseDiskStatus(screen);
    expect(volumes).toEqual([
      { volume: 0, name: "archive", capacity: 999999, free: 123456 },
      { volume: 1, name: "local", capacity: 1024, free: 512 }
    ]);
  });

  it("parses power_status delimited lines", () => {
    const screen = `::KOSPROC::primary|READY
::KOSPROC::recorder|STARVED`;
    const procs = parsePowerStatus(screen);
    expect(procs).toEqual([
      { tag: "primary", mode: "READY" },
      { tag: "recorder", mode: "STARVED" }
    ]);
  });
});

/**
 * Spin up a barebones TCP server that pretends to be the kOS telnet endpoint
 * and verify that connect+listCpus pulls the menu through the full pipeline.
 */
describe("KosSession over a mock TCP server", () => {
  let mockServer: net.Server;
  let mockPort = 0;

  beforeAll(async () => {
    await new Promise<void>((resolve, reject) => {
      mockServer = net.createServer((socket) => {
        socket.setNoDelay(true);
        socket.on("data", () => {
          // Re-render the menu when the client tickles us.
          socket.write(`\x1b[2J\x1b[H${WELCOME_MENU}`);
        });
        // Initial frame on connect.
        socket.write(WELCOME_MENU);
      });
      mockServer.once("error", reject);
      mockServer.listen(0, "127.0.0.1", () => {
        const addr = mockServer.address();
        if (typeof addr === "object" && addr) mockPort = addr.port;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  });

  it("lists CPUs through the full client + xterm + session stack", async () => {
    const session = new KosSession({
      ...TEST_CFG,
      telnet: { ...TEST_CFG.telnet, port: mockPort }
    });
    try {
      const cpus = await session.listCpus({ refresh: true });
      expect(cpus.length).toBeGreaterThan(0);
      expect(cpus.map((c) => c.index)).toEqual([1, 2, 3]);
      expect(cpus[1]?.cpu_tag).toBe("probe-core");
      expect(cpus[1]?.gui_open).toBe(true);
    } finally {
      await session.shutdown();
    }
  });
});
