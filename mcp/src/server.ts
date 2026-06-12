import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { loadConfig, type LoadedConfig } from "./config.js";
import { KosSession } from "./telnet/session.js";
import { Mutex } from "./util/mutex.js";
import {
  createRegistrar,
  type RegisteredTool,
  type ToolContext,
  type ToolRegistrarFn
} from "./registrar.js";
import { registerSessionTools } from "./session/register.js";
import { registerLifecycleTools } from "./lifecycle/register.js";
import { registerRecorderTools } from "./recorder/register.js";
import { registerKuniverseTools } from "./kuniverse/register.js";
import { registerInspectTools } from "./inspect/register.js";
import { registerWatchTools } from "./watch/register.js";
import { registerKspTools } from "./ksp/register.js";
import { registerAuthoringTools } from "./authoring/register.js";
import { registerKbTools } from "./kb/register.js";
import { registerScaffoldTools } from "./scaffold/register.js";
import { registerDocsTools } from "./docs/register.js";

const SERVER_INFO = {
  name: "kos-telnet-mcp",
  version: "0.1.0"
};

const SERVER_CAPS = {
  capabilities: {
    tools: {}
  }
};

/**
 * Default registrar pipeline. Order matters only for log readability:
 * the registry list (and therefore `list_tools` ordering) follows this
 * pipeline. All 11 sub-modules below are independent of each other.
 *
 * Anyone embedding the server can override the whole list via
 * `buildServer({registrars})` or just append via `extraRegistrars`.
 */
const DEFAULT_REGISTRARS: ToolRegistrarFn[] = [
  registerSessionTools,
  registerLifecycleTools,
  registerRecorderTools,
  registerKuniverseTools,
  registerInspectTools,
  registerWatchTools,
  registerKspTools,
  registerAuthoringTools,
  registerKbTools,
  registerScaffoldTools,
  registerDocsTools
];

export interface BuildServerOptions {
  /**
   * Override the default tool registrar list. If omitted, the built-in
   * pipeline (session + lifecycle + recorder + kuniverse + inspect +
   * watch + ksp + authoring + kb + scaffold + docs) is used.
   *
   * Pass `[]` for an empty server (useful in tests).
   */
  registrars?: ToolRegistrarFn[];
  /**
   * Extra registrars to append after the defaults. Convenient for plugins
   * that don't want to repeat the built-in list.
   */
  extraRegistrars?: ToolRegistrarFn[];
}

export interface BuiltServer {
  server: McpServer;
  session: KosSession;
  loaded: LoadedConfig;
  /** Tool registry (name -> short description), exposed for diagnostics. */
  tools: RegisteredTool[];
  /** Active context, exposed for tests / future tooling. */
  ctx: ToolContext;
  shutdown: () => Promise<void>;
}

/**
 * Build the MCP server instance, register every tool, and return it ready
 * for the caller to attach a transport.
 */
export async function buildServer(opts: BuildServerOptions = {}): Promise<BuiltServer> {
  const loaded = await loadConfig();
  const session = new KosSession(loaded.config);
  const mutex = new Mutex();

  const server = new McpServer(SERVER_INFO, SERVER_CAPS);
  const tools: RegisteredTool[] = [];

  const ctx: ToolContext = {
    session,
    loaded,
    archiveRoot: loaded.archive_root
  };

  const registrar = createRegistrar({ server, ctx, mutex, registry: tools });

  const pipeline: ToolRegistrarFn[] = opts.registrars ?? DEFAULT_REGISTRARS;
  const extra: ToolRegistrarFn[] = opts.extraRegistrars ?? [];
  for (const fn of [...pipeline, ...extra]) {
    fn(registrar, ctx);
  }

  return {
    server,
    session,
    loaded,
    tools,
    ctx,
    async shutdown() {
      await session.shutdown();
      await server.close();
    }
  };
}

export type { ToolContext, ToolRegistrar, ToolRegistrarFn, RegisteredTool } from "./registrar.js";
