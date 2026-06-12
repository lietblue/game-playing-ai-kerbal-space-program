import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import process from "node:process";

import type { KosMcpConfig } from "./types.js";

const DEFAULT_CONFIG: KosMcpConfig = {
  telnet: {
    host: "127.0.0.1",
    port: 5410,
    terminal: "XTERM",
    rows: 24,
    cols: 80
  },
  archive: {
    ksp_install_dir: null,
    auto_detect: true
  },
  session: {
    history_kb: 100,
    default_wait_timeout_ms: 10_000
  }
};

const CONFIG_FILE_NAME = "kos-mcp.config.json";

/**
 * Resolve the configuration file path with the following precedence:
 *   1. The KOS_MCP_CONFIG environment variable, if set (treated as an
 *      absolute or cwd-relative path).
 *   2. `<cwd>/kos-mcp.config.json`
 *   3. `<cwd>/config/kos-mcp.config.json`
 */
function resolveConfigPath(): string | null {
  const env = process.env.KOS_MCP_CONFIG;
  if (env && env.trim() !== "") {
    return path.resolve(process.cwd(), env);
  }
  return null;
}

async function readJsonIfExists(p: string): Promise<unknown | null> {
  try {
    const raw = await fs.readFile(p, "utf-8");
    return JSON.parse(raw);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function deepMerge<T>(base: T, override: Partial<T> | undefined | null): T {
  if (!override) return base;
  if (typeof base !== "object" || base === null) return (override as T) ?? base;
  if (typeof override !== "object" || override === null) return base;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(override as Record<string, unknown>)) {
    const baseVal = (base as Record<string, unknown>)[k];
    if (
      v !== null &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      baseVal !== null &&
      typeof baseVal === "object" &&
      !Array.isArray(baseVal)
    ) {
      out[k] = deepMerge(baseVal as Record<string, unknown>, v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out as T;
}

/**
 * Best-effort scan of common KSP install locations on Windows / Mac / Linux.
 * Returns the first existing folder that contains a `Ships` subdirectory,
 * which is the strongest signal that the folder is a real KSP install.
 */
export async function autoDetectKspInstallDir(): Promise<string | null> {
  const candidates = collectKspCandidates();
  for (const candidate of candidates) {
    if (await looksLikeKspInstall(candidate)) {
      return candidate;
    }
  }
  return null;
}

function collectKspCandidates(): string[] {
  const candidates: string[] = [];
  const home = os.homedir();
  const platform = process.platform;

  if (platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
    const programFiles = process.env["ProgramFiles"] ?? "C:\\Program Files";
    const programFilesX86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    const drives = ["C:", "D:", "E:", "F:"];
    for (const drive of drives) {
      candidates.push(
        path.join(drive + "\\", "Program Files (x86)", "Steam", "steamapps", "common", "Kerbal Space Program"),
        path.join(drive + "\\", "Program Files", "Steam", "steamapps", "common", "Kerbal Space Program"),
        path.join(drive + "\\", "SteamLibrary", "steamapps", "common", "Kerbal Space Program"),
        path.join(drive + "\\", "Games", "Kerbal Space Program"),
        path.join(drive + "\\", "Kerbal Space Program"),
        path.join(drive + "\\", "GOG Games", "Kerbal Space Program")
      );
    }
    candidates.push(
      path.join(programFilesX86, "Steam", "steamapps", "common", "Kerbal Space Program"),
      path.join(programFiles, "Steam", "steamapps", "common", "Kerbal Space Program"),
      path.join(localAppData, "GOG.com", "Kerbal Space Program"),
      path.join(localAppData, "CKAN", "Kerbal Space Program"),
      path.join(home, "Kerbal Space Program")
    );
  } else if (platform === "darwin") {
    candidates.push(
      path.join(home, "Library", "Application Support", "Steam", "steamapps", "common", "Kerbal Space Program"),
      path.join("/Applications", "Kerbal Space Program"),
      path.join(home, "Kerbal Space Program")
    );
  } else {
    candidates.push(
      path.join(home, ".steam", "steam", "steamapps", "common", "Kerbal Space Program"),
      path.join(home, ".local", "share", "Steam", "steamapps", "common", "Kerbal Space Program"),
      path.join(home, "GOG Games", "Kerbal Space Program"),
      path.join(home, "Games", "Kerbal Space Program"),
      path.join(home, "Kerbal Space Program")
    );
  }
  return Array.from(new Set(candidates));
}

async function looksLikeKspInstall(dir: string): Promise<boolean> {
  try {
    const stat = await fs.stat(path.join(dir, "Ships"));
    return stat.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolve the local-disk archive root for a given KSP install. kOS stores the
 * archive volume at `<ksp>/Ships/Script/`. Returns null if the install dir is
 * not provided.
 */
export function archiveRootFor(kspInstall: string | null): string | null {
  if (!kspInstall) return null;
  return path.join(kspInstall, "Ships", "Script");
}

export interface LoadedConfig {
  config: KosMcpConfig;
  /** Where the config was actually loaded from (null if all defaults). */
  source_path: string | null;
  /** Resolved archive root (e.g. `<ksp>/Ships/Script`), or null if unknown. */
  archive_root: string | null;
}

/**
 * Loads the config from disk, applies defaults, and (when enabled) auto
 * detects the KSP install directory.
 */
export async function loadConfig(): Promise<LoadedConfig> {
  const candidatePaths: string[] = [];
  const explicit = resolveConfigPath();
  if (explicit) candidatePaths.push(explicit);
  candidatePaths.push(path.resolve(process.cwd(), CONFIG_FILE_NAME));
  candidatePaths.push(path.resolve(process.cwd(), "config", CONFIG_FILE_NAME));

  let userConfig: Partial<KosMcpConfig> | null = null;
  let sourcePath: string | null = null;
  for (const candidate of candidatePaths) {
    const data = (await readJsonIfExists(candidate)) as Partial<KosMcpConfig> | null;
    if (data) {
      userConfig = data;
      sourcePath = candidate;
      break;
    }
  }

  const merged = deepMerge(DEFAULT_CONFIG, userConfig);

  if (!merged.archive.ksp_install_dir && merged.archive.auto_detect) {
    const detected = await autoDetectKspInstallDir();
    if (detected) {
      merged.archive.ksp_install_dir = detected;
    }
  }

  return {
    config: merged,
    source_path: sourcePath,
    archive_root: archiveRootFor(merged.archive.ksp_install_dir)
  };
}

export const DEFAULTS = DEFAULT_CONFIG;
