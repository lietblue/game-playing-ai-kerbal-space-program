/**
 * Tiny markdown renderer for `DocEntry` payloads. Used by `get_*` tools so
 * the agent receives a single self-contained block instead of having to
 * stitch the pieces together.
 */

import type { DocEntry } from "./parser.js";

export function renderEntryMarkdown(entry: DocEntry, children: DocEntry[]): string {
  const out: string[] = [];
  const heading = entry.parent
    ? `${entry.parent}:${entry.name}`
    : entry.name;
  out.push(`# ${kindBadge(entry.kind)} ${heading}`);
  if (entry.signature && entry.signature !== heading) {
    out.push("");
    out.push("```kerboscript");
    out.push(entry.signature);
    out.push("```");
  }
  const meta: string[] = [];
  if (entry.type) meta.push(`**Type:** ${entry.type}`);
  if (entry.access) meta.push(`**Access:** ${entry.access}`);
  if (entry.section_path.length) {
    meta.push(`**Section:** ${entry.section_path.join(" / ")}`);
  }
  meta.push(`**Slug:** \`${entry.slug}\``);
  out.push("");
  out.push(meta.join("  "));
  if (entry.description) {
    out.push("");
    out.push(entry.description);
  }
  if (entry.examples.length) {
    out.push("");
    out.push("## Examples");
    for (const ex of entry.examples) {
      out.push("");
      out.push("```kerboscript");
      out.push(ex);
      out.push("```");
    }
  }
  if (children.length) {
    out.push("");
    out.push("## Members");
    for (const c of children) {
      const sig = c.signature ?? c.name;
      const summary = c.summary ?? "";
      out.push(
        `- **${kindBadge(c.kind)} ${c.parent ? `${c.parent}:` : ""}${sig}** ${summary}`
      );
    }
  }
  if (entry.see_also.length) {
    out.push("");
    out.push("## See also");
    for (const ref of entry.see_also) {
      out.push(`- \`${ref}\``);
    }
  }
  return out.join("\n");
}

function kindBadge(kind: string): string {
  switch (kind) {
    case "structure":
      return "[structure]";
    case "attribute":
      return "[attribute]";
    case "method":
      return "[method]";
    case "function":
      return "[function]";
    case "keyword":
      return "[keyword]";
    case "topic":
      return "[topic]";
    case "example":
      return "[example]";
    default:
      return `[${kind}]`;
  }
}
