#!/usr/bin/env node
// End-to-end telnet connectivity probe against a remote kOS instance.
// Stays out of the vitest suite on purpose - run manually with:
//   node tests/remote_smoke.mjs
//
// Edit HOST / PORT below if you want to point at a different rig.

import { KosSession } from "../dist/telnet/session.js";

const HOST = "100.106.47.83";
const PORT = 5410;
const OVERALL_TIMEOUT_MS = 10_000;

const cfg = {
  telnet: {
    host: HOST,
    port: PORT,
    terminal: "XTERM",
    rows: 24,
    cols: 80,
  },
  archive: {
    ksp_install_dir: null,
    auto_detect: false,
  },
  session: {
    history_kb: 100,
    default_wait_timeout_ms: 8000,
  },
};

const startedAt = Date.now();

const overallTimer = setTimeout(() => {
  console.error(`[remote-smoke] FATAL: overall timeout (${OVERALL_TIMEOUT_MS}ms) exceeded`);
  process.exit(1);
}, OVERALL_TIMEOUT_MS);
overallTimer.unref?.();

function describeError(err) {
  if (!err || typeof err !== "object") return String(err);
  const parts = [];
  if (err.code) parts.push(`code=${err.code}`);
  if (err.errno !== undefined) parts.push(`errno=${err.errno}`);
  if (err.address) parts.push(`address=${err.address}`);
  if (err.port !== undefined) parts.push(`port=${err.port}`);
  if (err.syscall) parts.push(`syscall=${err.syscall}`);
  parts.push(`message=${err.message ?? String(err)}`);
  return parts.join(" ");
}

const session = new KosSession(cfg);

let tcpOk = false;
let welcomeOk = false;
let cpus = [];
let exitCode = 1;

try {
  console.log(`[remote-smoke] target = ${HOST}:${PORT}`);
  console.log(`[remote-smoke] connecting...`);
  await session.ensureConnected();
  tcpOk = true;
  console.log(`[remote-smoke] TCP + telnet handshake OK (state=${JSON.stringify(session.getState().mode)})`);

  console.log(`[remote-smoke] requesting CPU menu...`);
  cpus = await session.listCpus({ refresh: true });

  const screen = session.readScreen();
  const welcomeText = screen.text;
  welcomeOk = /CPU/i.test(welcomeText) || /kOS/i.test(welcomeText) || /Telnet/i.test(welcomeText) || cpus.length > 0;

  console.log(`[remote-smoke] welcome text captured (${welcomeText.length} chars, welcome_signature_seen=${welcomeOk})`);
  console.log(`[remote-smoke] welcome preview (first 240 chars):`);
  console.log("---8<---");
  console.log(welcomeText.slice(0, 240));
  console.log("--->8---");

  console.log(`[remote-smoke] parsed CPUs: count=${cpus.length}`);
  for (const cpu of cpus) {
    console.log(
      `  [${cpu.index}] vessel="${cpu.vessel}" cpu_tag="${cpu.cpu_tag}" gui_open=${cpu.gui_open} other_telnets=${cpu.other_telnets}`
    );
  }

  exitCode = 0;
} catch (err) {
  console.error(`[remote-smoke] FAILED: ${describeError(err)}`);
  if (err && err.stack) {
    console.error(err.stack);
  }
  exitCode = 1;
} finally {
  try {
    await session.shutdown();
    console.log(`[remote-smoke] disconnected`);
  } catch (err) {
    console.error(`[remote-smoke] shutdown error: ${describeError(err)}`);
  }
  clearTimeout(overallTimer);
  const elapsed = Date.now() - startedAt;
  console.log(
    `[remote-smoke] summary: tcp_ok=${tcpOk} welcome_ok=${welcomeOk} cpus=${cpus.length} elapsed_ms=${elapsed} exit=${exitCode}`
  );
  process.exit(exitCode);
}
