import type { SpecialKey } from "../types.js";

/**
 * Maps logical key names to the byte sequence the kOS telnet server expects.
 * The mappings come straight from the kOS XTERM/VT100 spec on the
 * "Telnet protocol" reference page.
 */
const MAP: Record<SpecialKey, Buffer> = {
  CTRL_C: Buffer.from([0x03]),
  CTRL_D: Buffer.from([0x04]),
  CTRL_L: Buffer.from([0x0c]),
  CTRL_A: Buffer.from([0x01]),
  CTRL_E: Buffer.from([0x05]),
  CTRL_H: Buffer.from([0x08]),
  ENTER: Buffer.from("\r\n", "ascii"),
  TAB: Buffer.from([0x09]),
  BACKSPACE: Buffer.from([0x7f]),
  DELETE: Buffer.from("\x1b[3~", "ascii"),
  ARROW_UP: Buffer.from("\x1b[A", "ascii"),
  ARROW_DOWN: Buffer.from("\x1b[B", "ascii"),
  ARROW_LEFT: Buffer.from("\x1b[D", "ascii"),
  ARROW_RIGHT: Buffer.from("\x1b[C", "ascii"),
  HOME: Buffer.from("\x1b[1~", "ascii"),
  END: Buffer.from("\x1b[4~", "ascii"),
  PAGE_UP: Buffer.from("\x1b[5~", "ascii"),
  PAGE_DOWN: Buffer.from("\x1b[6~", "ascii"),
  ESCAPE: Buffer.from([0x1b])
};

export function encodeKey(name: SpecialKey): Buffer {
  return MAP[name];
}

export function isSpecialKey(name: string): name is SpecialKey {
  return name in MAP;
}

export const SPECIAL_KEYS: readonly SpecialKey[] = Object.keys(MAP) as SpecialKey[];
