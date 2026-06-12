import { promises as fs } from "node:fs";
import path from "node:path";
import { watch as chokidarWatch } from "chokidar";

import type { KosSession } from "../telnet/session.js";
import { kosString } from "../lifecycle/runner.js";
import { writeFile as kosWriteFile } from "../lifecycle/transfer.js";
import { powerStatus } from "../lifecycle/volumes.js";
import {
  renderBootScript,
  recorderPaths,
  validateChannels,
  validateSessionId,
  type BootChannel
} from "./bootgen.js";
import { readStatusFromFs, type RecorderState } from "./tail.js";
import type { RecorderRegistry, RecorderSession } from "./registry.js";

const READY_TIMEOUT_MS = 30_000;
const READY_POLL_INTERVAL_MS = 1_000;

export interface InstallParams {
  /** Optional explicit recorder CPU tag. When omitted we pick a non-active one. */
  recorderCpuTag?: string;
  channels: BootChannel[];
  scheduleHz: number;
  ringSizeBytes: number;
  flushToArchive: boolean;
  onExisting: "replace" | "stop_existing" | "error";
  /** Caller-supplied session id; auto-generated if absent. */
  sessionId?: string;
}

export interface InstallContext {
  session: KosSession;
  archiveRoot: string | null;
  registry: RecorderRegistry;
}

export interface InstallResult {
  ok: true;
  session: RecorderSession;
}

export interface InstallFailure {
  ok: false;
  error: { code: string; message: string; details?: unknown };
}

export type InstallReturn = InstallResult | InstallFailure;

/**
 * One-click recorder install:
 *   1. Resolve a recorder CPU tag (auto if not specified).
 *   2. Render the boot script with the channels statically expanded.
 *   3. Lay down boot.ks + cmd.json on the archive (FS preferred, telnet fallback).
 *   4. From the primary CPU, COPYPATH the boot script onto the recorder
 *      volume, set BOOTFILENAME, then DEACTIVATE/ACTIVATE.
 *   5. Wait until the recorder writes a `READY:` line into the status file.
 */
export async function installAndStart(
  ctx: InstallContext,
  params: InstallParams
): Promise<InstallReturn> {
  const sessionId = params.sessionId ?? generateSessionId();
  try {
    validateSessionId(sessionId);
    validateChannels(params.channels);
  } catch (err) {
    return failure("invalid_input", (err as Error).message);
  }
  if (!(params.scheduleHz > 0)) {
    return failure("invalid_input", `scheduleHz must be > 0 (got ${params.scheduleHz})`);
  }

  const existing = ctx.registry.get(sessionId);
  if (existing) {
    if (params.onExisting === "error") {
      return failure("session_exists", `session ${sessionId} already exists`);
    }
    if (params.onExisting === "stop_existing") {
      await writeCmd(ctx, existing, { stop: true });
      return failure(
        "stop_existing_pending",
        `existing session ${sessionId} marked stopped; rerun install_and_start to replace`
      );
    }
    // "replace" - fall through, we'll overwrite the boot+data.
  }

  const cpuTag = params.recorderCpuTag ?? (await pickRecorderCpu(ctx));
  if (!cpuTag) {
    return failure(
      "no_recorder_cpu",
      "could not auto-detect a recorder CPU; pass recorder_cpu_tag explicitly"
    );
  }

  const bootText = renderBootScript({
    sessionId,
    channels: params.channels,
    hz: params.scheduleHz
  });
  const paths = recorderPaths(sessionId);

  // Prepare data + cmd + status so they exist before the recorder runs.
  let dataFsPath: string | null = null;
  let cmdFsPath: string | null = null;
  let statusFsPath: string | null = null;
  let bootKosPath = `0:/${paths.rel}/boot.ks`;

  if (ctx.archiveRoot) {
    const sessDir = path.join(ctx.archiveRoot, paths.rel);
    await fs.mkdir(sessDir, { recursive: true });
    dataFsPath = path.join(sessDir, "data.csv");
    cmdFsPath = path.join(sessDir, "cmd.json");
    statusFsPath = path.join(sessDir, "status");
    // Reset previous status so we wait for a fresh READY line.
    await fs.writeFile(statusFsPath, "", "utf-8");
    await fs.writeFile(cmdFsPath, JSON.stringify({ state: "running" }), "utf-8");
    // Boot script via fs path then COPYPATH on the kOS side.
    await fs.writeFile(path.join(sessDir, "boot.ks"), bootText, "utf-8");
  } else {
    // No archive - upload via telnet. cmd.json + status will live on
    // archive volume too, but we cannot pre-touch them; the boot script
    // creates the data + status on demand. cmd writes happen via telnet.
    const w = await kosWriteFile(
      { session: ctx.session, archiveRoot: null },
      bootKosPath,
      bootText,
      { mode: "telnet", compile: false, targetVolume: "0" }
    );
    if (!w.ok) {
      return failure("boot_upload_failed", w.error ?? "unknown telnet write error");
    }
    // Touch cmd.json with the running state so the boot loop sees a sane
    // starting cmd file. We do this via WRITEJSON over telnet.
    const initCmd = `WRITEJSON(LEXICON("state", "running"), ${kosString(paths.cmdKos)})`;
    await sendStatement(ctx.session, initCmd, 5_000);
  }

  // Telnet sequence: copy boot.ks onto the recorder volume, then bounce it.
  const recorderBootPath = "boot/recorder.ks";
  const script = [
    `SET REC TO PROCESSOR(${kosString(cpuTag)}).`,
    `SET RV TO REC:VOLUME:NAME.`,
    `COPYPATH(${kosString(bootKosPath)}, RV + ":/${recorderBootPath}").`,
    `SET REC:BOOTFILENAME TO ${kosString(recorderBootPath)}.`,
    `REC:DEACTIVATE.`,
    `WAIT 0.5.`,
    `REC:ACTIVATE.`
  ].join(" ");
  const bounce = await sendStatement(ctx.session, script, 12_000);
  if (!bounce.ok) {
    return failure(
      "activation_failed",
      bounce.timed_out
        ? "telnet did not return to prompt within 12s while activating recorder"
        : "no prompt observed after recorder activation",
      { output: bounce.output }
    );
  }

  // Wait for READY:
  const readyOk = await waitForReady({
    statusFsPath,
    statusKosPath: paths.statusKos,
    session: ctx.session,
    timeoutMs: READY_TIMEOUT_MS
  });
  const session: RecorderSession = {
    id: sessionId,
    recorder_cpu_tag: cpuTag,
    channels: params.channels,
    hz: params.scheduleHz,
    ring_size_bytes: params.ringSizeBytes,
    flush_to_archive: params.flushToArchive,
    data_path: paths.dataKos,
    cmd_path: paths.cmdKos,
    status_path: paths.statusKos,
    data_fs_path: dataFsPath,
    cmd_fs_path: cmdFsPath,
    status_fs_path: statusFsPath,
    state: readyOk ? "running" : "starting",
    created_at: Date.now()
  };
  ctx.registry.upsert(session);
  if (ctx.archiveRoot) {
    await ctx.registry.saveToArchive(ctx.archiveRoot).catch(() => undefined);
  }

  if (!readyOk) {
    return {
      ok: false,
      error: {
        code: "ready_timeout",
        message: `recorder did not write READY: within ${READY_TIMEOUT_MS}ms`,
        details: { session }
      }
    };
  }

  return { ok: true, session };
}

interface WaitForReadyArgs {
  statusFsPath: string | null;
  statusKosPath: string;
  session: KosSession;
  timeoutMs: number;
}

/**
 * Block until the recorder writes a `READY:` line into its status file.
 * Prefers chokidar (file system events) when archive root is known; falls
 * back to polling `EXISTS(...)` over telnet otherwise.
 */
async function waitForReady(args: WaitForReadyArgs): Promise<boolean> {
  const deadline = Date.now() + args.timeoutMs;

  if (args.statusFsPath) {
    const fsPath = args.statusFsPath;
    const initial = await readStatusFromFs(fsPath);
    if (initial.state === "running") return true;
    return await new Promise<boolean>((resolve) => {
      const watcher = chokidarWatch(fsPath, {
        ignoreInitial: false,
        awaitWriteFinish: { stabilityThreshold: 80, pollInterval: 40 }
      });
      let resolved = false;
      const finish = (ok: boolean): void => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timer);
        watcher.close().catch(() => undefined);
        resolve(ok);
      };
      const onEvent = async (): Promise<void> => {
        try {
          const status = await readStatusFromFs(fsPath);
          if (status.state === "running" || status.state === "stopped") finish(true);
        } catch {
          /* keep waiting */
        }
      };
      watcher.on("add", () => void onEvent());
      watcher.on("change", () => void onEvent());
      watcher.on("ready", () => void onEvent());
      const timer = setTimeout(() => finish(false), Math.max(100, deadline - Date.now()));
    });
  }

  // Telnet polling fallback: EXISTS(...) every 1s.
  while (Date.now() < deadline) {
    const stmt = `IF EXISTS(${kosString(args.statusKosPath)}) { PRINT "::READY_PROBE::1". } ELSE { PRINT "::READY_PROBE::0". }`;
    const out = await sendStatement(args.session, stmt, 5_000);
    if (out.ok && /::READY_PROBE::1/.test(out.output)) return true;
    await new Promise((r) => setTimeout(r, READY_POLL_INTERVAL_MS));
  }
  return false;
}

export async function pickRecorderCpu(ctx: InstallContext): Promise<string | null> {
  const r = await powerStatus(ctx.session);
  if (!r.ok) return null;
  // Prefer a CPU that is not currently the one running the agent's primary
  // session. We can't tell that directly here, so pick the first non-READY
  // (typically OFF) processor; if none, fall back to the first.
  const offline = r.processors.find((p) => p.mode !== "READY");
  if (offline) return offline.tag;
  return r.processors[0]?.tag ?? null;
}

/**
 * Write a command lexicon into cmd.json. Prefers FS for atomic-ish overwrite,
 * falls back to telnet WRITEJSON.
 */
export async function writeCmd(
  ctx: InstallContext,
  session: RecorderSession,
  cmd: Record<string, unknown>
): Promise<{ ok: boolean; via: "fs" | "telnet"; error?: string }> {
  if (session.cmd_fs_path) {
    try {
      await fs.writeFile(session.cmd_fs_path, JSON.stringify(cmd), "utf-8");
      return { ok: true, via: "fs" };
    } catch (err) {
      return { ok: false, via: "fs", error: (err as Error).message };
    }
  }
  // Telnet path: build WRITEJSON(LEXICON(k, v, ...), CPATH).
  const pairs: string[] = [];
  for (const [k, v] of Object.entries(cmd)) {
    pairs.push(`${kosString(k)}, ${formatLexValue(v)}`);
  }
  const stmt = `WRITEJSON(LEXICON(${pairs.join(", ")}), ${kosString(session.cmd_path)})`;
  const out = await sendStatement(ctx.session, stmt, 5_000);
  return out.ok
    ? { ok: true, via: "telnet" }
    : { ok: false, via: "telnet", error: out.timed_out ? "telnet timeout" : "no prompt" };
}

function formatLexValue(v: unknown): string {
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "number") return String(v);
  if (v === null || v === undefined) return "0";
  return kosString(String(v));
}

/**
 * Send a kerboscript statement and wait for the prompt. Inlined here (rather
 * than imported from runner.ts) because runner.ts keeps its `sendAndWaitForPrompt`
 * helper file-private.
 */
async function sendStatement(
  session: KosSession,
  statement: string,
  timeoutMs: number
): Promise<{ ok: boolean; output: string; timed_out: boolean }> {
  return session.runStatement(statement, { timeoutMs });
}

function generateSessionId(): string {
  const ts = new Date()
    .toISOString()
    .replace(/[-:T.Z]/g, "")
    .slice(0, 14);
  const rnd = Math.random().toString(36).slice(2, 6);
  return `s_${ts}_${rnd}`;
}

function failure(code: string, message: string, details?: unknown): InstallFailure {
  return { ok: false, error: { code, message, details } };
}

/**
 * Tear-down complement of installAndStart. Stops the recorder loop (via
 * cmd.json), optionally clears the BOOTFILENAME, and removes the on-disk
 * directory.
 */
export async function uninstall(
  ctx: InstallContext,
  session: RecorderSession,
  opts: { recorderCpuTag?: string } = {}
): Promise<{ ok: boolean; error?: string }> {
  // Tell the loop to exit (best effort - we don't fail uninstall if cmd write fails).
  await writeCmd(ctx, session, { stop: true }).catch(() => undefined);

  // Clear BOOTFILENAME so the recorder doesn't autoboot the loop again on a
  // future scene reload. Best effort.
  const tag = opts.recorderCpuTag ?? session.recorder_cpu_tag;
  if (tag) {
    const stmt = `SET PROCESSOR(${kosString(tag)}):BOOTFILENAME TO ""`;
    await sendStatement(ctx.session, stmt, 5_000).catch(() => undefined);
  }

  if (ctx.archiveRoot) {
    const sessDir = path.join(ctx.archiveRoot, `recorder/${session.id}`);
    await fs.rm(sessDir, { recursive: true, force: true }).catch(() => undefined);
  }
  ctx.registry.remove(session.id);
  if (ctx.archiveRoot) {
    await ctx.registry.saveToArchive(ctx.archiveRoot).catch(() => undefined);
  }
  return { ok: true };
}

export async function clearSession(
  ctx: InstallContext,
  session: RecorderSession
): Promise<{ ok: boolean; via: "fs" | "telnet"; error?: string }> {
  return await writeCmd(ctx, session, { clear: true });
}

export async function stopSession(
  ctx: InstallContext,
  session: RecorderSession
): Promise<{ ok: boolean; via: "fs" | "telnet"; error?: string }> {
  const r = await writeCmd(ctx, session, { stop: true });
  if (r.ok) {
    ctx.registry.patch(session.id, { state: "stopped" satisfies RecorderState });
    if (ctx.archiveRoot) {
      await ctx.registry.saveToArchive(ctx.archiveRoot).catch(() => undefined);
    }
  }
  return r;
}
