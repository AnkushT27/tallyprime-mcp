/**
 * LIVE end-to-end tests against a running TallyPrime instance (default http://localhost:9000,
 * company "Agnetify Test Co"). Exercises the built server (lib/index.js) through real MCP clients
 * over BOTH stdio and Streamable HTTP.
 *
 *   TALLY_URL=http://localhost:9000 E2E_COMPANY="Agnetify Test Co" npm run test:e2e
 *
 * NOTE: creates uniquely-named test ledgers and vouchers dated 2026-12-01 (valid in
 * TallyPrime Educational Mode). Point it at a sandbox company, never at real books.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { call } from "../helpers/mcp.js";

const TALLY_URL = process.env.TALLY_URL ?? "http://localhost:9000";
const COMPANY = process.env.E2E_COMPANY ?? "Agnetify Test Co";
const ENTRY = fileURLToPath(new URL("../../lib/index.js", import.meta.url));
const RUN = Date.now().toString(36).toUpperCase();
const TOKEN = "e2e-token-" + RUN;
const ALL_TOOLS = [
  "tally_create_ledger",
  "tally_create_voucher",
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
  const none = await call(client, "tally_list_vouchers", { company: COMPANY, from_date: "2026-12-02", to_date: "2026-12-30" });
  assert.equal(none.data.total_matched, 0, "date filter excludes 1 Dec vouchers");

  const s = await call(client, "tally_list_stock_items", { company: COMPANY });
  assert.equal(s.isError, false);
  const w = s.data.stock_items.find((x: any) => x.name === "Agnetify Test Widget");
  assert.ok(w, label + ": stock item");
  assert.equal(w.base_unit, "Nos");
  assert.equal(w.closing_quantity, 10);
  assert.equal(w.closing_value, 1500);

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
