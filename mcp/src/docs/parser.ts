/**
 * Sphinx-flavored RST parser tailored for the kOS documentation set.
 *
 * Goal: extract structured `DocEntry` records (one per declared symbol such as
 * a `.. structure::`, `.. attribute::`, `.. method::`, `.. function::`, or
 * `.. keyword::` directive) plus stand-alone code examples, while reducing the
 * surrounding prose to a markdown-ish form that's pleasant for an LLM to read.
 *
 * This is not a full RST parser - it deliberately ignores constructs that
 * aren't relevant for the docs index (figures, raw HTML, contents toc, etc.).
 * The full Sphinx grammar is gigantic; we just need enough fidelity to
 *   1. discover every documented symbol
 *   2. capture its description, type info, parameters, return type
 *   3. capture every code block + the symbol it visually belongs to
 *   4. capture cross-references so `related()` and `symbol_at()` can chase them
 */

export type DocEntryKind =
  | "topic"
  | "structure"
  | "attribute"
  | "method"
  | "function"
  | "keyword"
  | "example";

export interface DocEntry {
  /** Stable composite identifier, eg `attribute:Vessel:CONTROL`. */
  id: string;
  kind: DocEntryKind;
  /** Display name; for attributes/methods this is just the leaf (`CONTROL`). */
  name: string;
  /** Owning structure for attribute/method entries (`Vessel`). */
  parent?: string;
  /** File path with no extension, eg `structures/vessels/vessel`. */
  slug: string;
  /** Section breadcrumbs from the top-level title down. */
  section_path: string[];
  /** Method/function signature with parens preserved when present. */
  signature?: string;
  /** Type information taken from `:type:` / `:return:` / `:paramtype:` fields. */
  type?: string;
  /** Get/Set access taken from the `:access:` field on attributes. */
  access?: string;
  /** Markdown-ish prose body. */
  description: string;
  /** Code blocks attached to this symbol. */
  examples: string[];
  /** Cross-reference targets discovered in the body (slugs / ids). */
  see_also: string[];
  /** Optional one-line summary used by cheatsheets/snippets. */
  summary?: string;
}

export interface ExampleBlock {
  /** Synthetic id `example:<slug>:<index>`. */
  id: string;
  slug: string;
  /** id of the closest preceding entry the block visually belongs to. */
  parent_id: string;
  parent_kind: DocEntryKind;
  parent_name: string;
  language: string;
  code: string;
  /** Section path the example was found in. */
  section_path: string[];
}

export interface ParsedFile {
  slug: string;
  /** The file-level entry (kind=topic). */
  topic: DocEntry;
  /** topic + every child symbol entry, in source order. */
  entries: DocEntry[];
  /** Every code block discovered in the file, in source order. */
  examples: ExampleBlock[];
  /** Every `.. _slug:` anchor encountered. */
  anchors: string[];
}

interface Line {
  raw: string;
  indent: number;
  content: string;
}

const SYMBOL_DIRECTIVES = new Set([
  "structure",
  "attribute",
  "method",
  "function",
  "keyword"
]);

const PROSE_DIRECTIVES = new Set([
  "note",
  "warning",
  "tip",
  "important",
  "caution",
  "seealso",
  "deprecated",
  "versionchanged",
  "versionadded",
  "rubric",
  "admonition"
]);

const SKIP_DIRECTIVES = new Set([
  "figure",
  "image",
  "raw",
  "contents",
  "toctree",
  "include",
  "highlight",
  "default-domain",
  "index",
  "meta"
]);

const TABLE_DIRECTIVES = new Set(["list-table", "table", "csv-table"]);

const CODE_DIRECTIVES = new Set([
  "code-block",
  "sourcecode",
  "code"
]);

/** Default code-block language when a literal block is opened with `::`. */
const DEFAULT_CODE_LANG = "kerboscript";

export function parseRst(content: string, slug: string): ParsedFile {
  const text = content.replace(/\r\n/g, "\n");
  const rawLines = text.split("\n");
  const lines: Line[] = rawLines.map(toLine);

  const topic = createTopicEntry(slug);
  const ctx: ParseContext = {
    slug,
    lines,
    pos: 0,
    sections: [],
    sectionLevels: new Map(),
    currentLanguage: DEFAULT_CODE_LANG,
    anchors: [],
    pendingAnchor: null,
    topic,
    entries: [topic],
    examples: [],
    currentSymbol: topic
  };

  while (ctx.pos < ctx.lines.length) {
    const consumed = stepOnce(ctx);
    if (!consumed) ctx.pos++;
  }

  for (const e of ctx.entries) {
    e.description = postProcessProse(e.description);
    e.see_also = uniq(e.see_also);
    if (!e.summary) e.summary = firstSentence(e.description);
  }

  return {
    slug,
    topic: ctx.topic,
    entries: ctx.entries,
    examples: ctx.examples,
    anchors: ctx.anchors
  };
}

interface ParseContext {
  slug: string;
  lines: Line[];
  pos: number;
  sections: string[];
  /** Maps an underline char (`=`, `-`, `~`, ...) to its level (1-based). */
  sectionLevels: Map<string, number>;
  currentLanguage: string;
  anchors: string[];
  pendingAnchor: string | null;
  topic: DocEntry;
  entries: DocEntry[];
  examples: ExampleBlock[];
  /** The most recent symbol entry; new prose / examples attach to it. */
  currentSymbol: DocEntry;
}

function stepOnce(ctx: ParseContext): boolean {
  const line = ctx.lines[ctx.pos];
  if (!line) return false;

  if (line.content.length === 0) {
    ctx.pos++;
    return true;
  }

  if (tryConsumeAnchor(ctx, line)) return true;
  if (tryConsumeTitle(ctx, line)) return true;
  if (tryConsumeDirective(ctx, line)) return true;
  if (tryConsumeLiteralIntro(ctx, line)) return true;

  appendProse(ctx.currentSymbol, line.content);
  ctx.pos++;
  return true;
}

function tryConsumeAnchor(ctx: ParseContext, line: Line): boolean {
  const m = /^\s*\.\.\s+_([^:]+):\s*$/.exec(line.raw);
  if (!m) return false;
  const slug = m[1]!.trim();
  ctx.anchors.push(slug);
  ctx.pendingAnchor = slug;
  ctx.pos++;
  return true;
}

function tryConsumeTitle(ctx: ParseContext, line: Line): boolean {
  if (ctx.pos + 1 >= ctx.lines.length) return false;
  if (line.indent !== 0) return false;
  if (line.content.length === 0) return false;
  if (/^\.\./.test(line.content)) return false;

  const next = ctx.lines[ctx.pos + 1]!;
  const u = matchUnderline(next.raw);
  if (!u) return false;
  if (u.length < line.content.length - 2) return false;

  // Optional overline (the same character appears as the previous line).
  const prev = ctx.pos > 0 ? ctx.lines[ctx.pos - 1] : null;
  let titleText = line.content.trim();
  let consumed = 2;
  if (prev) {
    const over = matchUnderline(prev.raw);
    if (over && over.char === u.char) {
      consumed = 1;
    }
  }

  const level = ensureSectionLevel(ctx, u.char);
  ctx.sections = ctx.sections.slice(0, level - 1);
  ctx.sections.push(titleText);

  ctx.topic.section_path = [...ctx.sections];
  // The first H1 doubles as the topic display name.
  if (level === 1 && (ctx.topic.name === ctx.slug || ctx.topic.name === "")) {
    ctx.topic.name = titleText;
  }
  if (ctx.pendingAnchor) {
    if (level === 1) {
      // Anchor that prefixes the doc-level title - record on the topic.
      ctx.topic.see_also.push(ctx.pendingAnchor);
    }
    ctx.pendingAnchor = null;
  }

  // Reset the current symbol to the topic when we cross a heading boundary
  // so subsequent prose attaches to the topic until a new symbol opens.
  ctx.currentSymbol = ctx.topic;

  ctx.pos += consumed;
  return true;
}

function ensureSectionLevel(ctx: ParseContext, char: string): number {
  const known = ctx.sectionLevels.get(char);
  if (known !== undefined) return known;
  const next = ctx.sectionLevels.size + 1;
  ctx.sectionLevels.set(char, next);
  return next;
}

function matchUnderline(raw: string): { char: string; length: number } | null {
  const trimmed = raw.replace(/\s+$/g, "");
  if (trimmed.length < 3) return null;
  const ch = trimmed[0];
  if (!ch) return null;
  if (!"=-~^\"+*#:.<>".includes(ch)) return null;
  for (let i = 1; i < trimmed.length; i++) {
    if (trimmed[i] !== ch) return null;
  }
  return { char: ch, length: trimmed.length };
}

const DIRECTIVE_RE = /^(\s*)\.\.\s+([A-Za-z][A-Za-z0-9_-]*)::\s*(.*)$/;

function tryConsumeDirective(ctx: ParseContext, line: Line): boolean {
  const m = DIRECTIVE_RE.exec(line.raw);
  if (!m) return false;
  const baseIndent = m[1]!.length;
  const name = m[2]!.toLowerCase();
  const args = m[3]!.trim();

  ctx.pos++;
  const body = takeIndentedBlock(ctx, baseIndent);

  if (SYMBOL_DIRECTIVES.has(name)) {
    handleSymbolDirective(
      ctx,
      name as Exclude<DocEntryKind, "topic" | "example">,
      args,
      body
    );
    return true;
  }
  if (CODE_DIRECTIVES.has(name)) {
    const lang = args || ctx.currentLanguage;
    pushExample(ctx, lang, body);
    return true;
  }
  if (TABLE_DIRECTIVES.has(name)) {
    const tableMd = renderListTable(args, body);
    if (tableMd) appendProse(ctx.currentSymbol, tableMd);
    return true;
  }
  if (PROSE_DIRECTIVES.has(name)) {
    handleProseDirective(ctx, name, args, body);
    return true;
  }
  if (name === "highlight") {
    ctx.currentLanguage = args || DEFAULT_CODE_LANG;
    return true;
  }
  if (SKIP_DIRECTIVES.has(name)) {
    return true;
  }

  // Unknown directive - keep the args/body as a labelled prose block.
  if (args || body.length) {
    appendProse(
      ctx.currentSymbol,
      [`> **${name}:** ${args}`, ...body.map((b) => "> " + b)].join("\n")
    );
  }
  return true;
}

function handleSymbolDirective(
  ctx: ParseContext,
  kind: Exclude<DocEntryKind, "topic" | "example">,
  args: string,
  body: string[]
): void {
  const sig = args.trim();
  let parent: string | undefined;
  let name = sig;
  let signature: string | undefined;

  // Take the bit before the first `(` as the symbol name.
  const parenIdx = sig.indexOf("(");
  const head = parenIdx >= 0 ? sig.slice(0, parenIdx) : sig;
  if (parenIdx >= 0) signature = sig;

  if (head.includes(":")) {
    const idx = head.indexOf(":");
    parent = head.slice(0, idx).trim();
    name = head.slice(idx + 1).trim();
  } else {
    name = head.trim();
  }

  // Some keyword directives include trailing punctuation we don't want in id.
  name = name.replace(/[.\s]+$/g, "");

  // Keyword directives often look like `.. keyword:: RUN [ONCE] PATH [(...)]`,
  // where everything after the first whitespace is documentation, not part of
  // the symbol id. Take the leading identifier and stash the remainder as
  // the signature.
  if (kind === "keyword") {
    const firstWord = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(name);
    if (firstWord) {
      const tail = name.slice(firstWord[0].length).trim();
      name = firstWord[0];
      if (tail || signature) {
        signature = (signature ? signature : `${name}${tail ? " " + tail : ""}`).trim();
      }
    }
  }

  const id = parent
    ? `${kind}:${parent}:${name}`
    : `${kind}:${name}`;
  const entry: DocEntry = {
    id,
    kind,
    name,
    parent,
    slug: ctx.slug,
    section_path: [...ctx.sections],
    description: "",
    examples: [],
    see_also: [],
    ...(signature ? { signature } : {})
  };

  ctx.entries.push(entry);
  ctx.currentSymbol = entry;

  if (ctx.pendingAnchor) {
    entry.see_also.push(ctx.pendingAnchor);
    ctx.pendingAnchor = null;
  }

  parseSymbolBody(ctx, entry, body);
}

function parseSymbolBody(
  ctx: ParseContext,
  entry: DocEntry,
  body: string[]
): void {
  // Process field lists at the top of the body, then prose, then nested
  // directives (note/warning/code-block/list-table inside the symbol).
  let i = 0;
  const proseLines: string[] = [];
  while (i < body.length) {
    const line = body[i]!;
    const fieldMatch = /^\s*:([A-Za-z][^:]*):\s*(.*)$/.exec(line);
    if (fieldMatch) {
      const fieldName = fieldMatch[1]!.toLowerCase().trim();
      const fieldValue = fieldMatch[2]!.trim();
      // Continuation lines at deeper indent stay with this field.
      const baseIndent = leadingSpaces(line);
      let value = fieldValue;
      i++;
      while (i < body.length) {
        const next = body[i]!;
        const ind = leadingSpaces(next);
        if (next.trim().length === 0) break;
        if (ind <= baseIndent) break;
        value = (value + " " + next.trim()).trim();
        i++;
      }
      applyField(entry, fieldName, value);
      continue;
    }
    proseLines.push(line);
    i++;
  }

  // Recurse into nested directives + literal blocks within this symbol.
  const sub = makeSubContext(ctx, entry, proseLines);
  while (sub.pos < sub.lines.length) {
    const consumed = stepOnce(sub);
    if (!consumed) sub.pos++;
  }
  ctx.examples.push(...sub.examples);
  // Carry forward the resting language/anchors so they apply outside the body.
  ctx.currentLanguage = sub.currentLanguage;
  ctx.anchors.push(...sub.anchors);
}

function makeSubContext(
  parent: ParseContext,
  entry: DocEntry,
  proseLines: string[]
): ParseContext {
  return {
    slug: parent.slug,
    lines: proseLines.map(toLine),
    pos: 0,
    sections: [...parent.sections],
    sectionLevels: parent.sectionLevels,
    currentLanguage: parent.currentLanguage,
    anchors: [],
    pendingAnchor: null,
    topic: parent.topic,
    entries: parent.entries,
    examples: [],
    currentSymbol: entry
  };
}

function applyField(entry: DocEntry, name: string, value: string): void {
  const cleaned = stripRoles(value).replace(/\s+/g, " ").trim();
  if (name === "type" || name === "rtype" || name === "return" || name === "returns") {
    if (!entry.type) entry.type = cleaned || value;
    appendProse(entry, `**${cap(name)}:** ${cleaned}`);
    return;
  }
  if (name === "access") {
    entry.access = cleaned;
    appendProse(entry, `**Access:** ${cleaned}`);
    return;
  }
  if (name.startsWith("parameter") || name.startsWith("param")) {
    appendProse(entry, `**${cap(name)}:** ${cleaned}`);
    return;
  }
  if (name.startsWith("paramtype")) {
    appendProse(entry, `**${cap(name)}:** ${cleaned}`);
    return;
  }
  appendProse(entry, `**${cap(name)}:** ${cleaned}`);
}

function handleProseDirective(
  ctx: ParseContext,
  name: string,
  args: string,
  body: string[]
): void {
  const headline = args ? `**${cap(name)}:** ${stripRoles(args)}` : `**${cap(name)}**`;
  const inner = body.map((l) => l).join("\n").trim();
  const block = inner
    ? `> ${headline}\n>\n${inner.split("\n").map((l) => "> " + l).join("\n")}`
    : `> ${headline}`;
  appendProse(ctx.currentSymbol, block);

  // Walk the body for nested directives like code-block / versionchanged.
  if (inner) {
    const sub = makeSubContext(ctx, ctx.currentSymbol, body);
    while (sub.pos < sub.lines.length) {
      const consumed = stepOnce(sub);
      if (!consumed) sub.pos++;
    }
    ctx.examples.push(...sub.examples);
  }
}

function tryConsumeLiteralIntro(ctx: ParseContext, line: Line): boolean {
  // RST literal block: a line that ends with `::` followed by a blank line
  // and then an indented block. The preceding `::` becomes a single `:`.
  if (!line.content.endsWith("::")) return false;
  const stripped = line.content.replace(/::$/, "").replace(/\s+$/, "");
  // Plain `::` on its own line opens a literal block; otherwise emit the prose
  // with one trailing colon (RST convention).
  const proseTail = stripped ? stripped + ":" : "";
  if (proseTail) appendProse(ctx.currentSymbol, proseTail);

  ctx.pos++;
  // Skip blank line, then take the indented code block.
  while (ctx.pos < ctx.lines.length && ctx.lines[ctx.pos]!.content.length === 0) {
    ctx.pos++;
  }
  const block = takeIndentedBlock(ctx, line.indent);
  if (block.length) {
    pushExample(ctx, ctx.currentLanguage, block);
  }
  return true;
}

function takeIndentedBlock(ctx: ParseContext, baseIndent: number): string[] {
  const out: string[] = [];
  let firstIndent = -1;
  while (ctx.pos < ctx.lines.length) {
    const cur = ctx.lines[ctx.pos]!;
    if (cur.content.length === 0) {
      out.push("");
      ctx.pos++;
      continue;
    }
    if (cur.indent <= baseIndent) break;
    if (firstIndent < 0) firstIndent = cur.indent;
    const dedent = cur.raw.slice(Math.min(firstIndent, cur.indent));
    out.push(dedent);
    ctx.pos++;
  }
  while (out.length && out[out.length - 1] === "") out.pop();
  while (out.length && out[0] === "") out.shift();
  return out;
}

function pushExample(ctx: ParseContext, language: string, body: string[]): void {
  const code = body.join("\n").trimEnd();
  if (!code.trim()) return;
  const idx = ctx.examples.length;
  const owner = ctx.currentSymbol;
  const ex: ExampleBlock = {
    id: `example:${ctx.slug}:${idx}`,
    slug: ctx.slug,
    parent_id: owner.id,
    parent_kind: owner.kind,
    parent_name: owner.name,
    language,
    code,
    section_path: [...ctx.sections]
  };
  ctx.examples.push(ex);
  owner.examples.push(code);
}

function appendProse(entry: DocEntry, text: string): void {
  if (!text) return;
  const piece = text.endsWith("\n") ? text : text + "\n";
  entry.description += entry.description ? "\n" + piece : piece;
  // Pull out cross-references so see_also can be populated.
  for (const ref of extractRefs(text)) {
    entry.see_also.push(ref);
  }
}

const ROLE_RE = /:([a-z]+):`([^`]+)`/g;

function extractRefs(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(ROLE_RE)) {
    const role = m[1]!;
    const target = m[2]!;
    if (["struct", "attr", "meth", "func", "key", "ref"].includes(role)) {
      // `Name <slug>` style links use the slug after `<`.
      const angled = /^(.*?)\s*<([^>]+)>\s*$/.exec(target);
      const id = angled ? angled[2]! : target;
      out.push(`${role}:${id}`);
    }
  }
  return out;
}

function stripRoles(text: string): string {
  return text
    .replace(ROLE_RE, (_full, _role, body: string) => {
      const angled = /^(.*?)\s*<([^>]+)>\s*$/.exec(body);
      return angled && angled[1] ? angled[1].trim() : body;
    })
    .replace(/``([^`]+)``/g, "`$1`")
    .replace(/\\\s*$/g, "");
}

function postProcessProse(text: string): string {
  if (!text) return text;
  let out = stripRoles(text);
  // Collapse 3+ newlines to 2 (markdown paragraph spacing).
  out = out.replace(/\n{3,}/g, "\n\n");
  return out.trim();
}

function renderListTable(args: string, body: string[]): string {
  // Heuristic markdown rendering of `.. list-table::` blocks. The first row
  // becomes the header (set when :header-rows: 1) and the rest become data.
  let headerRows = 0;
  let bodyStart = 0;
  for (; bodyStart < body.length; bodyStart++) {
    const m = /^\s*:([A-Za-z][^:]*):\s*(.*)$/.exec(body[bodyStart]!);
    if (!m) break;
    if (m[1]!.toLowerCase() === "header-rows") {
      const v = parseInt(m[2]!.trim(), 10);
      if (!isNaN(v)) headerRows = v;
    }
  }
  const rows: string[][] = [];
  let cur: string[] | null = null;
  let curCell: string[] | null = null;
  for (let i = bodyStart; i < body.length; i++) {
    const line = body[i]!;
    const rowMatch = /^\s*\*\s+-\s*(.*)$/.exec(line);
    const cellMatch = /^\s*-\s+(.*)$/.exec(line);
    if (rowMatch) {
      if (cur && curCell) cur.push(curCell.join(" ").trim());
      if (cur) rows.push(cur);
      cur = [];
      curCell = [rowMatch[1]!];
    } else if (cellMatch && cur) {
      if (curCell) cur.push(curCell.join(" ").trim());
      curCell = [cellMatch[1]!];
    } else if (curCell) {
      const t = line.trim();
      if (t) curCell.push(t);
    }
  }
  if (cur && curCell) cur.push(curCell.join(" ").trim());
  if (cur) rows.push(cur);

  if (!rows.length) return args ? `*list-table*${args ? `: ${args}` : ""}` : "";

  const ncols = Math.max(...rows.map((r) => r.length));
  const padded = rows.map((r) => {
    while (r.length < ncols) r.push("");
    return r.map((cell) => stripRoles(cell).replace(/\|/g, "\\|"));
  });

  const lines: string[] = [];
  if (headerRows > 0 && padded.length >= headerRows) {
    const header = padded.slice(0, headerRows);
    const data = padded.slice(headerRows);
    lines.push("| " + header[0]!.join(" | ") + " |");
    lines.push("| " + header[0]!.map(() => "---").join(" | ") + " |");
    for (const r of data) lines.push("| " + r.join(" | ") + " |");
  } else {
    for (const r of padded) lines.push("| " + r.join(" | ") + " |");
  }
  return lines.join("\n");
}

function createTopicEntry(slug: string): DocEntry {
  return {
    id: `topic:${slug}`,
    kind: "topic",
    name: slug.split("/").pop() ?? slug,
    slug,
    section_path: [],
    description: "",
    examples: [],
    see_also: []
  };
}

function toLine(raw: string): Line {
  const indent = leadingSpaces(raw);
  const content = raw.trim();
  return { raw, indent, content };
}

function leadingSpaces(raw: string): number {
  let i = 0;
  while (i < raw.length && (raw[i] === " " || raw[i] === "\t")) i++;
  return i;
}

function uniq<T>(arr: T[]): T[] {
  return Array.from(new Set(arr));
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function firstSentence(text: string): string {
  if (!text) return "";
  const cleaned = text.replace(/\s+/g, " ").trim();
  const m = /^(.{20,200}?[.?!])(?:\s|$)/.exec(cleaned);
  if (m) return m[1]!;
  return cleaned.slice(0, 200);
}
