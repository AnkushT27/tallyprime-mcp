import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual, createHash } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { TallyClient } from "./tally-client.js";
import { createServer as createMcpServer, type ToolsConfig } from "./tools.js";
import { VERSION } from "./version.js";

export interface HttpOptions {
  port: number;
  host: string;
  authToken?: string;
  allowedOrigins?: string[];
  /** MCP endpoint path (default /mcp). */
  path?: string;
  log?: (msg: string) => void;
}

const MAX_BODY = 4 * 1024 * 1024;

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function tokenMatches(header: string | undefined, token: string): boolean {
  const m = /^Bearer\s+(.+)$/i.exec(header ?? "");
  if (!m) return false;
  // Hash both sides so timingSafeEqual gets equal-length buffers.
  const a = createHash("sha256").update(m[1].trim()).digest();
  const b = createHash("sha256").update(token).digest();
  return timingSafeEqual(a, b);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw Object.assign(new Error("Request body too large"), { status: 413 });
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { status: 400 });
  }
}

/**
 * Stateless Streamable HTTP server: every POST /mcp gets a fresh MCP server + transport.
 * Works behind Cloudflare Tunnel / OpenAI Secure MCP Tunnel / ngrok.
 */
export function startHttpServer(client: TallyClient, tools: ToolsConfig, opts: HttpOptions): Promise<Server> {
  const log = opts.log ?? ((m: string) => process.stderr.write(m + "\n"));
  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const mcpPath = opts.path ?? "/mcp";
    try {
      if (url.pathname === "/health" && (req.method === "GET" || req.method === "HEAD")) {
        let tally: Record<string, unknown>;
        try {
          const p = await client.ping();
          tally = { reachable: true, status: p.status, latency_ms: p.latencyMs };
        } catch (e: any) {
          tally = { reachable: false, error: e?.message ?? String(e) };
        }
        return sendJson(res, 200, { status: "ok", name: "tallyprime-mcp", version: VERSION, writes_enabled: tools.allowWrites, tally });
      }
      if (url.pathname !== mcpPath) return sendJson(res, 404, { error: "Not found" });

      const origin = req.headers.origin;
      if (origin && opts.allowedOrigins?.length && !opts.allowedOrigins.includes(origin)) {
        return sendJson(res, 403, { error: "Origin not allowed" });
      }
      if (opts.authToken && !tokenMatches(req.headers.authorization, opts.authToken)) {
        return sendJson(res, 401, { jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized: missing or invalid bearer token" }, id: null }, {
          "WWW-Authenticate": "Bearer",
        });
      }
      if (req.method !== "POST") {
        // Stateless server: no standalone SSE stream or session deletion.
        return sendJson(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed (stateless server: use POST)" }, id: null }, { Allow: "POST" });
      }
      const body = await readJsonBody(req);
      const mcp = createMcpServer(client, tools);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e: any) {
      log("HTTP error: " + (e?.message ?? e));
      if (!res.headersSent) sendJson(res, e?.status ?? 500, { jsonrpc: "2.0", error: { code: -32603, message: e?.message ?? "Internal error" }, id: null });
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host, () => {
      server.off("error", reject);
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : opts.port;
      log("tallyprime-mcp " + VERSION + " listening on http://" + opts.host + ":" + port + (opts.path ?? "/mcp") + " (health: /health)");
      if (!opts.authToken) {
        log(
          "WARNING: MCP_AUTH_TOKEN is not set - anyone who can reach this port can use your Tally data." +
            (opts.host === "127.0.0.1" || opts.host === "localhost" ? "" : " You are binding to " + opts.host + "!"),
        );
      }
      resolve(server);
    });
  });
}
