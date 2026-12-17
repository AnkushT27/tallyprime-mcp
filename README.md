# tallyprime-mcp

**Let AI agents work with TallyPrime.** An open-source [Model Context Protocol](https://modelcontextprotocol.io) server that connects ChatGPT, Claude, Cursor, Codex and other MCP clients to TallyPrime through Tally's built-in XML gateway (port 9000).

Ask things like *"Who owes us money?"*, *"Show the last 10 sales vouchers for Sharma Traders"*, or *"Post a receipt of ₹5,000 from Sharma Traders into HDFC Bank"*. The server reads and writes TallyPrime for you, with guardrails built for accounting data.

- 🆓 **Free and local.** Runs on the same PC (or LAN) as TallyPrime. No cloud service, no Tally add-on, no TDL install.
- 🔒 **Read-only by default.** Writes must be switched on explicitly, and every write supports `dry_run`.
- 🔁 **Safe retries.** `idempotency_key` means an agent that retries never posts the same voucher twice.
- 🧪 **Tested against a real TallyPrime 7.2.** Unit tests use recorded Tally XML; the end-to-end suite drives a live instance over both stdio and HTTP.

> Works with TallyPrime (any edition, including the free Educational Mode). Tally.ERP 9 uses the same XML gateway and should also work, but it isn't tested.

---

## 1. Turn on TallyPrime's XML gateway (one time)

1. Open TallyPrime and load your company.
2. Press **F1 (Help) → Settings → Connectivity → Client/Server configuration**.
3. Set **TallyPrime acts as** = **Both** (or *Server*), **Enable ODBC** = **Yes**, **Port** = **9000**.
4. Save, then restart TallyPrime and open your company again.
5. Check it: open <http://localhost:9000> in a browser. You should see **"TallyPrime Server is Running"**.

TallyPrime must stay open with the company loaded while agents use it. If Tally runs on another PC, set `TALLY_URL=http://<that-pc-ip>:9000` and allow port 9000 in Windows Firewall.

## 2. Connect your AI client

You need [Node.js 18+](https://nodejs.org). Nothing else.

### Claude Desktop, Cursor, Windsurf, VS Code (local, stdio)

Add this to your MCP config: Claude Desktop's `claude_desktop_config.json`, Cursor's `~/.cursor/mcp.json`, and so on.

```json
{
  "mcpServers": {
    "tallyprime": {
      "command": "npx",
      "args": ["-y", "tallyprime-mcp"],
      "env": {
        "TALLY_URL": "http://localhost:9000",
        "TALLY_COMPANY": "My Company Pvt Ltd"
      }
    }
  }
}
```

To let the agent create ledgers and vouchers, add `"--allow-writes"` to `args` (or set `"TALLY_ALLOW_WRITES": "true"`).

### OpenAI Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.tallyprime]
command = "npx"
args = ["-y", "tallyprime-mcp"]
env = { TALLY_URL = "http://localhost:9000" }
```

### ChatGPT (web), remote clients (Streamable HTTP)

ChatGPT talks to *remote* MCP servers over HTTPS. Run the HTTP transport next to Tally and expose it through a tunnel, so you never open ports on your office network:

```bash
# 1) Start the server (read-only), listening on 127.0.0.1:3000/mcp
MCP_AUTH_TOKEN="$(openssl rand -hex 32)" npx -y tallyprime-mcp --http --port 3000

# 2) Expose it over HTTPS with a free Cloudflare quick tunnel
cloudflared tunnel --url http://localhost:3000
#    -> https://<random-name>.trycloudflare.com
```

Then in ChatGPT go to **Settings → Apps & Connectors → Advanced → Developer mode**, create a connector, and point it at `https://<random-name>.trycloudflare.com/mcp`. If your ChatGPT workspace provides **OpenAI's Secure MCP Tunnel**, point the tunnel at `http://localhost:3000/mcp` instead of using Cloudflare.

Things to know:

- **Authentication.** `MCP_AUTH_TOKEN` requires `Authorization: Bearer <token>` on every request. That works for clients that can send custom headers, such as Claude Code, Cursor, Codex and MCP Inspector. The ChatGPT connector UI currently offers only OAuth or no auth. For ChatGPT, protect the endpoint with the tunnel provider (Secure MCP Tunnel, or Cloudflare Access/Zero Trust), or at minimum use a long, random `MCP_PATH` (e.g. `/mcp-8f3c…`) and keep the server **read-only**.
- **Plan limits.** Custom MCP connectors in ChatGPT are web-only and depend on your plan. Check OpenAI's current docs.
- **Health check.** `GET /health` reports server and Tally status, which is useful for uptime monitors.

### From source

```bash
git clone https://github.com/AnkushT27/tallyprime-mcp && cd tallyprime-mcp
npm install && npm run build
node lib/index.js            # stdio
node lib/index.js --http     # Streamable HTTP on :3000/mcp
```

Use `npx @modelcontextprotocol/inspector node lib/index.js` to click through the tools interactively.

## Tools

| Tool | What it does |
| --- | --- |
| `tally_health` | Checks the gateway, open companies, latency and whether writes are enabled. |
| `tally_list_companies` | Lists the companies open in TallyPrime (FY start, books-from date). |
| `tally_list_ledgers` | Lists ledgers with parent group and opening/closing balances (Dr/Cr). Filters: `group` (includes sub-groups), `search`, `limit`. |
| `tally_get_ledger` | Returns one ledger's details (group, balances, GSTIN, contact) plus its most recent vouchers. |
| `tally_list_vouchers` | Lists vouchers with ledger entries. Filters: `from_date`/`to_date` (YYYY-MM-DD), `voucher_type`, `party`, `limit`. |
| `tally_list_stock_items` | Lists stock items with group, base unit, closing quantity, rate and value. |
| `tally_get_outstanding` | Summarises receivables (Sundry Debtors) and payables (Sundry Creditors), including sub-groups, with per-party balances and totals. |
| `tally_create_ledger` ✍️ | Creates a ledger under a group. Refuses to overwrite an existing ledger unless `allow_alter: true`. Supports `dry_run`. |
| `tally_create_voucher` ✍️ | Creates a Sales, Purchase, Receipt, Payment or Journal voucher. Debits must equal credits. Supports `dry_run` and `idempotency_key`. |

All tools take an optional `company`. Without it, the server uses `TALLY_COMPANY`, or the single open company. Balances come back as `{ "amount": 500, "type": "Dr" }`, so agents never have to guess Tally's sign convention.

Example voucher (a sale of ₹1,180 including GST):

```json
{
  "voucher_type": "Sales",
  "date": "2026-12-01",
  "entries": [
    { "ledger": "Sharma Traders", "type": "debit",  "amount": 1180 },
    { "ledger": "Sales",          "type": "credit", "amount": 1000 },
    { "ledger": "Output IGST",    "type": "credit", "amount": 180 }
  ],
  "narration": "Invoice INV-1042",
  "idempotency_key": "INV-1042"
}
```

## Safety model

Tally's XML gateway is powerful and has sharp edges. This server handles them so your agent doesn't have to:

| Tally quirk (seen on a live TallyPrime 7.2) | What tallyprime-mcp does |
| --- | --- |
| A rejected import still says `ERRORS: 0` and hides the failure in `LINEERROR` / `EXCEPTIONS: 1` | Treats an import as successful only when `ERRORS`, `EXCEPTIONS` and `LINEERROR` are all clean **and** something was created, altered or deleted. Returns Tally's message plus hints. |
| Re-sending a voucher silently creates a duplicate | `idempotency_key` is stored in the narration as `[ref:KEY]` and checked before every import, so a retry returns `duplicate: true` and nothing is posted. |
| Importing a ledger that already exists with `ACTION="Create"` silently **alters** it | Checks for the ledger first (case-insensitive) and refuses unless `allow_alter: true`. |
| Asking for a company that isn't loaded returns *empty data*, not an error | Checks every `company` against the open companies and lists the valid ones. |
| Responses can be UTF-16 and can contain illegal control-character references like `&#4;` | Detects the encoding and strips invalid XML characters before parsing. |
| String values are pasted straight into XML | Every dynamic value is XML-escaped, which blocks XML/TDL injection (tested with hostile ledger names and narrations). |
| The gateway is single-threaded | Requests are serialised, and check-then-write sequences run under a lock. |

Additional guarantees:

- **Read-only by default.** Write tools return `WRITES_DISABLED` unless you start with `--allow-writes` / `TALLY_ALLOW_WRITES=true`. `dry_run: true` previews (validation plus the exact XML) are always allowed.
- **Validation before Tally is touched.** Real calendar dates, balanced debits and credits (checked in paise, so 0.1 + 0.2 = 0.3), at most 2 decimals, and ledgers and parent groups that actually exist (with "did you mean" suggestions).
- **Clear errors.** `TALLY_UNREACHABLE` (with setup steps), `TALLY_TIMEOUT`, `COMPANY_NOT_LOADED`, `NOT_FOUND`, `CONFLICT`, `VALIDATION`, `IMPORT_FAILED`.
- **HTTP hardening.** Binds to `127.0.0.1` by default, supports an optional bearer token (constant-time compare) and an origin allow-list, and caps request bodies.

> **Educational Mode tip:** TallyPrime Educational Mode only accepts voucher dates on the **1st, 2nd and 31st** of a month. Other dates come back as `IMPORT_FAILED` with Tally's "Voucher date is missing" message.

## Configuration

| Env var | Flag | Default | |
| --- | --- | --- | --- |
| `TALLY_URL` | `--tally-url` | `http://localhost:9000` | TallyPrime gateway |
| `TALLY_COMPANY` | `--company` | the single open company | Default company |
| `TALLY_ALLOW_WRITES` | `--allow-writes` | `false` | Enable write tools |
| `TALLY_TIMEOUT_MS` | `--timeout` | `30000` | Per-request timeout |
| `MCP_TRANSPORT` | `--http` | `stdio` | `stdio` or `http` |
| `MCP_PORT` | `--port` | `3000` | HTTP port |
| `MCP_HOST` | `--host` | `127.0.0.1` | HTTP bind address |
| `MCP_PATH` | `--path` | `/mcp` | HTTP endpoint path |
| `MCP_AUTH_TOKEN` | | none | Require `Authorization: Bearer …` |
| `MCP_ALLOWED_ORIGINS` | | any | Comma-separated browser origins |

See [`.env.example`](.env.example).

## Development and testing

```bash
npm test            # unit tests on recorded TallyPrime XML fixtures (no Tally needed; runs in CI)
npm run test:e2e    # LIVE end-to-end: builds, then drives a real TallyPrime over stdio AND Streamable HTTP
npm run record-fixtures   # re-record tests/fixtures from a live Tally
```

The E2E suite (`TALLY_URL`, `E2E_COMPANY`, default `Agnetify Test Co`) checks every read tool over both transports, bearer auth, `/health`, the unreachable-Tally error, read-only blocking, `dry_run`, ledger create plus duplicate refusal, special-character round-trips, a balanced Sales voucher on 2026-12-01, `idempotency_key` retries over stdio and HTTP, and the Educational-Mode date rejection. **Run it only against a sandbox company.** It creates uniquely named test ledgers and vouchers.

No Windows PC? TallyPrime Educational Mode runs under Wine on Linux, which is how this project is tested.

## Roadmap

Inventory vouchers (sales invoices with items and GST), bill-wise outstanding, Day Book, trial balance and P&L reports, cost centres, and a companion server for Marg ERP. PRs welcome.

## License

[MIT](LICENSE). Not affiliated with or endorsed by Tally Solutions Pvt. Ltd. TallyPrime is a trademark of Tally Solutions.
