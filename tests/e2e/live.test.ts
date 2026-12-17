/**
 * LIVE end-to-end tests against a running TallyPrime instance (default http://localhost:9000,
 * company "Agnetify Test Co"). Exercises the built server (lib/index.js) through real MCP clients
 * over BOTH stdio and Streamable HTTP.
 *
 *   TALLY_URL=http://localhost:9000 E2E_COMPANY="Agnetify Test Co" npm run test:e2e
 *
 * NOTE: creates uniquely-named test ledgers and vouchers dated 2026-10-01 / 2026-12-01 (valid in
 * TallyPrime Educational Mode). Point it at a sandbox company, never at real books.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { call } from "../helpers/mcp.js";

const TALLY_URL = process.env.TALLY_URL ?? "http://localhost:9000";
const COMPANY = process.env.E2E_COMPANY ?? "Agnetify Test Co";
const ENTRY = fileURLToPath(new URL("../../lib/index.js", import.meta.url));
const RUN = Date.now().toString(36).toUpperCase();
const TOKEN = "e2e-token-" + RUN;
const ALL_TOOLS = [
  "tally_alter_voucher",
  "tally_cancel_voucher",
  "tally_create_ledger",
  "tally_create_voucher",
  "tally_discover_setup",
  "tally_get_bill_ageing",
  "tally_get_financial_report",
  "tally_get_gst_summary",
  "tally_get_ledger",
  "tally_get_outstanding",
  "tally_health",
  "tally_list_companies",
  "tally_list_ledgers",
  "tally_list_stock_items",
  "tally_list_vouchers",
];

const baseEnv = (): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("TALLY_") && !k.startsWith("MCP_")) env[k] = v;
  env.TALLY_URL = TALLY_URL;
  return env;
};

async function stdioClient(args: string[], env: Record<string, string> = {}): Promise<Client> {
  const client = new Client({ name: "e2e-stdio", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [ENTRY, ...args], env: { ...baseEnv(), ...env }, stderr: "ignore" }));
  return client;
}

async function startHttp(args: string[]): Promise<{ proc: ChildProcess; base: string }> {
  const proc = spawn(process.execPath, [ENTRY, "--http", "--port", "0", ...args], { env: { ...baseEnv(), MCP_AUTH_TOKEN: TOKEN }, stdio: ["ignore", "ignore", "pipe"] });
  const base = await new Promise<string>((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error("HTTP server did not start: " + buf)), 15000);
    proc.stderr!.on("data", (d) => {
      buf += d;
      const m = /listening on (http:\/\/[^\s/]+)\/mcp/.exec(buf);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.on("exit", (c) => reject(new Error("HTTP server exited " + c + ": " + buf)));
  });
  return { proc, base };
}

async function httpClient(base: string): Promise<Client> {
  const client = new Client({ name: "e2e-http", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp"), { requestInit: { headers: { Authorization: "Bearer " + TOKEN } } }));
  return client;
}

/** Every read tool, against the live company, over a given transport. */
async function readSuite(client: Client, label: string) {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ALL_TOOLS, label + ": tool list");

  const h = await call(client, "tally_health");
  assert.equal(h.isError, false, label + " health: " + JSON.stringify(h.data));
  assert.equal(h.data.reachable, true);
  assert.match(h.data.server_status, /TallyPrime Server is Running/);
  assert.ok(h.data.open_companies.includes(COMPANY));

  const c = await call(client, "tally_list_companies");
  const co = c.data.companies.find((x: any) => x.name === COMPANY);
  assert.ok(co, label + ": company listed");
  assert.match(co.starting_from, /^\d{4}-\d{2}-\d{2}$/);

  const l = await call(client, "tally_list_ledgers", { company: COMPANY });
  assert.equal(l.isError, false);
  const names = l.data.ledgers.map((x: any) => x.name);
  for (const n of ["Cash", "Agnetify Test Customer", "Agnetify Test Sales"]) assert.ok(names.includes(n), label + ": ledger " + n);
  assert.equal(l.data.ledgers.find((x: any) => x.name === "Profit & Loss A/c")?.parent, "Primary", "&#4; stripped");
  const deb = await call(client, "tally_list_ledgers", { company: COMPANY, group: "Sundry Debtors", search: "agnetify", limit: 5 });
  assert.ok(deb.data.ledgers.length >= 1 && deb.data.ledgers.length <= 5);
  assert.ok(deb.data.ledgers.every((x: any) => x.parent === "Sundry Debtors"));

  const g = await call(client, "tally_get_ledger", { company: COMPANY, name: "agnetify test customer", voucher_limit: 5 });
  assert.equal(g.isError, false);
  assert.equal(g.data.ledger.name, "Agnetify Test Customer");
  assert.equal(g.data.ledger.parent, "Sundry Debtors");
  assert.ok(g.data.recent_vouchers.length >= 1);
  assert.ok(g.data.recent_vouchers.every((v: any) => v.entries.some((e: any) => e.ledger === "Agnetify Test Customer")));

  const v = await call(client, "tally_list_vouchers", { company: COMPANY, from_date: "2026-12-01", to_date: "2026-12-01", voucher_type: "Sales", party: "Agnetify", limit: 10 });
  assert.equal(v.isError, false);
  assert.ok(v.data.vouchers.length >= 1);
  for (const x of v.data.vouchers) {
    assert.equal(x.date, "2026-12-01");
    assert.equal(x.voucher_type, "Sales");
    const dr = x.entries.filter((e: any) => e.type === "Dr").reduce((s: number, e: any) => s + e.amount, 0);
    const cr = x.entries.filter((e: any) => e.type === "Cr").reduce((s: number, e: any) => s + e.amount, 0);
    assert.equal(Math.round(dr * 100), Math.round(cr * 100), "balanced voucher");
  }
  const none = await call(client, "tally_list_vouchers", { company: COMPANY, from_date: "2026-11-01", to_date: "2026-11-30" });
  assert.equal(none.data.total_matched, 0, "date filter excludes December vouchers");

  const s = await call(client, "tally_list_stock_items", { company: COMPANY });
  assert.equal(s.isError, false);
  const w = s.data.stock_items.find((x: any) => x.name === "Agnetify Test Widget");
  assert.ok(w, label + ": stock item");
  assert.equal(w.base_unit, "Nos");
  assert.equal(typeof w.closing_quantity, "number");
  assert.ok(w.closing_value >= 0);

  const o = await call(client, "tally_get_outstanding", { company: COMPANY });
  assert.equal(o.isError, false);
  assert.equal(o.data.receivables.group, "Sundry Debtors");
  assert.ok(o.data.receivables.parties.some((p: any) => p.name === "Agnetify Test Customer"));

  const bad = await call(client, "tally_list_ledgers", { company: "No Such Company Pvt Ltd" });
  assert.equal(bad.isError, true);
  assert.equal(bad.data.error.code, "COMPANY_NOT_LOADED");
}

before(async () => {
  try {
    const r = await fetch(TALLY_URL, { signal: AbortSignal.timeout(5000) });
    assert.match(await r.text(), /TallyPrime Server is Running/);
  } catch (e: any) {
    throw new Error("TallyPrime is not reachable at " + TALLY_URL + " - start Tally (port 9000) before running E2E tests. " + e?.message);
  }
});

describe("stdio transport (read tools)", () => {
  let client: Client;
  before(async () => (client = await stdioClient([])));
  after(async () => client?.close());
  test("every read tool works against " + COMPANY, async () => readSuite(client, "stdio"));
});

describe("Streamable HTTP transport (/mcp)", () => {
  let srv: { proc: ChildProcess; base: string };
  let client: Client;
  before(async () => {
    srv = await startHttp([]);
    client = await httpClient(srv.base);
  });
  after(async () => {
    await client?.close();
    srv?.proc.kill();
  });
  test("/health reports server + Tally status", async () => {
    const r = await fetch(srv.base + "/health");
    assert.equal(r.status, 200);
    const j: any = await r.json();
    assert.equal(j.status, "ok");
    assert.equal(j.writes_enabled, false);
    assert.equal(j.tally.reachable, true);
  });
  test("/mcp rejects missing or wrong bearer token", async () => {
    const init = { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) };
    assert.equal((await fetch(srv.base + "/mcp", init)).status, 401);
    assert.equal((await fetch(srv.base + "/mcp", { ...init, headers: { ...init.headers, authorization: "Bearer nope" } })).status, 401);
  });
  test("every read tool works against " + COMPANY, async () => readSuite(client, "http"));
});

describe("Tally not reachable", () => {
  test("tally_health returns an actionable TALLY_UNREACHABLE error", async () => {
    const client = await stdioClient([], { TALLY_URL: "http://127.0.0.1:9" });
    try {
      const h = await call(client, "tally_health");
      assert.equal(h.isError, true);
      assert.equal(h.data.error.code, "TALLY_UNREACHABLE");
      assert.match(h.data.error.message, /Client\/Server configuration/);
    } finally {
      await client.close();
    }
  });
});

describe("write tools (live)", () => {
  let ro: Client;
  let rw: Client;
  let srv: { proc: ChildProcess; base: string };
  let rwHttp: Client;
  const ledger = "E2E Customer " + RUN;
  const special = "E2E R&D <\"Quote\"> 'Apos' " + RUN;
  const key = "e2e-" + RUN;
  const sale = (k: string, date = "2026-12-01") => ({
    company: COMPANY,
    voucher_type: "Sales",
    date,
    entries: [
      { ledger, type: "debit", amount: 1234.5 },
      { ledger: "Agnetify Test Sales", type: "credit", amount: 1234.5 },
    ],
    narration: "E2E sale " + RUN,
    idempotency_key: k,
  });
  const vouchersWithTag = async (k: string) => {
    const r = await call(rw, "tally_list_vouchers", { company: COMPANY, limit: 5000 });
    return r.data.vouchers.filter((v: any) => (v.narration ?? "").includes("[ref:" + k + "]"));
  };
  const ledgerCount = async (name: string) => {
    const r = await call(rw, "tally_list_ledgers", { company: COMPANY, search: name, limit: 5000 });
    return r.data.ledgers.filter((l: any) => l.name.toLowerCase() === name.toLowerCase()).length;
  };

  before(async () => {
    ro = await stdioClient([]);
    rw = await stdioClient(["--allow-writes"]);
    srv = await startHttp(["--allow-writes"]);
    rwHttp = await httpClient(srv.base);
  });
  after(async () => {
    await Promise.all([ro?.close(), rw?.close(), rwHttp?.close()]);
    srv?.proc.kill();
  });

  test("read-only mode blocks writes", async () => {
    const a = await call(ro, "tally_create_ledger", { company: COMPANY, name: ledger, parent: "Sundry Debtors" });
    assert.equal(a.isError, true);
    assert.equal(a.data.error.code, "WRITES_DISABLED");
    const b = await call(ro, "tally_create_voucher", sale(key));
    assert.equal(b.data.error.code, "WRITES_DISABLED");
    assert.equal(await ledgerCount(ledger), 0);
  });

  test("dry_run previews without writing", async () => {
    const a = await call(rw, "tally_create_ledger", { company: COMPANY, name: ledger, parent: "Sundry Debtors", dry_run: true });
    assert.equal(a.isError, false);
    assert.equal(a.data.dry_run, true);
    assert.equal(a.data.would, "create");
    assert.match(a.data.xml, /<PARENT>Sundry Debtors<\/PARENT>/);
    assert.equal(await ledgerCount(ledger), 0, "dry run must not create the ledger");
  });

  test("tally_create_ledger creates a ledger, then blocks duplicate creation", async () => {
    const a = await call(rw, "tally_create_ledger", { company: COMPANY, name: ledger, parent: "Sundry Debtors", bill_wise: false });
    assert.equal(a.isError, false, JSON.stringify(a.data));
    assert.equal(a.data.action, "created");
    assert.equal(a.data.tally_response.created, 1);
    const g = await call(rw, "tally_get_ledger", { company: COMPANY, name: ledger, voucher_limit: 0 });
    assert.equal(g.data.ledger.parent, "Sundry Debtors");

    const dup = await call(rw, "tally_create_ledger", { company: COMPANY, name: ledger.toUpperCase(), parent: "Sundry Creditors" });
    assert.equal(dup.isError, true);
    assert.equal(dup.data.error.code, "CONFLICT");
    const after = await call(rw, "tally_get_ledger", { company: COMPANY, name: ledger, voucher_limit: 0 });
    assert.equal(after.data.ledger.parent, "Sundry Debtors", "existing ledger must be untouched");
    assert.equal(await ledgerCount(ledger), 1);
  });

  test("XML special characters in names round-trip safely (no injection)", async () => {
    const a = await call(rw, "tally_create_ledger", { company: COMPANY, name: special, parent: "Sundry Creditors" });
    assert.equal(a.isError, false, JSON.stringify(a.data));
    const g = await call(rw, "tally_get_ledger", { company: COMPANY, name: special, voucher_limit: 0 });
    assert.equal(g.data.ledger.name, special);
    assert.equal(g.data.ledger.parent, "Sundry Creditors");
  });

  test("voucher dry_run previews without writing", async () => {
    const d = await call(rw, "tally_create_voucher", { ...sale(key), dry_run: true });
    assert.equal(d.isError, false, JSON.stringify(d.data));
    assert.equal(d.data.would, "create");
    assert.equal(d.data.voucher.total, 1234.5);
    assert.equal((await vouchersWithTag(key)).length, 0);
  });

  test("unbalanced voucher is rejected", async () => {
    const s = sale(key + "-unbal");
    s.entries[1].amount = 1000;
    const r = await call(rw, "tally_create_voucher", s);
    assert.equal(r.data.error.code, "VALIDATION");
    assert.equal((await vouchersWithTag(key + "-unbal")).length, 0);
  });

  test("tally_create_voucher creates a balanced voucher dated 2026-12-01", async () => {
    const r = await call(rw, "tally_create_voucher", sale(key));
    assert.equal(r.isError, false, JSON.stringify(r.data));
    assert.equal(r.data.created, true);
    assert.equal(r.data.tally_response.created, 1);
    assert.ok(r.data.master_id > 0);
    const found = await vouchersWithTag(key);
    assert.equal(found.length, 1);
    assert.equal(found[0].date, "2026-12-01");
    assert.equal(found[0].voucher_type, "Sales");
    assert.equal(found[0].party, ledger);
    assert.equal(found[0].amount, 1234.5);
    const g = await call(rw, "tally_get_ledger", { company: COMPANY, name: ledger });
    assert.deepEqual(g.data.ledger.closing_balance, { amount: 1234.5, type: "Dr" });
    const o = await call(rw, "tally_get_outstanding", { company: COMPANY, limit: 5000 });
    assert.equal(o.data.receivables.parties.find((p: any) => p.name === ledger)?.outstanding, 1234.5);
  });

  test("retrying with the same idempotency_key never creates a duplicate (stdio + HTTP)", async () => {
    const a = await call(rw, "tally_create_voucher", sale(key));
    assert.equal(a.isError, false);
    assert.equal(a.data.created, false);
    assert.equal(a.data.duplicate, true);
    const b = await call(rwHttp, "tally_create_voucher", sale(key));
    assert.equal(b.data.duplicate, true);
    assert.equal((await vouchersWithTag(key)).length, 1);
  });

  test("Educational-Mode-disallowed date (2026-12-17) surfaces Tally's error", async () => {
    const r = await call(rw, "tally_create_voucher", sale(key + "-17", "2026-12-17"));
    assert.equal(r.isError, true);
    assert.equal(r.data.error.code, "IMPORT_FAILED");
    assert.match(r.data.error.message, /date/i);
    assert.equal(r.data.error.details.tally_response.errors, 0, "Tally says ERRORS=0 ...");
    assert.ok(r.data.error.details.tally_response.exceptions > 0, "... but EXCEPTIONS>0");
    assert.ok(r.data.error.details.hints.some((h: string) => /Educational Mode/.test(h)));
    assert.equal((await vouchersWithTag(key + "-17")).length, 0);
  });

  test("writes also work over Streamable HTTP", async () => {
    const k = key + "-http";
    const r = await call(rwHttp, "tally_create_voucher", {
      company: COMPANY,
      voucher_type: "Receipt",
      date: "2026-12-01",
      entries: [
        { ledger: "Cash", type: "debit", amount: 234.5 },
        { ledger, type: "credit", amount: 234.5 },
      ],
      idempotency_key: k,
    });
    assert.equal(r.isError, false, JSON.stringify(r.data));
    assert.equal(r.data.created, true);
    const found = await vouchersWithTag(k);
    assert.equal(found.length, 1);
    assert.equal(found[0].voucher_type, "Receipt");
    const g = await call(rwHttp, "tally_get_ledger", { company: COMPANY, name: ledger });
    assert.deepEqual(g.data.ledger.closing_balance, { amount: 1000, type: "Dr" });
  });
});

/* ======================================================================
 * v0.2: discoverability (prompts, resources, SEP-2640 skills) + hard-tier
 * ==================================================================== */

const SkillsListResult = z.object({ resultType: z.string(), skills: z.array(z.any()), ttlMs: z.number(), cacheScope: z.string() }).passthrough();
const SkillsGetResult = z.object({ skill: z.any(), ttlMs: z.number(), cacheScope: z.string() }).passthrough();
const PROMPTS = ["create_gst_sales_invoice", "daily_cash_bank_summary", "gst_summary_check", "monthly_financial_review", "overdue_receivables_followup", "reconcile_party_ledger"];

/** prompts/*, resources/*, skills/* and the v0.2 read tools, over a given transport. */
async function discoverySuite(client: Client, label: string) {
  const caps: any = client.getServerCapabilities();
  assert.deepEqual(caps.extensions, { "io.modelcontextprotocol/skills": {} }, label + ": skills extension capability");
  assert.ok(caps.prompts && caps.resources, label + ": prompts + resources capabilities");

  const { prompts } = await client.listPrompts();
  assert.deepEqual(prompts.map((p) => p.name).sort(), PROMPTS, label + ": prompts/list");
  const p = await client.getPrompt({ name: "overdue_receivables_followup", arguments: { min_overdue_days: "30" } });
  assert.match((p.messages[0].content as any).text, /tally_get_bill_ageing/);
  assert.match((p.messages[0].content as any).text, /min_overdue_days: 30/);

  const { resources } = await client.listResources();
  const uris = resources.map((r) => r.uri);
  for (const u of ["tally://company/context", "tally://workflows/catalog"]) assert.ok(uris.includes(u), label + ": resource " + u);
  assert.equal(uris.filter((u) => u.startsWith("skill://")).length, 6, label + ": 6 skill resources");
  const ctx = JSON.parse(((await client.readResource({ uri: "tally://company/context" })).contents[0] as any).text);
  assert.equal(ctx.company.name, COMPANY, label + ": live company context");
  assert.ok(ctx.ledgers.cash.includes("Cash"));
  assert.ok(ctx.inventory.units.includes("Nos"));
  const cat = JSON.parse(((await client.readResource({ uri: "tally://workflows/catalog" })).contents[0] as any).text);
  assert.equal(cat.workflows.length, 6);

  const list = await client.request({ method: "skills/list", params: {} } as any, SkillsListResult);
  assert.equal(list.resultType, "complete");
  assert.equal(list.ttlMs, 300000);
  assert.equal(list.cacheScope, "public");
  assert.equal(list.skills.length, 6);
  for (const s of list.skills) {
    const read = await client.readResource({ uri: s.uri });
    const c: any = read.contents[0];
    assert.equal(c.mimeType, "text/markdown");
    const bytes = Buffer.from(c.text, "utf8");
    assert.equal(s.resources[0].size, bytes.length, label + ": size " + s.uri);
    assert.equal(s.resources[0].digest, "sha256:" + createHash("sha256").update(bytes).digest("hex"), label + ": digest " + s.uri);
    assert.match(c.text, new RegExp("^---\\nname: " + s.frontmatter.name + "\\n"));
  }
  const g = await client.request({ method: "skills/get", params: { uri: "skill://create-gst-sales-invoice/SKILL.md" } } as any, SkillsGetResult);
  assert.equal(g.skill.frontmatter.name, "create-gst-sales-invoice");
  await assert.rejects(
    client.request({ method: "skills/get", params: { uri: "skill://does-not-exist/SKILL.md" } } as any, SkillsGetResult),
    (e: any) => e.code === -32602,
    label + ": unknown skill -> -32602",
  );

  const d = await call(client, "tally_discover_setup");
  assert.equal(d.isError, false, label + " discover: " + JSON.stringify(d.data));
  assert.equal(d.data.company.name, COMPANY);
  assert.equal(d.data.company.financial_year_start, "2026-04-01");
  assert.ok(d.data.ledgers.sales.includes("Agnetify Test Sales"));
  assert.ok(d.data.tax_ledgers.CGST.length >= 1 && d.data.tax_ledgers.SGST.length >= 1);
  assert.ok(d.data.inventory.godowns.includes("Main Location"));

  for (const report of ["trial_balance", "profit_and_loss", "balance_sheet"]) {
    const r = await call(client, "tally_get_financial_report", { report, detailed: true });
    assert.equal(r.isError, false, label + " " + report + ": " + JSON.stringify(r.data));
    assert.ok(r.data.lines.length >= 3, label + ": " + report + " lines");
  }
  const tb = await call(client, "tally_get_financial_report", { report: "trial_balance" });
  assert.ok(tb.data.totals.debit > 0 && tb.data.totals.credit > 0);
  assert.ok(tb.data.lines.some((l: any) => l.name === "Sales Accounts" && l.credit > 0));
  const pl = await call(client, "tally_get_financial_report", { report: "profit_and_loss" });
  const sales = pl.data.lines.find((l: any) => l.name === "Sales Accounts");
  assert.equal(sales.side, "income");
  assert.equal(pl.data.totals.net_profit, Math.round((pl.data.totals.income - pl.data.totals.expenses) * 100) / 100);
  const bs = await call(client, "tally_get_financial_report", { report: "balance_sheet" });
  assert.ok(bs.data.lines.some((l: any) => l.name === "Current Assets" && l.side === "assets"));
  const plBefore = await call(client, "tally_get_financial_report", { report: "profit_and_loss", from_date: "2026-04-01", to_date: "2026-11-02" });
  assert.equal(plBefore.data.totals.income, 0, label + ": period filter (no sales before November end)");

  const gst = await call(client, "tally_get_gst_summary", { from_date: "2026-12-01", to_date: "2026-12-31" });
  assert.equal(gst.isError, false, JSON.stringify(gst.data));
  assert.ok(gst.data.outward.sales.voucher_count >= 1);
  assert.ok(gst.data.outward.cgst >= 90, label + ": CGST from the benchmark GST sale");
  assert.ok(Array.isArray(gst.data.parties_missing_gstin));
}

describe("v0.2 discoverability over stdio", () => {
  let client: Client;
  before(async () => (client = await stdioClient([])));
  after(async () => client?.close());
  test("prompts, resources, SEP-2640 skills and v0.2 read tools", async () => discoverySuite(client, "stdio"));
});

describe("v0.2 discoverability over Streamable HTTP", () => {
  let srv: { proc: ChildProcess; base: string };
  let client: Client;
  before(async () => {
    srv = await startHttp([]);
    client = await httpClient(srv.base);
  });
  after(async () => {
    await client?.close();
    srv?.proc.kill();
  });
  test("prompts, resources, SEP-2640 skills and v0.2 read tools", async () => discoverySuite(client, "http"));
});

describe("v0.2 hard-tier write flows (live)", () => {
  let rw: Client;
  let srv: { proc: ChildProcess; base: string };
  let rwHttp: Client;
  const party = "E2E BW Customer " + RUN;
  const supplier = "E2E Supplier " + RUN;
  const created: number[] = [];
  const stockQty = async () => {
    const s = await call(rw, "tally_list_stock_items", { company: COMPANY, search: "Agnetify Test Widget" });
    return s.data.stock_items.find((x: any) => x.name === "Agnetify Test Widget").closing_quantity as number;
  };
  const tbTotals = async () => (await call(rw, "tally_get_financial_report", { company: COMPANY, report: "trial_balance" })).data.totals;
  const voucher = async (id: number) => {
    const r = await call(rw, "tally_list_vouchers", { company: COMPANY, include_cancelled: true, limit: 5000 });
    return r.data.vouchers.find((v: any) => v.master_id === id);
  };
  let stock0 = 0;
  let saleId = 0;

  before(async () => {
    rw = await stdioClient(["--allow-writes"]);
    srv = await startHttp(["--allow-writes"]);
    rwHttp = await httpClient(srv.base);
    stock0 = await stockQty();
  });
  after(async () => {
    // Safety net: cancel anything this run created that is still active (keeps the sandbox stable across runs).
    for (const id of created) {
      const v = await voucher(id);
      if (v && !v.is_cancelled) await call(rw, "tally_cancel_voucher", { company: COMPANY, master_id: id, reason: "e2e cleanup" });
    }
    await Promise.all([rw?.close(), rwHttp?.close()]);
    srv?.proc.kill();
  });

  test("tally_create_ledger allow_alter preserves bill_wise when only email changes", async () => {
    const a = await call(rw, "tally_create_ledger", { company: COMPANY, name: party, parent: "Sundry Debtors", bill_wise: true, mobile: "9800000000" });
    assert.equal(a.isError, false, JSON.stringify(a.data));
    const b = await call(rw, "tally_create_ledger", { company: COMPANY, name: party, email: "accounts@e2e.example", allow_alter: true });
    assert.equal(b.isError, false, JSON.stringify(b.data));
    assert.equal(b.data.action, "altered");
    assert.ok(b.data.preserved_fields.includes("bill_wise"));
    const g = await call(rw, "tally_get_ledger", { company: COMPANY, name: party, voucher_limit: 0 });
    assert.equal(g.data.ledger.is_bill_wise_on, "Yes", "bill-wise must survive the alter");
    assert.equal(g.data.ledger.email, "accounts@e2e.example");
    assert.equal(g.data.ledger.mobile, "9800000000", "mobile must survive the alter");
    assert.equal(g.data.ledger.parent, "Sundry Debtors");
    const s = await call(rw, "tally_create_ledger", { company: COMPANY, name: supplier, parent: "Sundry Creditors" });
    assert.equal(s.isError, false, JSON.stringify(s.data));
  });

  test("GST item Sales invoice with bill reference reduces stock of Agnetify Test Widget", async () => {
    const r = await call(rw, "tally_create_voucher", {
      company: COMPANY,
      voucher_type: "Sales",
      date: "2026-10-01",
      entries: [
        { ledger: party, type: "debit", amount: 472, bill_allocations: [{ type: "New Ref", name: "E2E-INV-" + RUN, credit_days: 30 }] },
        { ledger: "Bench CGST 9%", type: "credit", amount: 36 },
        { ledger: "Bench SGST 9%", type: "credit", amount: 36 },
      ],
      inventory_entries: [{ item: "Agnetify Test Widget", quantity: 2, rate: 200, hsn_code: "8471", gst_rate: 18 }],
      narration: "E2E item invoice " + RUN,
      idempotency_key: "e2e-inv-" + RUN,
    });
    assert.equal(r.isError, false, JSON.stringify(r.data));
    assert.equal(r.data.created, true);
    assert.deepEqual(r.data.warnings, []);
    saleId = r.data.master_id;
    created.push(saleId);
    assert.equal(await stockQty(), stock0 - 2, "stock must drop by 2");
    const v = await voucher(saleId);
    assert.equal(v.inventory[0].item, "Agnetify Test Widget");
    assert.equal(v.inventory[0].quantity, 2);
    assert.equal(v.inventory[0].ledger, "Agnetify Test Sales");
    const dr = v.entries.filter((e: any) => e.type === "Dr").reduce((s: number, e: any) => s + e.amount, 0);
    const cr = v.entries.filter((e: any) => e.type === "Cr").reduce((s: number, e: any) => s + e.amount, 0);
    assert.equal(Math.round(dr * 100), Math.round(cr * 100));
    assert.equal(v.entries.find((e: any) => e.ledger === party).bill_allocations[0].name, "E2E-INV-" + RUN);
    const again = await call(rwHttp, "tally_create_voucher", { company: COMPANY, voucher_type: "Sales", date: "2026-10-01", entries: [{ ledger: party, type: "debit", amount: 400 }], inventory_entries: [{ item: "Agnetify Test Widget", quantity: 2, rate: 200 }], idempotency_key: "e2e-inv-" + RUN });
    assert.equal(again.data.duplicate, true, "idempotent over HTTP too");
    assert.equal(await stockQty(), stock0 - 2);
  });

  test("Purchase item invoice increases stock", async () => {
    const r = await call(rwHttp, "tally_create_voucher", {
      company: COMPANY,
      voucher_type: "Purchase",
      date: "2026-12-01",
      entries: [{ ledger: supplier, type: "credit", amount: 500 }],
      inventory_entries: [{ item: "Agnetify Test Widget", quantity: 5, rate: 100, godown: "Main Location" }],
      idempotency_key: "e2e-pur-" + RUN,
    });
    assert.equal(r.isError, false, JSON.stringify(r.data));
    created.push(r.data.master_id);
    assert.equal(await stockQty(), stock0 - 2 + 5);
  });

  test("bill-wise ageing returns the real pending bill in the 61-90 bucket, Agst Ref receipt reduces it", async () => {
    const a = await call(rw, "tally_get_bill_ageing", { company: COMPANY, party, as_of_date: "2026-12-31" });
    assert.equal(a.isError, false, JSON.stringify(a.data));
    const bill = a.data.receivable.bills.find((b: any) => b.bill_ref === "E2E-INV-" + RUN);
    assert.ok(bill, "pending bill listed: " + JSON.stringify(a.data.receivable));
    assert.equal(bill.party, party);
    assert.equal(bill.bill_date, "2026-10-01");
    assert.equal(bill.due_date, "2026-10-31", "credit_days 30 -> due date via BILLCREDITPERIOD JD");
    assert.equal(bill.overdue_days, 61);
    assert.equal(bill.bucket, "61-90");
    assert.equal(bill.pending_amount, 472);
    assert.equal(a.data.receivable.buckets["61-90"].amount, 472);

    const rc = await call(rw, "tally_create_voucher", {
      company: COMPANY,
      voucher_type: "Receipt",
      date: "2026-12-01",
      entries: [
        { ledger: "Cash", type: "debit", amount: 200 },
        { ledger: party, type: "credit", amount: 200, bill_allocations: [{ type: "Agst Ref", name: "E2E-INV-" + RUN }] },
      ],
      idempotency_key: "e2e-rcpt-" + RUN,
    });
    assert.equal(rc.isError, false, JSON.stringify(rc.data));
    created.push(rc.data.master_id);
    const b = await call(rwHttp, "tally_get_bill_ageing", { company: COMPANY, party, as_of_date: "2026-12-31" });
    assert.equal(b.data.receivable.bills.find((x: any) => x.bill_ref === "E2E-INV-" + RUN).pending_amount, 272);
  });

  test("GST summary picks up the item invoice tax breakup", async () => {
    const g = await call(rw, "tally_get_gst_summary", { company: COMPANY, from_date: "2026-10-01", to_date: "2026-10-01" });
    assert.equal(g.isError, false, JSON.stringify(g.data));
    assert.equal(g.data.outward.sales.taxable_value, 400);
    assert.equal(g.data.outward.cgst, 36);
    assert.equal(g.data.outward.sgst, 36);
    assert.ok(g.data.rate_wise.some((r: any) => r.rate === 18 && r.taxable_value === 400));
    assert.ok(g.data.parties_missing_gstin.some((p: any) => p.party === party), "party without GSTIN is flagged");
    const pl = await call(rw, "tally_get_financial_report", { company: COMPANY, report: "profit_and_loss", from_date: "2026-10-01", to_date: "2026-10-01" });
    assert.equal(pl.data.lines.find((l: any) => l.name === "Sales Accounts").amount, 400, "period P&L sees the October sale");
  });

  test("Contra, Credit Note and Debit Note vouchers; alter and cancel leave the books consistent", async () => {
    const tb0 = await tbTotals();
    const mk = async (voucher_type: string, entries: any[], k: string) => {
      const r = await call(rw, "tally_create_voucher", { company: COMPANY, voucher_type, date: "2026-12-01", entries, narration: "E2E " + voucher_type + " " + RUN, idempotency_key: k + "-" + RUN });
      assert.equal(r.isError, false, voucher_type + ": " + JSON.stringify(r.data));
      assert.ok(r.data.master_id > 0);
      created.push(r.data.master_id);
      const v = await voucher(r.data.master_id);
      assert.equal(v.voucher_type, voucher_type);
      return r.data.master_id as number;
    };
    const contra = await mk("Contra", [{ ledger: "Bench HDFC Bank", type: "debit", amount: 150 }, { ledger: "Cash", type: "credit", amount: 150 }], "e2e-contra");
    const cn = await mk("Credit Note", [{ ledger: "Agnetify Test Sales", type: "debit", amount: 50 }, { ledger: "Agnetify Test Customer", type: "credit", amount: 50 }], "e2e-cn");
    const dn = await mk("Debit Note", [{ ledger: supplier, type: "debit", amount: 60 }, { ledger: "Bench Purchase", type: "credit", amount: 60 }], "e2e-dn");
    assert.equal((await voucher(cn)).party, "Agnetify Test Customer", "Credit Note party defaults to the credited customer");

    const h = await call(rw, "tally_alter_voucher", { company: COMPANY, master_id: contra, narration: "E2E contra altered " + RUN });
    assert.equal(h.isError, false, JSON.stringify(h.data));
    assert.match(h.data.after.narration, /E2E contra altered/);
    assert.match(h.data.after.narration, /\[ref:e2e-contra-/, "idempotency tag preserved");
    assert.equal(h.data.after.entries.length, 2, "header alter keeps the ledger lines");
    const f = await call(rwHttp, "tally_alter_voucher", { company: COMPANY, master_id: cn, entries: [{ ledger: "Agnetify Test Sales", type: "debit", amount: 75 }, { ledger: "Agnetify Test Customer", type: "credit", amount: 75 }] });
    assert.equal(f.isError, false, JSON.stringify(f.data));
    assert.equal(f.data.after.amount, 75);

    for (const id of [contra, cn, dn]) {
      const dry = await call(rw, "tally_cancel_voucher", { company: COMPANY, master_id: id, dry_run: true });
      assert.equal(dry.data.would, "cancel");
      assert.equal((await voucher(id)).is_cancelled, undefined, "dry run does not cancel");
      const c = await call(rw, "tally_cancel_voucher", { company: COMPANY, master_id: id, reason: "e2e" });
      assert.equal(c.isError, false, JSON.stringify(c.data));
      assert.equal(c.data.cancelled, true);
      assert.equal(c.data.voucher.is_cancelled, true);
      const again = await call(rw, "tally_cancel_voucher", { company: COMPANY, master_id: id });
      assert.equal(again.data.already_cancelled, true);
    }
    assert.deepEqual(await tbTotals(), tb0, "trial balance identical after create+cancel");
    const listed = await call(rw, "tally_list_vouchers", { company: COMPANY, limit: 5000 });
    assert.ok(!listed.data.vouchers.some((v: any) => [contra, cn, dn].includes(v.master_id)), "cancelled vouchers hidden by default");
  });

  test("cancelling the item invoice + purchase restores stock and clears the pending bill", async () => {
    for (const id of created) {
      const v = await voucher(id);
      if (v && !v.is_cancelled) {
        const c = await call(rw, "tally_cancel_voucher", { company: COMPANY, master_id: id, reason: "e2e cleanup" });
        assert.equal(c.isError, false, JSON.stringify(c.data));
      }
    }
    assert.equal(await stockQty(), stock0, "stock back to where it started");
    const a = await call(rw, "tally_get_bill_ageing", { company: COMPANY, party, as_of_date: "2026-12-31" });
    assert.equal(a.data.receivable.bill_count, 0);
    const retry = await call(rw, "tally_create_voucher", { company: COMPANY, voucher_type: "Contra", date: "2026-12-01", entries: [{ ledger: "Bench HDFC Bank", type: "debit", amount: 1 }, { ledger: "Cash", type: "credit", amount: 1 }], idempotency_key: "e2e-contra-" + RUN, dry_run: true });
    assert.equal(retry.data.would, "create", "a cancelled voucher no longer blocks its idempotency key");
  });
});
