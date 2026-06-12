import os from "node:os";
import path from "node:path";
import process from "node:process";
import { promises as fs } from "node:fs";

/**
 * Cross-platform location of the Unity / KSP `Player.log` file. The path
 * varies by OS but the file is always written by the same Unity engine, so
 * its content layout is identical everywhere.
 *
 * - Windows: `%USERPROFILE%/AppData/LocalLow/Squad/Kerbal Space Program/Player.log`
 * - macOS:   `~/Library/Logs/Squad/Kerbal Space Program/Player.log`
 * - Linux:   `~/.config/unity3d/Squad/Kerbal Space Program/Player.log`
 *
 * Returns the canonical path for the current platform; the file may or may
 * not exist (caller can verify via {@link kspLogExists}).
 */
export function kspLogPath(): string {
  const platform = process.platform;
  const home = os.homedir();
  if (platform === "win32") {
    const userProfile = process.env.USERPROFILE ?? home;
    return path.join(
      userProfile,
      "AppData",
      "LocalLow",
      "Squad",
      "Kerbal Space Program",
      "Player.log"
    );
  }
  if (platform === "darwin") {
    return path.join(home, "Library", "Logs", "Squad", "Kerbal Space Program", "Player.log");
  }
  return path.join(home, ".config", "unity3d", "Squad", "Kerbal Space Program", "Player.log");
}

export async function kspLogExists(p: string = kspLogPath()): Promise<boolean> {
  try {
    const st = await fs.stat(p);
    return st.isFile();
  } catch {
    return false;
  }
}

/**
 * Return a structured description of the log location, without throwing if
 * the file is missing. The size in bytes is null when the file does not yet
 * exist (KSP not yet launched in the current session, etc).
 */
export interface LogLocation {
  path: string;
  exists: boolean;
  size_bytes: number | null;
  modified_ms: number | null;
  platform: NodeJS.Platform;
}

export async function describeKspLog(p: string = kspLogPath()): Promise<LogLocation> {
  try {
    const st = await fs.stat(p);
    return {
      path: p,
      exists: st.isFile(),
      size_bytes: st.size,
      modified_ms: st.mtimeMs,
      platform: process.platform
    };
  } catch {
    return {
      path: p,
      exists: false,
      size_bytes: null,
      modified_ms: null,
      platform: process.platform
    };
  }
}
