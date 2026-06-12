import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import type { LoadedConfig } from "./config.js";
import type { KosSession } from "./telnet/session.js";
import { Mutex } from "./util/mutex.js";
import type { ToolResult } from "./types.js";

/**
 * Read-only context handed to every tool handler. Holds the long-lived
 * resources (telnet session, archive root, config) so individual modules
 * never have to thread them through their own constructors.
 */
export interface ToolContext {
  session: KosSession;
  loaded: LoadedConfig;
  /** Convenience alias for loaded.archive_root. */
  archiveRoot: string | null;
}

/** Description record stored for diagnostics / list_tools. */
export interface RegisteredTool {
  name: string;
  description: string;
}

/**
 * Public hand-off interface that every module's `register*Tools(r, ctx)`
 * function works against. Tools never touch the underlying MCP server or the
 * mutex directly - the registrar wraps both.
 *
 * The schema is the kerb-MCP "raw shape" form (`{ field: z.string() }`),
 * which is what the @modelcontextprotocol/sdk's `registerTool` accepts under
 * the hood. We deliberately surface that exact shape rather than a pre-built
 * `z.object(...)` so callers can write tool schemas the same way they would
 * in vanilla MCP code.
 */
export interface ToolRegistrar {
  define<S extends z.ZodRawShape>(
    name: string,
    description: string,
    inputShape: S,
    handler: (
      input: z.infer<z.ZodObject<S>>,
      ctx: ToolContext
    ) => Promise<ToolResult> | ToolResult
  ): void;
}

/** Function shape that every external module exports for `buildServer`. */
export type ToolRegistrarFn = (registrar: ToolRegistrar, ctx: ToolContext) => void;

export interface CreateRegistrarOptions {
  server: McpServer;
  ctx: ToolContext;
  /** Shared mutex that serializes every handler so telnet writes never race. */
  mutex: Mutex;
  /** Sink the registrar appends to as tools register. */
  registry: RegisteredTool[];
}

/**
 * Build a `ToolRegistrar` bound to a specific MCP server + mutex + registry.
 *
 * The wrapper handler that this factory produces takes care of:
 *  - Mutex serialization (no two telnet writes interleave).
 *  - Catching thrown exceptions and producing a structured `{ok:false, error}`
 *    envelope so MCP callers never see a raw stack.
 *  - JSON-stringifying the result into a `text` content block, which is what
 *    the MCP wire protocol expects, and flagging `isError` on failure.
 */
export function createRegistrar(opts: CreateRegistrarOptions): ToolRegistrar {
  const { server, ctx, mutex, registry } = opts;

  function define<S extends z.ZodRawShape>(
    name: string,
    description: string,
    inputShape: S,
    handler: (
      input: z.infer<z.ZodObject<S>>,
      ctx: ToolContext
    ) => Promise<ToolResult> | ToolResult
  ): void {
    // MCP wire-name normalisation: Cursor (and the MCP spec since 2025-11) only
    // allows [a-zA-Z0-9_] in tool names. Historic source uses dotted namespaces
    // like `kos_session_connect`; we transparently rewrite them so that even if
    // a future caller forgets to switch to underscores it still produces a
    // valid wire name. Both `name` and `registry` reflect the wire form so
    // diagnostics match what agents actually call.
    const wireName = name.replace(/\./g, "_");
    const cb = async (args: unknown): Promise<CallToolResult> => {
      const typed = args as z.infer<z.ZodObject<S>>;
      const result = await mutex.run(async () => {
        try {
          return await handler(typed, ctx);
        } catch (err) {
          // Honor a stable `.code` and `.details` on thrown errors (e.g.
          // KosSessionError) so agents can branch on the failure type. Plain
          // Errors fall through to the generic uncaught_exception code.
          const e = err as { code?: string; details?: unknown; message?: string };
          return {
            ok: false,
            error: {
              code: typeof e.code === "string" && e.code.length > 0 ? e.code : "uncaught_exception",
              message: e.message ?? String(err),
              ...(e.details !== undefined ? { details: e.details } : {})
            }
          } satisfies ToolResult;
        }
      });
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(result, null, 2)
          }
        ],
        isError: !result.ok
      };
    };
    server.registerTool(
      wireName,
      {
        description,
        inputSchema: inputShape
      },
      cb as never
    );
    registry.push({ name: wireName, description });
  }

  return { define };
}
