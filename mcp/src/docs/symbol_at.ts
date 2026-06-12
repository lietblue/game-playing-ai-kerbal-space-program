/**
 * `symbol_at(code, line, col)` - reverse-resolve the kerboscript symbol the
 * cursor is pointing at into a chain of `DocEntry` records.
 *
 * The implementation is split into three phases:
 *  1. **Token capture** - expand outwards from `(line, col)` to grab a
 *     dotted/colon expression of the form `IDENT(:IDENT)*`. Suffix calls
 *     like `FOO()` are also captured but the trailing `()` is stripped.
 *  2. **Chain resolution** - walk segment by segment. The first hop looks
 *     for a structure/function/keyword by name (with a few common aliases
 *     such as `SHIP -> Vessel`). Each subsequent hop uses the `:type:` of
 *     the previous attribute/method to find the next member.
 *  3. **Result assembly** - return the deepest successful match plus the
 *     full chain so the caller can render breadcrumbs.
 */

import type { DocEntry } from "./parser.js";
import type { DocsStore } from "./store.js";

export interface SymbolHit {
  segment: string;
  index: number;
  entry: DocEntry;
}

export interface SymbolAtResult {
  /** The full token captured under/around the cursor. */
  token: string;
  /** Each segment of the chain split on `:`. */
  chain: string[];
  /** Resolved entries in the same order; gaps are dropped. */
  hits: SymbolHit[];
  /** The deepest successful hit (best for `get_*`-style follow-ups). */
  best: SymbolHit | null;
}

const ALIASES: Record<string, string> = {
  SHIP: "Vessel",
  TARGET: "Vessel",
  ACTIVEVESSEL: "Vessel",
  KUNIVERSE: "KUniverse",
  CORE: "Core",
  CONFIG: "Config",
  TIME: "TimeStamp",
  CONSTANT: "Constant",
  TERMINAL: "Terminal",
  PATH: "Path",
  ARCHIVE: "Volume",
  HOMECONNECTION: "Connection",
  CONTROLCONNECTION: "Connection",
  ADDONS: "Addons",
  STAGE: "Stage",
  BODY: "Body",
  KERBIN: "Body",
  MUN: "Body",
  MINMUS: "Body",
  SUN: "Body",
  STEERINGMANAGER: "SteeringManager",
  HUDTEXT: "Void"
};

const TOKEN_CHAR = /[A-Z0-9_]/i;

export function symbolAt(
  store: DocsStore,
  code: string,
  line: number,
  col: number
): SymbolAtResult {
  const token = captureToken(code, line, col);
  if (!token) {
    return { token: "", chain: [], hits: [], best: null };
  }
  const chain = token.split(":").map((s) => s.trim()).filter(Boolean);
  const hits = resolveChain(store, chain);
  const best = hits.length ? hits[hits.length - 1]! : null;
  return { token, chain, hits, best };
}

export function captureToken(code: string, line: number, col: number): string {
  const lines = code.split(/\r?\n/);
  if (line < 0 || line >= lines.length) return "";
  const text = lines[line] ?? "";
  if (col < 0) col = 0;
  if (col > text.length) col = text.length;

  // Walk left while still on a token-char or a `:` that links segments.
  let start = col;
  while (start > 0 && isChainChar(text[start - 1]!)) start--;

  let end = col;
  while (end < text.length && isChainChar(text[end]!)) end++;

  let raw = text.slice(start, end);
  // Trim a trailing `()` invocation; it's part of the same symbol.
  raw = raw.replace(/\s*\(.*$/, "").trim();
  raw = raw.replace(/^[:]+/, "").replace(/[:]+$/, "");
  return raw.toUpperCase();
}

function isChainChar(ch: string): boolean {
  if (ch === ":") return true;
  return TOKEN_CHAR.test(ch);
}

function resolveChain(store: DocsStore, chain: string[]): SymbolHit[] {
  if (!chain.length) return [];
  const hits: SymbolHit[] = [];

  const first = chain[0]!;
  const aliasTarget = ALIASES[first.toUpperCase()];
  let cursorEntry: DocEntry | null = null;

  if (aliasTarget) {
    cursorEntry = store.findStructure(aliasTarget);
  }
  if (!cursorEntry) cursorEntry = store.findStructure(first);
  if (!cursorEntry) cursorEntry = store.findFunction(first);
  if (!cursorEntry) cursorEntry = store.findKeyword(first);
  if (!cursorEntry) {
    // Attribute/method found at top-level (e.g. just `ALTITUDE`)
    cursorEntry =
      store.findAttribute(first) ??
      store.findMethod(first) ??
      null;
  }
  if (cursorEntry) hits.push({ segment: first, index: 0, entry: cursorEntry });
  else return hits;

  for (let i = 1; i < chain.length; i++) {
    const seg = chain[i]!;
    const parentName = parentNameOf(cursorEntry, aliasTarget);
    let next: DocEntry | null = null;
    if (parentName) {
      next =
        store.findAttribute(seg, parentName) ??
        store.findMethod(seg, parentName) ??
        null;
    }
    if (!next) {
      next = store.findAttribute(seg) ?? store.findMethod(seg) ?? null;
    }
    if (!next) break;
    hits.push({ segment: seg, index: i, entry: next });
    cursorEntry = next;
  }

  return hits;
}

function parentNameOf(entry: DocEntry, aliasTarget: string | undefined): string | null {
  if (entry.kind === "structure") return entry.name;
  if (entry.kind === "attribute" || entry.kind === "method") {
    const t = parseTypeName(entry.type);
    if (t) return t;
  }
  return aliasTarget ?? null;
}

const STRUCT_RE = /:struct:`([^`<]+?)(?:\s*<[^>]+>)?`/;
const REF_RE = /:ref:`([^`<]+?)(?:\s*<[^>]+>)?`/;

export function parseTypeName(rawType?: string): string | null {
  if (!rawType) return null;
  const s = rawType.trim();
  const m = STRUCT_RE.exec(s);
  if (m) return cleanType(m[1]!);
  const r = REF_RE.exec(s);
  if (r) return cleanType(r[1]!);
  // Plain words: take the first capitalised one.
  const word = s.replace(/[`*]/g, "").split(/[\s,()]+/)[0];
  if (!word) return null;
  return cleanType(word);
}

function cleanType(name: string): string {
  // `:struct:\`List <list>\`` -> "List"
  // `Orbit (m/s)` -> "Orbit"
  return (name.split(":").pop() ?? name).replace(/[`*]/g, "").trim();
}
