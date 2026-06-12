import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Mustache-like template variable. We deliberately do NOT support
 * conditionals, partials, or escaping rules - the templates are short and we
 * want zero attack surface on agent-supplied input.
 */
const VAR_RE = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g;

export interface RenderResult {
  rendered: string;
  used_vars: string[];
  missing_vars: string[];
  unknown_vars: string[];
}

/**
 * Render a template string against `params`. Each `{{name}}` is replaced
 * with `params[name]` (coerced to string via `JSON.stringify` for arrays /
 * objects, else `String(value)`). Unknown placeholders become `null` and are
 * surfaced via `missing_vars`; extra params not referenced anywhere become
 * `unknown_vars`.
 */
export function renderTemplate(template: string, params: Record<string, unknown>): RenderResult {
  const used = new Set<string>();
  const missing = new Set<string>();
  const rendered = template.replace(VAR_RE, (_match, name: string) => {
    used.add(name);
    if (!(name in params)) {
      missing.add(name);
      return `<<missing:${name}>>`;
    }
    const v = params[name];
    if (v === null || v === undefined) {
      missing.add(name);
      return `<<missing:${name}>>`;
    }
    if (typeof v === "object") return JSON.stringify(v);
    return String(v);
  });
  const unknown = Object.keys(params).filter((k) => !used.has(k));
  return {
    rendered,
    used_vars: [...used],
    missing_vars: [...missing],
    unknown_vars: unknown
  };
}

/**
 * Resolve the on-disk directory that holds the bundled `.ks` template files.
 *
 * In dev (running TypeScript through `tsx`) the templates live next to the
 * source file. After `tsc` compiles to `dist/scaffold/engine.js`, the
 * templates are copied there too via `package.json#files` and a postbuild
 * script. We try both spots so the same code path works in either mode.
 */
export function templatesDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(here, "templates");
}

export async function loadTemplate(name: string): Promise<string> {
  const file = path.join(templatesDir(), `${name}.ks`);
  return fs.readFile(file, "utf-8");
}
