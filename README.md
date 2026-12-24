# tallyprime-mcp

**Let AI agents work with TallyPrime.** An open-source [Model Context Protocol](https://modelcontextprotocol.io) server that connects ChatGPT, Claude, Cursor, Codex and other MCP clients to TallyPrime through Tally's built-in XML gateway (port 9000).

Ask things like *"Who is overdue by more than 60 days?"*, *"Bill Sharma Traders for 2 Widgets at ₹200 + 18% GST"*, *"Show last month's P&L and balance sheet"*, or *"Are we ready to file GSTR-3B?"*. The server reads and writes TallyPrime for you, with guardrails built for accounting data.

[![Watch the tallyprime-mcp 30-second demo](https://tallyprime-mcp.pages.dev/demo-preview.png)](https://tallyprime-mcp.pages.dev/demo.html)

[Watch the 30-second demo video with audio](https://tallyprime-mcp.pages.dev/demo.html)


- 🆓 **Free and local.** Runs on the same PC (or LAN) as TallyPrime. No cloud service, no Tally add-on, no TDL install.
- 🔒 **Read-only by default.** Writes must be switched on explicitly, and every write supports `dry_run`.
- 🔁 **Safe retries.** `idempotency_key` means an agent that retries never posts the same voucher twice.
- 🧭 **Fits existing books.** `tally_discover_setup` learns your ledger names, tax ledgers and units, so there is no mapping or config.
- 🧠 **Ships its own skills.** Six accounting workflows are published as MCP prompts and resources, as SEP-2640 *Skills over MCP*, and as portable `SKILL.md` files.
- 🧪 **Tested against a real TallyPrime 7.2.** Unit tests use recorded Tally XML; the end-to-end suite drives a live instance over both stdio and HTTP.
- 🚦 **Built for Tally's XML gateway.** FIFO serial request queue prevents concurrent tool calls from colliding on Tally's single-threaded HTTP server, with full UTF-8 / UTF-16LE / UTF-16BE decoding for regional Indian scripts.

If `tallyprime-mcp` saves you time, please consider [starring the repo on GitHub](https://github.com/AnkushT27/tallyprime-mcp). It helps other TallyPrime users find it.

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

`tallyprime-mcp` is published on [npm](https://www.npmjs.com/package/tallyprime-mcp) and registered in the Official MCP Registry (`io.github.AnkushT27/tallyprime-mcp`).

### One-click install for Claude Desktop (`.mcpb`)

No JSON editing required: download [**`tallyprime-mcp-0.3.0.mcpb`**](https://github.com/AnkushT27/tallyprime-mcp/releases/latest/download/tallyprime-mcp-0.3.0.mcpb) and double-click it to install directly in Claude Desktop with built-in settings for Tally URL, default company, and the read-only / allow-writes toggle.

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
| `tally_discover_setup` 🆕 | **Zero-config onboarding.** Inspects the open company and returns its FY, cash/bank, sales/purchase and GST/TDS ledgers, party counts (bill-wise, GSTIN), units, godowns, sample stock items, voucher types and suggested default ledgers. |
| `tally_list_companies` | Lists the companies open in TallyPrime (FY start, books-from date). |
| `tally_list_ledgers` | Lists ledgers with parent group and opening/closing balances (Dr/Cr). Filters: `group` (includes sub-groups), `search`, `limit`. |
| `tally_get_ledger` | Returns one ledger's details (group, balances, GSTIN, contact, bill-wise flag) plus its most recent vouchers. |
| `tally_list_vouchers` | Lists vouchers with ledger entries, item lines and bill references. Filters: `from_date`/`to_date`, `voucher_type`, `party`, `include_cancelled`, `limit`. |
| `tally_list_stock_items` | Lists stock items with group, base unit, closing quantity, rate and value. |
| `tally_get_outstanding` | Summarises receivables (Sundry Debtors) and payables (Sundry Creditors) with per-party balances and totals. |
| `tally_get_financial_report` 🆕 | Trial Balance, Profit & Loss or Balance Sheet (Tally's own reports) for a period, parsed into lines (group/ledger, level) and totals. `detailed: true` explodes groups into ledgers. |
| `tally_get_bill_ageing` 🆕 | Pending bills from Bills Receivable / Payable with bill ref, bill date, due date, overdue days, pending amount, buckets (`not_due`, `1-30`, `31-60`, `61-90`, `90+`) and a per-party summary. |
| `tally_get_gst_summary` 🆕 | GSTR-1 / GSTR-3B readiness from the books: outward vs inward taxable value and CGST/SGST/IGST/Cess, rate-wise totals, indicative net payable, parties missing GSTIN, vouchers with missing or odd tax breakup. |
| `tally_create_ledger` ✍️ | Creates a ledger. With `allow_alter: true` it alters an existing one and **keeps every field you don't pass** (bill-wise, GSTIN, email, mobile, address, parent, opening balance). Supports `dry_run`. |
| `tally_create_voucher` ✍️ | Sales, Purchase, Receipt, Payment, Journal, **Contra, Credit Note, Debit Note**. 🆕 `inventory_entries` make it an item invoice that **moves stock**; 🆕 `bill_allocations` add New Ref / Agst Ref / Advance / On Account bill references with credit days. Supports `dry_run` and `idempotency_key`. |
| `tally_alter_voucher` ✍️ 🆕 | Changes a voucher's date/narration (lines kept) or replaces an accounting voucher's entries, by `master_id` or `guid`. Supports `dry_run`. |
| `tally_cancel_voucher` ✍️ 🆕 | Cancels a voucher by `master_id` or `guid` (number kept, all accounting/stock/bill effects removed). Supports `dry_run`. |

All tools take an optional `company`. Without it, the server uses `TALLY_COMPANY`, or the single open company. Balances come back as `{ "amount": 500, "type": "Dr" }`, so agents never have to guess Tally's sign convention.

Example: a GST item invoice that reduces stock and opens a 30-day bill (₹400 + 18% GST):

```json
{
  "voucher_type": "Sales",
  "date": "2026-12-01",
  "entries": [
    { "ledger": "Sharma Traders", "type": "debit", "amount": 472,
      "bill_allocations": [{ "type": "New Ref", "name": "INV-1042", "credit_days": 30 }] },
    { "ledger": "Output CGST 9%", "type": "credit", "amount": 36 },
    { "ledger": "Output SGST 9%", "type": "credit", "amount": 36 }
  ],
  "inventory_entries": [
    { "item": "Widget", "quantity": 2, "rate": 200, "hsn_code": "8471", "gst_rate": 18 }
  ],
  "idempotency_key": "INV-1042"
}
```

Item amounts count as credit on Sales / Debit Note and debit on Purchase / Credit Note, so the voucher above balances: 472 = 400 + 36 + 36. The sales ledger and unit are auto-picked when the company has a single sales ledger; `gst_rate` is used to cross-check your tax lines and warn on a mismatch.

## Drop into an existing Tally (zero config)

Point it at any running TallyPrime with real, messy books, and it works without a config file:

- **No setup:** `http://localhost:9000` and the single open company are the defaults. With several companies open you get a clear `COMPANY_AMBIGUOUS` / `COMPANY_NOT_LOADED` error listing them.
- **Learns your naming:** agents call `tally_discover_setup` (or read the `tally://company/context` resource) once and get the exact ledger names you already use, like *"HDFC CA 0012"*, *"Output CGST @9%"* or *"Sales - Local 18%"*. There's nothing to map by hand.
- **Case-insensitive names with suggestions**, plus validation of items, godowns, bill-wise flags and GSTIN format before anything is written.
- **Nothing to install in Tally:** no TDL, no add-on. It only uses Tally's standard XML export and import.

## Built-in workflows: MCP prompts, resources and skills

The server ships six ready-made accounting workflows that agents can **discover on their own**:

| Workflow | MCP prompt | Skill |
| --- | --- | --- |
| Daily cash & bank summary | `daily_cash_bank_summary` | `skill://daily-cash-bank-summary/SKILL.md` |
| Overdue receivables follow-up (ageing + reminder drafts) | `overdue_receivables_followup` | `skill://overdue-receivables-followup/SKILL.md` |
| Create a GST sales invoice (items, stock, bill ref) | `create_gst_sales_invoice` | `skill://create-gst-sales-invoice/SKILL.md` |
| Monthly financial review (P&L, BS, TB, working capital) | `monthly_financial_review` | `skill://monthly-financial-review/SKILL.md` |
| GST summary & filing readiness | `gst_summary_check` | `skill://gst-summary-check/SKILL.md` |
| Reconcile a party ledger | `reconcile_party_ledger` | `skill://reconcile-party-ledger/SKILL.md` |

They are published four ways, so every kind of client finds them:

1. **Skills over MCP ([SEP-2640](https://modelcontextprotocol.io), `io.modelcontextprotocol/skills`).** The server advertises `capabilities.extensions["io.modelcontextprotocol/skills"]` and answers `skills/list` and `skills/get` (unknown URI: JSON-RPC `-32602`). Each entry carries its frontmatter plus a `sha256` digest and byte size of the exact `SKILL.md` bytes, which are served at `skill://<name>/SKILL.md` through normal `resources/read` (`text/markdown`). Results are cacheable: `ttlMs: 300000`, `cacheScope: "public"`.
2. **MCP prompts** (`prompts/list`, `prompts/get`) for clients that show slash-commands, such as Claude Desktop and VS Code.
3. **MCP resources:** `tally://company/context` (the live setup profile) and `tally://workflows/catalog` (a JSON index of the workflows with their recommended tool sequences).
4. **Portable `skills/<name>/SKILL.md` files** in this repo (Agent Skills format: `name` plus `description` frontmatter). Copy them into Cursor, Claude Code, Codex or Grok Bot skill folders. They are generated from `src/workflows.ts` (`npm run gen-skills`), and a unit test keeps them in sync.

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
| Re-importing a ledger with only some fields resets the others (e.g. bill-wise turns off) | `allow_alter` fetches the ledger first and merges every field you didn't pass. |
| Item invoices sent with `ALLLEDGERENTRIES.LIST` are rejected with `EXCEPTIONS: 1` and no message | Item invoices are built with `LEDGERENTRIES.LIST` plus `ALLINVENTORYENTRIES.LIST` and `ISINVOICE=Yes` (verified live). |
| A bill's credit period in plain text is ignored (due date = bill date) | `credit_days` / `due_date` are sent as `BILLCREDITPERIOD` with Tally's day number (`JD`), so due dates and ageing come out right. |
| Report exports are flat, order-dependent tag sequences | Reports are parsed in an order-preserving pass and totals come from the top-level export, so exploded rows are never double counted. |
| The gateway is single-threaded | Requests are serialised, and check-then-write sequences run under a lock. |

Additional guarantees:

- **Read-only by default.** Write tools return `WRITES_DISABLED` unless you start with `--allow-writes` / `TALLY_ALLOW_WRITES=true`. `dry_run: true` previews (validation plus the exact XML) are always allowed.
- **Validation before Tally is touched.** Real calendar dates, balanced debits and credits (checked in paise, so 0.1 + 0.2 = 0.3), at most 2 decimals, and ledgers and parent groups that actually exist (with "did you mean" suggestions).
- **Cancel, don't delete.** `tally_cancel_voucher` keeps the voucher number and audit trail while reversing every effect. It is verified live: trial balance, stock and bills are identical after create plus cancel. Cancelled vouchers no longer block their `idempotency_key`.
- **Clear errors.** `TALLY_UNREACHABLE` (with setup steps), `TALLY_TIMEOUT`, `COMPANY_NOT_LOADED`, `COMPANY_AMBIGUOUS`, `NOT_FOUND`, `CONFLICT`, `VALIDATION`, `IMPORT_FAILED`.
- **HTTP hardening.** Binds to `127.0.0.1` by default, supports an optional bearer token (constant-time compare) and an origin allow-list, and caps request bodies.

> **Educational Mode tip:** TallyPrime Educational Mode only accepts voucher dates on the **1st, 2nd and 31st** of a month. Other dates come back as `IMPORT_FAILED` with Tally's "Voucher date is missing" message. Report periods (`from_date`/`to_date`) on other days are silently ignored by Educational Mode, and the tool output warns about this. Licensed TallyPrime accepts any date.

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
| `TALLY_SKILLS_DIR` | | bundled `skills/` | Serve your own SKILL.md workflows via skills/list |

See [`.env.example`](.env.example).

## Development and testing

```bash
npm test            # unit tests on recorded TallyPrime XML fixtures (no Tally needed; runs in CI)
npm run test:e2e    # LIVE end-to-end: builds, then drives a real TallyPrime over stdio AND Streamable HTTP
npm run record-fixtures   # re-record tests/fixtures from a live Tally
npm run gen-skills        # regenerate skills/*/SKILL.md from src/workflows.ts
```

The E2E suite (`TALLY_URL`, `E2E_COMPANY`, default `Agnetify Test Co`) drives a live TallyPrime over **both** stdio and Streamable HTTP. It covers every read tool, bearer auth, `/health`, read-only blocking, `dry_run`, ledger create, duplicate refusal and special characters, plus the v0.2 features:

- `prompts/list`, `prompts/get`, `resources/list`, `resources/read`, `skills/list` and `skills/get` (digests checked against `resources/read` bytes, `-32602` for an unknown skill) and the skills capability
- Trial Balance, P&L and Balance Sheet, plus a period-filtered P&L
- a GST item **Sales invoice that reduces `Agnetify Test Widget` stock**, and a Purchase invoice that increases it
- a bill-wise invoice (`credit_days: 30`) showing up in `tally_get_bill_ageing` with the right due date, 61 overdue days and the `61-90` bucket, then a partial `Agst Ref` receipt reducing it
- Contra, Credit Note and Debit Note creation, header and full alters, and cancels, with the trial balance identical afterwards
- `allow_alter` keeping `bill_wise` and mobile while adding an email
- `tally_get_gst_summary` and `tally_discover_setup`

It cancels everything it posted, so stock and bills end where they started. **Run it only against a sandbox company.**

No Windows PC? TallyPrime Educational Mode runs under Wine on Linux, which is how this project is tested.

## Roadmap

GSTR-2B reconciliation (compare a portal JSON with purchase vouchers), e-invoice/e-way bill fields, cost centres, Day Book, and an OAuth front-end for ChatGPT web. PRs welcome.

## License

[MIT](LICENSE). Not affiliated with or endorsed by Tally Solutions Pvt. Ltd. TallyPrime is a trademark of Tally Solutions.
