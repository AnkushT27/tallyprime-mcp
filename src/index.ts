#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { HELP, parseConfig } from "./config.js";
import { startHttpServer } from "./http.js";
import { TallyClient } from "./tally-client.js";
import { createServer } from "./tools.js";
import { VERSION } from "./version.js";

// stdout is reserved for the MCP protocol in stdio mode: log to stderr only.
const log = (m: string) => process.stderr.write("[tallyprime-mcp] " + m + "\n");

async function main() {
  let cfg;
  try {
    cfg = parseConfig(process.argv.slice(2), process.env);
  } catch (e: any) {
    log(e.message);
    process.exit(2);
  }
  if (cfg === "help") {
    process.stderr.write(HELP + "\n");
    return;
  }
  if (cfg === "version") {
    process.stderr.write(VERSION + "\n");
    return;
  }
  const client = new TallyClient({ url: cfg.tallyUrl, timeoutMs: cfg.timeoutMs, defaultCompany: cfg.company });
  const tools = { allowWrites: cfg.allowWrites };
  log("Tally gateway: " + client.url + " | writes " + (cfg.allowWrites ? "ENABLED" : "disabled (read-only)") + (cfg.company ? " | company: " + cfg.company : ""));

  if (cfg.transport === "http") {
    const server = await startHttpServer(client, tools, {
      port: cfg.port,
      host: cfg.host,
      authToken: cfg.authToken,
      allowedOrigins: cfg.allowedOrigins,
      path: cfg.path,
      log: (m) => log(m),
    });
    const shutdown = () => server.close(() => process.exit(0));
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }
  const server = createServer(client, tools);
  await server.connect(new StdioServerTransport());
  log("stdio transport ready");
}

main().catch((e) => {
  log("Fatal: " + (e?.stack ?? e));
  process.exit(1);
});
