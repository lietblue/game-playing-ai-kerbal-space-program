import { promises as fs } from "node:fs";
import path from "node:path";

import type { KosSession } from "../telnet/session.js";
import { KMCP_SENTINEL } from "../telnet/sentinel.js";
import { kosCompile, kosString } from "./runner.js";

export type WriteMode = "auto" | "fs" | "telnet";

export interface WriteFileOptions {
  /** Choose how the upload happens. Defaults to `auto`. */
  mode?: WriteMode;
  /** When true, COMPILE the file after upload. */
  compile?: boolean;
  /**
   * Where the resulting `.ks` should ultimately live (volume name without
   * trailing colon). Defaults to `0` (the archive). When the target is not
   * the archive, the upload still goes to `0:` first and is then COPYPATHed
   * into the destination volume.
   */
  targetVolume?: string;
}

export interface WriteFileResult {
  ok: boolean;
  /** Where the file ends up on a kOS volume, e.g. `1:/launch.ks`. */
  kos_path: string;
  /** Size of the source code in bytes. */
  bytes: number;
  /** The strategy actually picked (helpful when mode = auto). */
  strategy: WriteMode;
  /** Path of the compiled `.ksm` if `compile` was true. */
  compiled_to?: string;
  /** Free-form telnet output captured along the way. */
  output?: string;
  duration_ms: number;
  timed_out: boolean;
  error?: string;
}

const FS_THRESHOLD_BYTES = 200;
const TELNET_CHUNK_SIZE = 256;

export interface ReadFileResult {
  ok: boolean;
  kos_path: string;
  /** Local-disk path that was actually read, when applicable. */
  fs_path: string | null;
  content: string;
  strategy: "fs" | "telnet";
  duration_ms: number;
  error?: string;
}

export interface TransferDeps {
  session: KosSession;
  /** Resolved archive root, e.g. `<KSP>/Ships/Script`. */
  archiveRoot: string | null;
}

/**
 * High-level kerboscript file uploader. Picks between writing to the local
 * archive volume on disk (fast for big files) and streaming the file in
 * piece by piece over telnet (works without a configured KSP path).
 */
export async function writeFile(
  deps: TransferDeps,
  rawPath: string,
  code: string,
  opts: WriteFileOptions = {}
): Promise<WriteFileResult> {
  const start = Date.now();
  const targetVolume = opts.targetVolume ?? "0";
  const { volume, rel } = splitVolumeAndPath(rawPath, targetVolume);
  const ksPath = `${volume}:/${rel.replace(/^\/+/, "")}`;
  const bytes = Buffer.byteLength(code, "utf-8");
  let strategy: WriteMode = opts.mode ?? "auto";
  if (strategy === "auto") {
    strategy = bytes > FS_THRESHOLD_BYTES && deps.archiveRoot ? "fs" : "telnet";
  }
  if (strategy === "fs" && !deps.archiveRoot) {
    return failure(start, ksPath, bytes, "fs", "fs mode requires archive.ksp_install_dir to be set");
  }

  try {
    if (strategy === "fs") {
      const archiveRoot = deps.archiveRoot!;
      const fsPath = path.join(archiveRoot, normalizeRel(rel));
      await fs.mkdir(path.dirname(fsPath), { recursive: true });
      await fs.writeFile(fsPath, code, "utf-8");
      // If the target is somewhere else than the archive, telnet-side copy.
      if (volume !== "0") {
        const archivePath = `0:/${rel.replace(/^\/+/, "")}`;
        const copy = await sendStatement(
          deps.session,
          `COPYPATH(${kosString(archivePath)}, ${kosString(ksPath)})`,
          5_000
        );
        if (!copy.ok) {
          return failure(start, ksPath, bytes, "fs", `COPYPATH timed out after fs write`, copy.output);
        }
      }
    } else {
      // telnet mode: open + clear + write in chunks
      const opener = `SET F TO OPEN(${kosString(ksPath)}) OR CREATE(${kosString(ksPath)}). F:CLEAR.`;
      const init = await sendStatement(deps.session, opener, 5_000);
      if (!init.ok) {
        return failure(start, ksPath, bytes, "telnet", "failed to open/create file", init.output);
      }
      for (let i = 0; i < code.length; i += TELNET_CHUNK_SIZE) {
        const chunk = code.slice(i, i + TELNET_CHUNK_SIZE);
        const stmt = `F:WRITE(${kosString(chunk)}).`;
        const r = await sendStatement(deps.session, stmt, 5_000);
        if (!r.ok) {
          return failure(start, ksPath, bytes, "telnet", `failed at byte ${i}`, r.output);
        }
      }
      // We deliberately do not close F - kOS auto-closes when the variable
      // falls out of scope, and an explicit :CLOSE is not in the public API.
    }

    let compiledTo: string | undefined;
    let lastOutput: string | undefined;
    if (opts.compile) {
      const compiled = await kosCompile(deps.session, ksPath, undefined, { timeoutMs: 15_000 });
      lastOutput = compiled.output;
      if (!compiled.ok) {
        return {
          ok: false,
          kos_path: ksPath,
          bytes,
          strategy,
          duration_ms: Date.now() - start,
          timed_out: compiled.timed_out,
          output: lastOutput,
          error: "COMPILE timed out"
        };
      }
      compiledTo = compiled.dst;
    }

    return {
      ok: true,
      kos_path: ksPath,
      bytes,
      strategy,
      duration_ms: Date.now() - start,
      timed_out: false,
      compiled_to: compiledTo,
      output: lastOutput
    };
  } catch (err) {
    return failure(start, ksPath, bytes, strategy, (err as Error).message);
  }
}

export async function readFile(deps: TransferDeps, rawPath: string): Promise<ReadFileResult> {
  const start = Date.now();
  const { volume, rel } = splitVolumeAndPath(rawPath, "0");
  const ksPath = `${volume}:/${rel.replace(/^\/+/, "")}`;

  if (volume === "0" && deps.archiveRoot) {
    const fsPath = path.join(deps.archiveRoot, normalizeRel(rel));
    try {
      const content = await fs.readFile(fsPath, "utf-8");
      return {
        ok: true,
        kos_path: ksPath,
        fs_path: fsPath,
        content,
        strategy: "fs",
        duration_ms: Date.now() - start
      };
    } catch (err) {
      // Fall through to telnet on ENOENT etc - the file may live in the local
      // volume only, even when the path starts with `0:`.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        return {
          ok: false,
          kos_path: ksPath,
          fs_path: fsPath,
          content: "",
          strategy: "fs",
          duration_ms: Date.now() - start,
          error: (err as Error).message
        };
      }
    }
  }

  // Telnet-side fallback: copy the file to archive (where we *can* read it from
  // disk) only if we know the archive root. Otherwise stream OPEN():READALL.
  const buf = await readViaTelnet(deps.session, ksPath);
  return {
    ok: buf.ok,
    kos_path: ksPath,
    fs_path: null,
    content: buf.content,
    strategy: "telnet",
    duration_ms: Date.now() - start,
    error: buf.ok ? undefined : buf.error
  };
}

async function readViaTelnet(session: KosSession, ksPath: string): Promise<{ ok: boolean; content: string; error?: string }> {
  // Stash the file content into a global, then PRINT it. We cap output by
  // chopping into lines so the screen does not get mangled - but for the
  // basic version we just print all of it and let the agent handle line caps.
  const stmt = `PRINT OPEN(${kosString(ksPath)}):READALL`;
  const out = await sendStatement(session, stmt, 10_000);
  if (!out.ok) return { ok: false, content: "", error: "telnet read timed out" };
  return { ok: true, content: extractTrailingBlock(out.output) };
}

function extractTrailingBlock(screen: string): string {
  // Best-effort: take everything between the echoed `PRINT OPEN(...)` line
  // and the completion sentinel that `runStatement` appended. The sentinel
  // is echoed twice in the screen (the kerboscript source line emitted by
  // local echo, then the actual sentinel value PRINTed back) - we want to
  // cut at the FIRST line whose content equals the bare sentinel, i.e. the
  // value-emit. Anything before it inside that window is the file body.
  const lines = screen.split(/\r?\n/);
  let endIdx = lines.length;
  let echoIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i] ?? "";
    if (l.includes(KMCP_SENTINEL) && !l.includes(`"${KMCP_SENTINEL}"`)) {
      endIdx = i;
      break;
    }
  }
  for (let i = endIdx - 1; i >= 0; i--) {
    if (/^PRINT\s+OPEN\(/i.test((lines[i] ?? "").trim())) {
      echoIdx = i;
      break;
    }
  }
  if (echoIdx < 0) {
    return lines.slice(Math.max(0, endIdx - 30), endIdx).join("\n");
  }
  return lines
    .slice(echoIdx + 1, endIdx)
    .filter((l) => !l.includes(`"${KMCP_SENTINEL}"`))
    .join("\n")
    .replace(/\s+$/g, "");
}

interface SendStatementResult {
  ok: boolean;
  output: string;
  timed_out: boolean;
}

async function sendStatement(session: KosSession, statement: string, timeoutMs: number): Promise<SendStatementResult> {
  return session.runStatement(statement, { timeoutMs });
}

function failure(
  start: number,
  ksPath: string,
  bytes: number,
  strategy: WriteMode,
  reason: string,
  output?: string
): WriteFileResult {
  return {
    ok: false,
    kos_path: ksPath,
    bytes,
    strategy,
    duration_ms: Date.now() - start,
    timed_out: false,
    output,
    error: reason
  };
}

function splitVolumeAndPath(input: string, defaultVolume: string): { volume: string; rel: string } {
  const colonIdx = input.indexOf(":");
  if (colonIdx > 0 && colonIdx < 6) {
    const vol = input.slice(0, colonIdx).trim();
    const rest = input.slice(colonIdx + 1).replace(/\\/g, "/");
    return { volume: vol === "" ? defaultVolume : vol, rel: rest };
  }
  return { volume: defaultVolume, rel: input.replace(/\\/g, "/") };
}

function normalizeRel(rel: string): string {
  return rel.replace(/^\/+/, "").replace(/\\/g, "/");
}
