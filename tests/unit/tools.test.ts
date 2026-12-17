import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { TallyClient } from "../../src/tally-client.js";
import { createServer } from "../../src/tools.js";
import { fixture, mockTally, type MockTally } from "../helpers/mock-tally.js";
import { call } from "../helpers/mcp.js";

async function connect(allowWrites: boolean, m: MockTally = mockTally()) {
  const tally = new TallyClient({ url: "http://tally.test:9000", fetchImpl: m.fetch });
  const server = createServer(tally, { allowWrites });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "unit", version: "0" });
  await client.connect(b);
  return { client, m };
}

const voucher = {
  voucher_type: "Sales",
  date: "2026-12-01",
  entries: [
    { ledger: "agnetify test customer", type: "debit", amount: 100 },
    { ledger: "Agnetify Test Sales", type: "credit", amount: 100 },
  ],
  idempotency_key: "INV-UNIT-1",
};

test("exposes all 15 tools with correct read-only annotations", async () => {
  const { client } = await connect(false);
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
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
  ]);
  for (const t of tools) assert.equal(t.annotations?.readOnlyHint, !/^tally_(create|alter|cancel)_/.test(t.name), t.name);
});

test("read tools return parsed data from recorded fixtures", async () => {
  const { client } = await connect(false);
  const h = await call(client, "tally_health");
  assert.equal(h.data.reachable, true);
  assert.deepEqual(h.data.open_companies, ["Agnetify Test Co"]);

  const l = await call(client, "tally_list_ledgers", { group: "current assets", search: "agnetify" });
  assert.equal(l.isError, false);
  assert.ok(l.data.ledgers.some((x: any) => x.name === "Agnetify Test Customer" && x.closing_balance.type === "Dr"));

  const g = await call(client, "tally_get_ledger", { name: "AGNETIFY TEST CUSTOMER", voucher_limit: 2 });
  assert.equal(g.data.ledger.parent, "Sundry Debtors");
  assert.equal(g.data.recent_vouchers.length, 2);

  const v = await call(client, "tally_list_vouchers", { voucher_type: "sales", party: "customer" });
  assert.ok(v.data.vouchers.length >= 1);
  assert.ok(v.data.vouchers.every((x: any) => x.voucher_type === "Sales"));

  const s = await call(client, "tally_list_stock_items");
  assert.equal(s.data.stock_items[0].closing_value, 1500);

  const o = await call(client, "tally_get_outstanding");
  const sum = o.data.receivables.parties.reduce((a: number, p: any) => a + p.outstanding, 0);
  assert.equal(o.data.receivables.total_outstanding, Math.round(sum * 100) / 100);
  assert.ok(o.data.receivables.total_outstanding > 0);
});

test("unknown company / group / ledger give actionable errors", async () => {
  const { client } = await connect(false);
  const c = await call(client, "tally_list_ledgers", { company: "Acme Traders" });
  assert.equal(c.isError, true);
  assert.equal(c.data.error.code, "COMPANY_NOT_LOADED");
  const g = await call(client, "tally_list_ledgers", { group: "Sundry Debtorz" });
  assert.equal(g.data.error.code, "NOT_FOUND");
  const l = await call(client, "tally_get_ledger", { name: "Agnetify Customer" });
  assert.equal(l.data.error.code, "NOT_FOUND");
  assert.ok(l.data.error.details.similar_ledgers.includes("Agnetify Test Customer"));
});

test("read-only mode blocks writes and sends no import to Tally", async () => {
  const { client, m } = await connect(false);
  const a = await call(client, "tally_create_ledger", { name: "New Party", parent: "Sundry Debtors" });
  assert.equal(a.data.error.code, "WRITES_DISABLED");
  const b = await call(client, "tally_create_voucher", voucher);
  assert.equal(b.data.error.code, "WRITES_DISABLED");
  assert.equal(m.imports.length, 0);
});

test("dry_run previews (even in read-only mode) without importing", async () => {
  const { client, m } = await connect(false);
  const a = await call(client, "tally_create_ledger", { name: "New Party", parent: "sundry debtors", dry_run: true });
  assert.equal(a.isError, false);
  assert.equal(a.data.would, "create");
  assert.equal(a.data.ledger.parent, "Sundry Debtors");
  assert.match(a.data.xml, /<LEDGER NAME="New Party" ACTION="Create">/);
  const b = await call(client, "tally_create_voucher", { ...voucher, dry_run: true });
  assert.equal(b.data.would, "create");
  assert.equal(b.data.voucher.entries[0].ledger, "Agnetify Test Customer", "ledger names are canonicalised");
  assert.match(b.data.xml, /\[ref:INV-UNIT-1\]/);
  assert.equal(m.imports.length, 0);
});

test("create_ledger refuses to overwrite an existing ledger unless allow_alter", async () => {
  const { client, m } = await connect(true);
  const a = await call(client, "tally_create_ledger", { name: "agnetify test customer", parent: "Sundry Debtors" });
  assert.equal(a.isError, true);
  assert.equal(a.data.error.code, "CONFLICT");
  assert.equal(m.imports.length, 0);
  m.routes.push({ match: (b) => b.includes("Import Data"), respond: () => fixture("import-ledger-altered.xml") });
  const b = await call(client, "tally_create_ledger", { name: "agnetify test customer", parent: "Sundry Debtors", allow_alter: true });
  assert.equal(b.isError, false);
  assert.equal(b.data.action, "altered");
  assert.match(m.requests.at(-1)!, /<LEDGER NAME="Agnetify Test Customer" ACTION="Alter">/);
});

test("create_ledger creates and validates parent group", async () => {
  const { client, m } = await connect(true);
  const bad = await call(client, "tally_create_ledger", { name: "X", parent: "No Such Group" });
  assert.equal(bad.data.error.code, "NOT_FOUND");
  const ok = await call(client, "tally_create_ledger", { name: "R&D <Labs>", parent: "Sundry Creditors" });
  assert.equal(ok.data.success, true);
  assert.equal(ok.data.action, "created");
  assert.match(m.imports[0], /<LEDGER NAME="R&amp;D &lt;Labs&gt;" ACTION="Create">/);
});

test("create_voucher: success, idempotent duplicate detection, Tally LINEERROR surfaced", async () => {
  const m = mockTally({ importResponses: [fixture("import-voucher-lineerror.xml")] });
  const { client } = await connect(true, m);
  const fail = await call(client, "tally_create_voucher", { ...voucher, date: "2026-12-17" });
  assert.equal(fail.isError, true);
  assert.equal(fail.data.error.code, "IMPORT_FAILED");
  assert.match(fail.data.error.message, /Voucher date is missing/);
  assert.ok(fail.data.error.details.hints.some((h: string) => /Educational Mode/.test(h)));

  const ok = await call(client, "tally_create_voucher", voucher);
  assert.equal(ok.isError, false);
  assert.equal(ok.data.created, true);

  // Simulate Tally now containing the voucher with our ref tag.
  m.routes.push({
    match: (b) => b.includes("<ID>AgnVouchers</ID>"),
    respond: () => fixture("vouchers.xml").replace("Dummy sales voucher created via XML import for E2E test", "Retry test [ref:INV-UNIT-1]"),
  });
  const importsBefore = m.imports.length;
  const dup = await call(client, "tally_create_voucher", voucher);
  assert.equal(dup.isError, false);
  assert.equal(dup.data.created, false);
  assert.equal(dup.data.duplicate, true);
  assert.equal(dup.data.existing_voucher.voucher_type, "Sales");
  assert.equal(m.imports.length, importsBefore, "duplicate must not be imported");
});

test("create_voucher: unbalanced / unknown ledger are rejected before touching Tally", async () => {
  const { client, m } = await connect(true);
  const u = await call(client, "tally_create_voucher", { ...voucher, entries: [voucher.entries[0], { ...voucher.entries[1], amount: 99 }] });
  assert.equal(u.data.error.code, "VALIDATION");
  assert.match(u.data.error.message, /not balanced/);
  const n = await call(client, "tally_create_voucher", { ...voucher, entries: [voucher.entries[0], { ...voucher.entries[1], ledger: "Salez" }] });
  assert.equal(n.data.error.code, "NOT_FOUND");
  const d = await call(client, "tally_create_voucher", { ...voucher, date: "2026-02-30" });
  assert.equal(d.isError, true);
  assert.equal(m.imports.length, 0);
});
