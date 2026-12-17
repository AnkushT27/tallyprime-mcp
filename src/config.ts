export interface Config {
  transport: "stdio" | "http";
  port: number;
  host: string;
  authToken?: string;
  allowWrites: boolean;
  tallyUrl: string;
  company?: string;
  timeoutMs: number;
  allowedOrigins: string[];
  path: string;
}

export const HELP = [
  "tallyprime-mcp - MCP server for TallyPrime (XML gateway)",
  "",
  "Usage: npx tallyprime-mcp [options]",
  "",
  "Options:",
  "  --http                 Serve Streamable HTTP on /mcp instead of stdio (env MCP_TRANSPORT=http)",
  "  --port <n>             HTTP port (env MCP_PORT, default 3000)",
  "  --path <path>          HTTP MCP endpoint path (env MCP_PATH, default /mcp)",
  "  --host <addr>          HTTP bind address (env MCP_HOST, default 127.0.0.1)",
  "  --allow-writes         Enable write tools (env TALLY_ALLOW_WRITES=true). Default: read-only",
  "  --tally-url <url>      TallyPrime gateway URL (env TALLY_URL, default http://localhost:9000)",
  "  --company <name>       Default company (env TALLY_COMPANY)",
  "  --timeout <ms>         Tally request timeout (env TALLY_TIMEOUT_MS, default 30000)",
  "  -h, --help             Show help",
  "  -v, --version          Show version",
  "",
  "HTTP auth: set MCP_AUTH_TOKEN to require 'Authorization: Bearer <token>' on the MCP endpoint.",
  "Other env: MCP_ALLOWED_ORIGINS (comma-separated browser origins allowed to call the endpoint).",
].join("\n");

const truthy = (v: string | undefined) => !!v && ["1", "true", "yes", "on"].includes(v.trim().toLowerCase());

export function parseConfig(argv: string[], env: Record<string, string | undefined>): Config | "help" | "version" {
  const cfg: Config = {
    transport: env.MCP_TRANSPORT?.toLowerCase() === "http" ? "http" : "stdio",
    port: Number(env.MCP_PORT ?? env.PORT ?? 3000),
    host: env.MCP_HOST || "127.0.0.1",
    authToken: env.MCP_AUTH_TOKEN || undefined,
    allowWrites: truthy(env.TALLY_ALLOW_WRITES),
    tallyUrl: env.TALLY_URL || "http://localhost:9000",
    company: env.TALLY_COMPANY || undefined,
    timeoutMs: Number(env.TALLY_TIMEOUT_MS ?? 30000),
    path: env.MCP_PATH || "/mcp",
    allowedOrigins: (env.MCP_ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const [flag, inline] = a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined];
    const val = () => {
      const v = inline ?? argv[++i];
      if (v === undefined) throw new Error("Missing value for " + flag);
      return v;
    };
    switch (flag) {
      case "--http": cfg.transport = "http"; break;
      case "--stdio": cfg.transport = "stdio"; break;
      case "--port": cfg.port = Number(val()); break;
      case "--host": cfg.host = val(); break;
      case "--path": cfg.path = val(); break;
      case "--allow-writes": cfg.allowWrites = true; break;
      case "--read-only": cfg.allowWrites = false; break;
      case "--tally-url": cfg.tallyUrl = val(); break;
      case "--company": cfg.company = val(); break;
      case "--timeout": cfg.timeoutMs = Number(val()); break;
      case "-h": case "--help": return "help";
      case "-v": case "--version": return "version";
      default: throw new Error("Unknown option: " + a + "\n\n" + HELP);
    }
  }
  if (!Number.isInteger(cfg.port) || cfg.port < 0 || cfg.port > 65535) throw new Error("Invalid port: " + cfg.port);
  if (!/^\/[A-Za-z0-9._~\/-]*$/.test(cfg.path) || cfg.path === "/health") throw new Error("Invalid MCP path: " + cfg.path);
  if (!Number.isFinite(cfg.timeoutMs) || cfg.timeoutMs <= 0) throw new Error("Invalid timeout: " + cfg.timeoutMs);
  try {
    const u = new URL(cfg.tallyUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error();
  } catch {
    throw new Error("Invalid TALLY_URL: " + cfg.tallyUrl);
  }
  return cfg;
}
