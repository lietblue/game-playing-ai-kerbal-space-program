#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { buildServer } from "./server.js";

async function main(): Promise<void> {
  const built = await buildServer();
  const transport = new StdioServerTransport();
  await built.server.connect(transport);

  // Diagnostic banner on stderr - never on stdout, where the MCP wire protocol lives.
  const cfg = built.loaded.config;
  process.stderr.write(
    `[kos-telnet-mcp] ready - telnet=${cfg.telnet.host}:${cfg.telnet.port} archive=${
      built.loaded.archive_root ?? "<none>"
    } tools=${built.tools.length}\n`
  );

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stderr.write(`[kos-telnet-mcp] shutting down (${signal})\n`);
    await built.shutdown().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err: unknown) => {
  process.stderr.write(
    `[kos-telnet-mcp] fatal: ${(err as Error)?.stack ?? String(err)}\n`
  );
  process.exit(1);
});
