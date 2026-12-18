import { test } from "node:test";
import assert from "node:assert/strict";
import { parseImportResponse, TallyClient } from "../../src/tally-client.js";
import { TallyError } from "../../src/errors.js";
import { fixture, mockTally } from "../helpers/mock-tally.js";

const company = "Agnetify Test Co";

test("import: CREATED=1 is success", () => {
  const r = parseImportResponse(fixture("import-ledger-created.xml"));
  assert.equal(r.ok, true);
  assert.equal(r.created, 1);
});

test("import: ALTERED=1 is reported (so silent overwrites are visible)", () => {
  const r = parseImportResponse(fixture("import-ledger-altered.xml"));
  assert.equal(r.altered, 1);
  assert.equal(r.created, 0);
});

test("import: ERRORS=0 with EXCEPTIONS=1 + LINEERROR is NOT success (live Educational Mode date rejection)", () => {
  const r = parseImportResponse(fixture("import-voucher-lineerror.xml"));
  assert.equal(r.errors, 0);
  assert.equal(r.exceptions, 1);
  assert.equal(r.ok, false);
  assert.match(r.lineErrors[0], /Voucher date is missing for: 'Receipt'/);
});

test("import: missing ledger LINEERROR is NOT success", () => {
  const r = parseImportResponse(fixture("import-voucher-missing-ledger.xml"));
  assert.equal(r.ok, false);
  assert.match(r.lineErrors[0], /does not exist/);
});

test("import: LINEERROR alone (no counters) is NOT success; nothing created is NOT success", () => {
  assert.equal(parseImportResponse("<RESPONSE><LINEERROR>boom</LINEERROR><ERRORS>0</ERRORS></RESPONSE>").ok, false);
  assert.equal(parseImportResponse("<RESPONSE><CREATED>0</CREATED><ERRORS>0</ERRORS><EXCEPTIONS>0</EXCEPTIONS></RESPONSE>").ok, false);
});

test("import: unexpected 'Unknown Request' response throws", () => {
  assert.throws(() => parseImportResponse(fixture("unknown-request.xml")), TallyError);
});

test("parses recorded companies / ledgers / vouchers / stock items", async () => {
  const m = mockTally();
  const c = new TallyClient({ url: "http://tally.test:9000", fetchImpl: m.fetch });
  const companies = await c.listCompanies();
  assert.deepEqual(companies.map((x) => x.name), [company]);
  assert.equal(companies[0].starting_from, "2026-04-01");

  const ledgers = await c.listLedgers(company, true);
  const cust = ledgers.find((l) => l.name === "Agnetify Test Customer");
  assert.ok(cust);
  assert.equal(cust.parent, "Sundry Debtors");
  const pl = ledgers.find((l) => l.name === "Profit & Loss A/c");
  assert.equal(pl?.parent, "Primary", "&#4; control char reference must be stripped");

  const groups = await c.listGroups(company);
  assert.ok(groups.find((g) => g.name === "Sundry Debtors" && g.parent === "Current Assets"));

  const vouchers = await c.listVouchers({ company });
  assert.ok(vouchers.length >= 3);
  const sale = vouchers.find((v) => v.voucher_type === "Sales");
  assert.ok(sale);
  assert.equal(sale.date, "2026-12-01");
  const sum = sale.entries.reduce((s, e) => s + e.amount, 0);
  assert.equal(Math.round(sum * 100), 0, "voucher entries must balance");

  const items = await c.listStockItems(company);
  assert.equal(items[0].name, "Agnetify Test Widget");
  assert.equal(items[0].base_unit, "Nos");
  assert.equal(items[0].closing_quantity, 10);
  assert.equal(items[0].closing_value, -1500);
});

test("voucher date filter is sent as a TDL filter and applied client-side", async () => {
  const m = mockTally();
  const c = new TallyClient({ url: "http://tally.test:9000", fetchImpl: m.fetch });
  const v = await c.listVouchers({ company, fromIso: "2026-12-02", toIso: "2026-12-31" });
  assert.equal(v.length, 0);
  const req = m.requests.at(-1)!;
  assert.match(req, /\$Date &gt;= \$\$Date:&quot;2-Dec-2026&quot;/);
  assert.match(req, /\$Date &lt;= \$\$Date:&quot;31-Dec-2026&quot;/);
});

test("company names are XML-escaped in requests", async () => {
  const m = mockTally();
  const c = new TallyClient({ url: "http://tally.test:9000", fetchImpl: m.fetch });
  await c.listLedgers("A&B </SVCURRENTCOMPANY><X>");
  assert.match(m.requests.at(-1)!, /<SVCURRENTCOMPANY>A&amp;B &lt;\/SVCURRENTCOMPANY&gt;&lt;X&gt;<\/SVCURRENTCOMPANY>/);
});

test("resolveCompany: unknown company gives an actionable COMPANY_NOT_LOADED error", async () => {
  const m = mockTally();
  const c = new TallyClient({ url: "http://tally.test:9000", fetchImpl: m.fetch });
  assert.equal(await c.resolveCompany("agnetify test co"), company);
  assert.equal(await c.resolveCompany(), company, "single open company is used by default");
  await assert.rejects(c.resolveCompany("Acme Traders"), (e: any) => {
    assert.equal(e.code, "COMPANY_NOT_LOADED");
    assert.match(e.message, /'Acme Traders' is not open/);
    assert.match(e.message, /Agnetify Test Co/);
    return true;
  });
});

test("Tally not running: connection refused gives setup instructions", async () => {
  const c = new TallyClient({ url: "http://127.0.0.1:1", timeoutMs: 2000 });
  await assert.rejects(c.listCompanies(), (e: any) => {
    assert.equal(e.code, "TALLY_UNREACHABLE");
    assert.match(e.message, /Cannot connect to TallyPrime at http:\/\/127\.0\.0\.1:1/);
    assert.match(e.message, /Port' to 9000/);
    return true;
  });
});

test("timeout gives a clear TALLY_TIMEOUT error", async () => {
  const hang = ((_u: any, init: any) =>
    new Promise((_r, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))))) as typeof fetch;
  const c = new TallyClient({ url: "http://tally.test", timeoutMs: 50, fetchImpl: hang });
  await assert.rejects(c.listCompanies(), (e: any) => e.code === "TALLY_TIMEOUT");
});

test("UTF-16LE responses from Tally are decoded", async () => {
  const m = mockTally();
  m.routes.push({
    match: (b) => b.includes("AgnCompanies"),
    respond: () => {
      const s = fixture("companies.xml");
      const out = new Uint8Array(2 + s.length * 2);
      out.set([0xff, 0xfe]);
      for (let i = 0; i < s.length; i++) {
        out[2 + i * 2] = s.charCodeAt(i) & 0xff;
        out[3 + i * 2] = s.charCodeAt(i) >> 8;
      }
      return out;
    },
    contentType: "text/xml; charset=utf-16",
  });
  const c = new TallyClient({ url: "http://tally.test", fetchImpl: m.fetch });
  assert.equal((await c.listCompanies())[0].name, company);
});

test("export errors (Unknown Request) surface as TALLY_BAD_RESPONSE", async () => {
  const m = mockTally();
  m.routes.push({ match: () => true, respond: () => fixture("unknown-request.xml") });
  const c = new TallyClient({ url: "http://tally.test", fetchImpl: m.fetch });
  await assert.rejects(c.listCompanies(), (e: any) => e.code === "TALLY_BAD_RESPONSE" && /Unknown Request/.test(e.message));
});

test("requests are serialized (Tally's gateway is single-threaded)", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const m = mockTally();
  const slow = (async (u: any, init: any) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 10));
    inFlight--;
    return m.fetch(u, init);
  }) as typeof fetch;
  const c = new TallyClient({ url: "http://tally.test", fetchImpl: slow });
  await Promise.all([c.listCompanies(), c.listLedgers(company), c.listStockItems(company)]);
  assert.equal(maxInFlight, 1);
});

test("serial request queue preserves strict FIFO order and recovers cleanly after errors", async () => {
  const started: number[] = [];
  const finished: number[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let callNum = 0;

  const customFetch = (async (_u: any, init: any) => {
    const id = ++callNum;
    started.push(id);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, id === 1 ? 15 : 5));
    inFlight--;
    finished.push(id);
    if (id === 2) {
      throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" });
    }
    if (id === 4) {
      return new Response("Internal Error", { status: 500 });
    }
    const body = init?.method === "GET" ? "<RESPONSE>TallyPrime Server is Running</RESPONSE>" : "<RESPONSE>OK-" + id + "</RESPONSE>";
    return new Response(body, { status: 200, headers: { "content-type": "text/xml; charset=utf-8" } });
  }) as typeof fetch;

  const c = new TallyClient({ url: "http://tally.test", fetchImpl: customFetch });
  const p1 = c.post("<A/>");
  const p2 = c.post("<B/>");
  const p3 = c.ping();
  const p4 = c.post("<D/>");
  const p5 = c.post("<E/>");
  assert.equal(c.pendingRequests, 5);

  const results = await Promise.allSettled([p1, p2, p3, p4, p5]);
  assert.equal(c.pendingRequests, 0);
  assert.equal(maxInFlight, 1);
  assert.deepEqual(started, [1, 2, 3, 4, 5]);
  assert.deepEqual(finished, [1, 2, 3, 4, 5]);

  assert.equal(results[0].status, "fulfilled");
  assert.equal((results[0] as PromiseFulfilledResult<string>).value, "<RESPONSE>OK-1</RESPONSE>");
  assert.equal(results[1].status, "rejected");
  assert.equal((results[1] as PromiseRejectedResult).reason.code, "TALLY_UNREACHABLE");
  assert.equal(results[2].status, "fulfilled");
  assert.equal((results[2] as PromiseFulfilledResult<any>).value.reachable, true);
  assert.equal(results[3].status, "rejected");
  assert.equal((results[3] as PromiseRejectedResult).reason.code, "TALLY_HTTP_ERROR");
  assert.equal(results[4].status, "fulfilled");
  assert.equal((results[4] as PromiseFulfilledResult<string>).value, "<RESPONSE>OK-5</RESPONSE>");
});
