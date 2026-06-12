import { z } from "zod";

import type { ToolContext, ToolRegistrar } from "../registrar.js";
import { loadTemplate, renderTemplate } from "./engine.js";
import { getTemplate, summarizeParams, TEMPLATES, TEMPLATE_NAMES } from "./templates.js";

export function registerScaffoldTools(r: ToolRegistrar, _ctx: ToolContext): void {
  r.define(
    "kos_scaffold_templates",
    "List the bundled mission templates with their descriptions, parameter schemas, and operational notes.",
    {},
    () => {
      return {
        ok: true as const,
        count: TEMPLATES.length,
        templates: TEMPLATES.map((t) => ({
          name: t.name,
          description: t.description,
          notes: t.notes,
          params: summarizeParams(t)
        }))
      };
    }
  );

  r.define(
    "kos_scaffold_generate",
    "Render a bundled mission template into a kerboscript snippet. Defaults from the template's schema fill in any params you omit.",
    {
      template: z
        .enum(TEMPLATE_NAMES as [string, ...string[]])
        .describe("Template name (see `kos_scaffold_templates`)."),
      params: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          "Map of `{{var}}` -> value to substitute into the template. Unknown keys are returned via `unknown_vars`."
        )
    },
    async ({ template, params }) => {
      const spec = getTemplate(template);
      if (!spec) {
        return {
          ok: false as const,
          error: {
            code: "unknown_template",
            message: `unknown template '${template}'`,
            details: { available: TEMPLATE_NAMES }
          }
        };
      }
      const schema = z.object(spec.paramShape).passthrough();
      const parsed = schema.safeParse(params ?? {});
      if (!parsed.success) {
        return {
          ok: false as const,
          error: {
            code: "invalid_params",
            message: "params failed validation against the template schema",
            details: { issues: parsed.error.issues }
          }
        };
      }
      let raw: string;
      try {
        raw = await loadTemplate(template);
      } catch (err) {
        return {
          ok: false as const,
          error: {
            code: "template_missing_on_disk",
            message: (err as Error).message,
            details: { template }
          }
        };
      }
      const render = renderTemplate(raw, parsed.data as Record<string, unknown>);
      const ok = render.missing_vars.length === 0;
      const result = {
        ok: true as const,
        template,
        rendered: render.rendered,
        used_vars: render.used_vars,
        missing_vars: render.missing_vars,
        unknown_vars: render.unknown_vars,
        bytes: Buffer.byteLength(render.rendered, "utf-8")
      };
      if (!ok) {
        return {
          ok: false as const,
          error: {
            code: "missing_template_vars",
            message:
              "template referenced variables that were not supplied and have no defaults: " +
              render.missing_vars.join(", "),
            details: result
          }
        };
      }
      return result;
    }
  );
}
