import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import {
  buildLedgerMessage,
  buildVoucherCancelMessage,
  buildVoucherHeaderAlterMessage,
  buildVoucherMessage,
  defaultParty,
  validateVoucher,
  VOUCHER_TYPES,
} from "../../src/builders.js";
import {
  ageBills,
  bucketFor,
  buildBalanceSheet,
  buildGstSummary,
  buildProfitAndLoss,
  buildTrialBalance,
  financialYearOf,
  parseBillsReport,
  parseReportRows,
  taxHeadOf,
} from "../../src/reports.js";
import { parseGroups, parseLedgers, parseVouchers, TallyClient, type Voucher } from "../../src/tally-client.js";
import { createServer } from "../../src/tools.js";
import { addDays, daysBetween, isoToTallyJd, parseOrderedXml, parseTallyReportDate, parseTallyXml } from "../../src/xml.js";
import { fixture, mockTally, type MockTally } from "../helpers/mock-tally.js";
import { call } from "../helpers/mcp.js";

const groups = parseGroups(parseTallyXml(fixture("groups.xml")));
const ledgers = parseLedgers(parseTallyXml(fixture("ledgers-detailed.xml")));

/* ---------------- xml helpers ---------------- */

test("report date + Tally day-number helpers", () => {
  assert.equal(parseTallyReportDate("1-Oct-26"), "2026-10-01");
  assert.equal(parseTallyReportDate("31-Oct-2026"), "2026-10-31");
  assert.equal(parseTallyReportDate("20261201"), "2026-12-01");
  assert.equal(parseTallyReportDate("31-Feb-26"), null);
  assert.equal(parseTallyReportDate(""), null);
  assert.equal(isoToTallyJd("2026-10-31"), 46325, "verified live: JD 46325 = 31-Oct-2026");
  assert.equal(daysBetween("2026-10-31", "2026-12-31"), 61);
  assert.equal(addDays("2026-10-01", 30), "2026-10-31");
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
});

test("parseOrderedXml preserves sibling order", () => {
  const n = parseOrderedXml("<ENVELOPE><A>1</A><B>2</B><A>3</A></ENVELOPE>");
  assert.deepEqual(n[0].children.map((c) => c.tag + c.text), ["A1", "B2", "A3"]);
});

/* ---------------- financial reports ---------------- */

test("Trial Balance: parses flat DSPACCNAME/DSPACCINFO pairs and totals", () => {
  const rows = parseReportRows(fixture("trial-balance.xml"));
  assert.deepEqual(rows.map((r) => r.name), ["Current Liabilities", "Current Assets", "Sales Accounts", "Purchase Accounts"]);
  const tb = buildTrialBalance(rows, groups, ledgers);
  assert.deepEqual(tb.totals, { debit: 13929, credit: 12429, difference: 1500, balanced: false });
  assert.match(tb.notes[0], /opening balances/);
  assert.ok(tb.lines.every((l) => l.level === 0 && l.kind === "group"));
});

test("Trial Balance exploded: nests sub-groups/ledgers, totals from top-level export", () => {
  const top = parseReportRows(fixture("trial-balance.xml"));
  const rows = parseReportRows(fixture("trial-balance-exploded.xml"));
  const tb = buildTrialBalance(rows, groups, ledgers, top);
  const byName = Object.fromEntries(tb.lines.map((l) => [l.name, l]));
  assert.equal(byName["Current Assets"].level, 0);
  assert.equal(byName["Sundry Debtors"].level, 1);
  assert.equal(byName["Opening Stock"].level, 1, "non-group rows nest under the current group");
  assert.equal(byName["Agnetify Test Sales"].kind, "ledger");
  assert.equal(byName["Agnetify Test Sales"].level, 1);
  assert.equal(tb.totals.debit, 13929, "no double counting of exploded rows");
});

test("Profit & Loss: sections vs breakdown lines, net profit", () => {
  const pl = buildProfitAndLoss(parseReportRows(fixture("profit-and-loss.xml")), groups, ledgers);
  assert.deepEqual(pl.totals, { income: 7249, expenses: 5000, net_profit: 2249, result: "profit" });
  const cos = pl.lines.find((l) => l.name === "Cost of Sales")!;
  assert.equal(cos.level, 0);
  assert.equal(cos.side, "expense");
  const closing = pl.lines.find((l) => /Closing Stock/.test(l.name))!;
  assert.equal(closing.level, 1);
  assert.equal(closing.side, null);
  const ex = buildProfitAndLoss(parseReportRows(fixture("profit-and-loss-exploded.xml")), groups, ledgers, parseReportRows(fixture("profit-and-loss.xml")));
  assert.ok(ex.lines.some((l) => l.name === "Agnetify Test Sales" && l.kind === "ledger"));
  assert.equal(ex.totals.net_profit, 2249);
});

test("Balance Sheet: liabilities vs assets with difference note", () => {
  const bs = buildBalanceSheet(parseReportRows(fixture("balance-sheet.xml")), groups, ledgers);
  assert.equal(bs.totals.liabilities, 7429);
  assert.equal(bs.totals.assets, 8929);
  assert.equal(bs.totals.balanced, false);
  assert.equal(bs.lines.find((l) => l.name === "Profit & Loss A/c")?.side, "liabilities");
  assert.equal(bs.lines.find((l) => l.name === "Current Assets")?.side, "assets");
});

/* ---------------- bills & ageing ---------------- */

test("Bills Receivable report parses bill ref, party, dates, pending amount", () => {
  const bills = parseBillsReport(fixture("bills-receivable.xml"));
  assert.equal(bills.length, 6);
  const h = bills.find((b) => b.bill_ref === "PBH")!;
  assert.deepEqual(h, { bill_ref: "PBH", party: "Probe BW Customer", bill_date: "2026-10-01", due_date: "2026-10-31", pending_amount: 400, pending_type: "Dr", tally_overdue_days: 32 });
  assert.deepEqual(parseBillsReport(fixture("bills-payable-empty.xml")), []);
});

test("ageing buckets and per-party summary", () => {
  assert.equal(bucketFor(0), "not_due");
  assert.equal(bucketFor(1), "1-30");
  assert.equal(bucketFor(30), "1-30");
  assert.equal(bucketFor(31), "31-60");
  assert.equal(bucketFor(61), "61-90");
  assert.equal(bucketFor(91), "90+");
  const aged = ageBills(parseBillsReport(fixture("bills-receivable.xml")), "2026-12-31", "receivable");
  assert.equal(aged.buckets["61-90"].count, 1, "PBH due 31-Oct is 61 days overdue");
  assert.equal(aged.buckets["90+"].count, 5, "bills due 1-Oct are 91 days overdue");
  assert.equal(aged.total_outstanding, 2472);
  assert.equal(aged.parties.length, 1);
  assert.equal(aged.parties[0].oldest_overdue_days, 91);
  const early = ageBills(parseBillsReport(fixture("bills-receivable.xml")), "2026-10-15", "receivable");
  assert.equal(early.rows.find((r) => r.bill_ref === "PBH")!.bucket, "not_due");
});

/* ---------------- setup helpers ---------------- */

test("tax head classification and financial year", () => {
  const l = (name: string, head = "") => ({ name, parent: "Duties & Taxes", opening_balance: 0, closing_balance: 0, gst_duty_head: head });
  assert.equal(taxHeadOf(l("Output CGST 9%")), "CGST");
  assert.equal(taxHeadOf(l("Output Tax", "Central Tax")), "CGST");
  assert.equal(taxHeadOf(l("UTGST Payable")), "SGST");
  assert.equal(taxHeadOf(l("IGST @18")), "IGST");
  assert.equal(taxHeadOf(l("TDS on Contracts")), "TDS");
  assert.equal(taxHeadOf(l("Professional Tax")), "OTHER");
  assert.deepEqual(financialYearOf("2026-04-01", "2026-12-17"), { from: "2026-04-01", to: "2027-03-31" });
  assert.deepEqual(financialYearOf("2026-04-01", "2027-02-01"), { from: "2026-04-01", to: "2027-03-31" });
  assert.deepEqual(financialYearOf("2025-04-01", "2026-03-31"), { from: "2025-04-01", to: "2026-03-31" });
});

test("GST summary: totals, rate-wise, credit notes netting and issues", () => {
  const V = (o: Partial<Voucher> & { entries: Voucher["entries"] }): Voucher => ({
    date: "2026-12-01", voucher_type: "Sales", voucher_number: "1", party: "", narration: "", master_id: 1, guid: null, is_cancelled: false, inventory: [], ...o,
  });
  const vouchers: Voucher[] = [
    V({ voucher_number: "S1", party: "Bench Customer Alpha", entries: [{ ledger: "Bench Customer Alpha", amount: -1180 }, { ledger: "Agnetify Test Sales", amount: 1000 }, { ledger: "Bench CGST 9%", amount: 90 }, { ledger: "Bench SGST 9%", amount: 90 }] }),
    V({ voucher_number: "S2", party: "Agnetify Test Customer", entries: [{ ledger: "Agnetify Test Customer", amount: -500 }, { ledger: "Agnetify Test Sales", amount: 500 }] }),
    V({ voucher_number: "S3", party: "Agnetify Test Customer", entries: [{ ledger: "Agnetify Test Customer", amount: -1190 }, { ledger: "Agnetify Test Sales", amount: 1000 }, { ledger: "Bench CGST 9%", amount: 100 }, { ledger: "Bench SGST 9%", amount: 90 }] }),
    V({ voucher_number: "CN1", voucher_type: "Credit Note", party: "Bench Customer Alpha", entries: [{ ledger: "Agnetify Test Sales", amount: -100 }, { ledger: "Bench CGST 9%", amount: -9 }, { ledger: "Bench SGST 9%", amount: -9 }, { ledger: "Bench Customer Alpha", amount: 118 }] }),
    V({ voucher_number: "P1", voucher_type: "Purchase", party: "Bench Supplier Beta", entries: [{ ledger: "Bench Purchase", amount: -2000 }, { ledger: "Bench CGST 9%", amount: -180 }, { ledger: "Bench SGST 9%", amount: -180 }, { ledger: "Bench Supplier Beta", amount: 2360 }] }),
    V({ voucher_number: "X", is_cancelled: true, party: "Bench Customer Alpha", entries: [{ ledger: "Agnetify Test Sales", amount: 99999 }] }),
  ];
  const s = buildGstSummary({ vouchers, groups, ledgers, voucherTypes: [{ name: "Sales", parent: "Sales" }, { name: "Credit Note", parent: "Credit Note" }, { name: "Purchase", parent: "Purchase" }] });
  assert.equal(s.outward.sales.voucher_count, 3, "cancelled voucher ignored");
  assert.equal(s.outward.sales.taxable_value, 2500);
  assert.equal(s.outward.taxable_value, 2400, "credit notes net off");
  assert.equal(s.outward.cgst, 181);
  assert.equal(s.inward_itc.cgst, 180);
  assert.equal(s.net_tax_payable.cgst, 1);
  assert.equal(s.outward.sales.b2b_count, 1, "Bench Customer Alpha has a valid GSTIN");
  assert.ok(s.parties_missing_gstin.some((p) => p.party === "Agnetify Test Customer"));
  assert.ok(s.issues.some((i) => i.voucher_number === "S2" && /No GST tax ledger/.test(i.issue)));
  assert.ok(s.issues.some((i) => i.voucher_number === "S3" && /CGST .* SGST .* differ/.test(i.issue)));
  assert.ok(s.rate_wise.some((r) => r.direction === "outward" && r.rate === 18 && r.taxable_value === 1900));
  assert.equal(s.readiness.status, "needs_review");
});

/* ---------------- builders ---------------- */

test("voucher types include Contra, Credit Note, Debit Note with correct default party", () => {
  for (const t of ["Contra", "Credit Note", "Debit Note"]) assert.ok((VOUCHER_TYPES as readonly string[]).includes(t));
  const e = [{ ledger: "A", type: "debit" as const, amount: 1 }, { ledger: "B", type: "credit" as const, amount: 1 }];
  assert.equal(defaultParty({ voucher_type: "Credit Note", entries: e }), "B");
  assert.equal(defaultParty({ voucher_type: "Debit Note", entries: e }), "A");
  assert.equal(defaultParty({ voucher_type: "Contra", entries: e }), undefined);
  const xml = buildVoucherMessage({ voucher_type: "Contra", date: "2026-12-01", entries: [{ ledger: "Bank", type: "debit", amount: 100 }, { ledger: "Cash", type: "credit", amount: 100 }] });
  assert.match(xml, /VCHTYPE="Contra"/);
  assert.match(xml, /<ALLLEDGERENTRIES.LIST><LEDGERNAME>Bank<\/LEDGERNAME><ISDEEMEDPOSITIVE>Yes<\/ISDEEMEDPOSITIVE><AMOUNT>-100<\/AMOUNT>/);
});

const invoice = {
  voucher_type: "Sales" as const,
  date: "2026-12-01",
  entries: [
    { ledger: "Probe BW Customer", type: "debit" as const, amount: 472, bill_allocations: [{ type: "New Ref" as const, name: "INV-1", credit_days: 30 }] },
    { ledger: "Bench CGST 9%", type: "credit" as const, amount: 36 },
    { ledger: "Bench SGST 9%", type: "credit" as const, amount: 36 },
  ],
  inventory_entries: [{ item: "Agnetify Test Widget", quantity: 2, rate: 200, unit: "Nos", ledger: "Agnetify Test Sales", hsn_code: "8471", gst_rate: 18 }],
};

test("item invoice XML: LEDGERENTRIES + ALLINVENTORYENTRIES, ISINVOICE, qty/rate/allocations, bill JD", () => {
  const xml = buildVoucherMessage(invoice);
  assert.match(xml, /OBJVIEW="Invoice Voucher View"/);
  assert.match(xml, /<ISINVOICE>Yes<\/ISINVOICE>/);
  assert.doesNotMatch(xml, /ALLLEDGERENTRIES/, "invoice view must use LEDGERENTRIES.LIST (ALLLEDGERENTRIES is rejected live)");
  assert.match(xml, /<LEDGERENTRIES.LIST><LEDGERNAME>Probe BW Customer<\/LEDGERNAME><ISDEEMEDPOSITIVE>Yes<\/ISDEEMEDPOSITIVE><ISPARTYLEDGER>Yes<\/ISPARTYLEDGER><AMOUNT>-472<\/AMOUNT>/);
  assert.match(xml, /<BILLALLOCATIONS.LIST><NAME>INV-1<\/NAME><BILLTYPE>New Ref<\/BILLTYPE><BILLCREDITPERIOD JD="46386" P="30 Days">30 Days<\/BILLCREDITPERIOD><AMOUNT>-472<\/AMOUNT>/);
  assert.match(xml, /<STOCKITEMNAME>Agnetify Test Widget<\/STOCKITEMNAME><ISDEEMEDPOSITIVE>No<\/ISDEEMEDPOSITIVE><GSTHSNNAME>8471<\/GSTHSNNAME><RATE>200\/Nos<\/RATE><AMOUNT>400<\/AMOUNT><ACTUALQTY> 2 Nos<\/ACTUALQTY><BILLEDQTY> 2 Nos<\/BILLEDQTY>/);
  assert.match(xml, /<ACCOUNTINGALLOCATIONS.LIST><LEDGERNAME>Agnetify Test Sales<\/LEDGERNAME><ISDEEMEDPOSITIVE>No<\/ISDEEMEDPOSITIVE><AMOUNT>400<\/AMOUNT>/);
  assert.equal(validateVoucher(invoice).total, 472);
});

test("purchase item invoice: stock comes in (ISDEEMEDPOSITIVE Yes, negative amount) + godown/batch", () => {
  const xml = buildVoucherMessage({
    voucher_type: "Purchase",
    date: "2026-12-01",
    entries: [{ ledger: "Supplier", type: "credit", amount: 500 }],
    inventory_entries: [{ item: "W", quantity: 5, rate: 100, unit: "Nos", ledger: "Purchase", godown: "Main Location" }],
  });
  assert.match(xml, /<ISDEEMEDPOSITIVE>Yes<\/ISDEEMEDPOSITIVE><RATE>100\/Nos<\/RATE><AMOUNT>-500<\/AMOUNT><ACTUALQTY> 5 Nos/);
  assert.match(xml, /<BATCHALLOCATIONS.LIST><GODOWNNAME>Main Location<\/GODOWNNAME><BATCHNAME>Primary Batch<\/BATCHNAME><AMOUNT>-500<\/AMOUNT>/);
});

test("inventory + bill validation errors", () => {
  assert.throws(() => validateVoucher({ ...invoice, entries: [{ ...invoice.entries[0], amount: 400, bill_allocations: undefined }, invoice.entries[1], invoice.entries[2]] }), /not balanced.*Item line amounts count as credit/);
  assert.throws(() => validateVoucher({ ...invoice, voucher_type: "Journal" }), /inventory_entries are only supported/);
  assert.throws(() => validateVoucher({ ...invoice, inventory_entries: [{ item: "W", quantity: 2 }] }), /pass rate or amount/);
  assert.throws(() => validateVoucher({ ...invoice, inventory_entries: [{ item: "W", quantity: 2, rate: 200, amount: 300 }] }), /quantity x rate/);
  const bad = (bills: any) => validateVoucher({ ...invoice, entries: [{ ...invoice.entries[0], bill_allocations: bills }, invoice.entries[1], invoice.entries[2]] });
  assert.throws(() => bad([{ type: "New Ref", name: "A", amount: 100 }]), /must equal the entry amount/);
  assert.throws(() => bad([{ type: "Agst Ref" }]), /name must not be empty/);
  assert.throws(() => bad([{ type: "Agst Ref", name: "A", credit_days: 5 }]), /only apply to 'New Ref'/);
  assert.throws(() => bad([{ type: "New Ref", name: "A", due_date: "2026-11-01" }]), /on or after the voucher date/);
  const ok2 = bad([{ type: "New Ref", name: "A", amount: 272 }, { type: "On Account", amount: 200 }]);
  assert.equal(ok2.entries[0].bill_allocations!.length, 2);
});

test("alter / cancel builders target the voucher by MasterID", () => {
  const t = { masterId: 42, existingDate: "2026-12-01", existingType: "Credit Note" };
  assert.equal(
    buildVoucherCancelMessage(t, "x [cancelled]"),
    '<VOUCHER DATE="20261201" TAGNAME="MasterID" TAGVALUE="42" VCHTYPE="Credit Note" ACTION="Cancel"><NARRATION>x [cancelled]</NARRATION></VOUCHER>',
  );
  assert.equal(
    buildVoucherHeaderAlterMessage(t, { narration: "R&D" }),
    '<VOUCHER DATE="20261201" TAGNAME="MasterID" TAGVALUE="42" VCHTYPE="Credit Note" ACTION="Alter"><NARRATION>R&amp;D</NARRATION></VOUCHER>',
  );
  const full = buildVoucherMessage({ voucher_type: "Credit Note", date: "2026-12-02", entries: [{ ledger: "S", type: "debit", amount: 5 }, { ledger: "C", type: "credit", amount: 5 }] }, t);
  assert.match(full, /^<VOUCHER DATE="20261201" TAGNAME="MasterID" TAGVALUE="42" VCHTYPE="Credit Note" ACTION="Alter"/);
  assert.match(full, /<DATE>20261202<\/DATE>/);
});

test("ledger alter message omits fields that are not given (never resets bill-wise)", () => {
  const xml = buildLedgerMessage({ name: "X", parent: "Sundry Debtors", email: "a@b.in" }, "Alter");
  assert.doesNotMatch(xml, /ISBILLWISEON/);
  assert.match(xml, /<EMAIL>a@b.in<\/EMAIL>/);
  assert.match(buildLedgerMessage({ name: "X", parent: "Sundry Debtors" }, "Create"), /<ISBILLWISEON>No<\/ISBILLWISEON>/);
});

/* ---------------- voucher parsing ---------------- */

test("parseVouchers: invoice inventory lines, bill allocations, prefers ALLLEDGERENTRIES", () => {
  const [v] = parseVouchers(parseTallyXml(fixture("voucher-invoice.xml")));
  assert.equal(v.voucher_type, "Sales");
  assert.equal(v.inventory.length, 1);
  assert.deepEqual({ ...v.inventory[0] }, { item: "Agnetify Test Widget", quantity: 2, unit: "Nos", rate: "200.00/Nos", amount: 400, ledger: "Agnetify Test Sales", godown: "Main Location" });
  const total = v.entries.reduce((s, e) => s + e.amount, 0);
  assert.equal(Math.round(total * 100), 0, "entries balance (no LEDGERENTRIES duplication)");
  assert.deepEqual(v.entries.find((e) => e.ledger === "Probe BW Customer")!.bill_allocations, [{ name: "PB1", bill_type: "New Ref", amount: -400 }]);
  const [c] = parseVouchers(parseTallyXml(fixture("voucher-invoice-cancelled.xml")));
  assert.equal(c.is_cancelled, true);
});

/* ---------------- tools over a mocked Tally ---------------- */

function v2Mock(): MockTally {
  const m = mockTally();
  const route = (re: RegExp, file: string) => m.routes.push({ match: (b) => re.test(b) && !b.includes("Import Data"), respond: () => fixture(file) });
  route(/<ID>Trial Balance<\/ID>.*EXPLODEFLAG/s, "trial-balance-exploded.xml");
  route(/<ID>Trial Balance<\/ID>/, "trial-balance.xml");
  route(/<ID>Profit and Loss<\/ID>.*EXPLODEFLAG/s, "profit-and-loss-exploded.xml");
  route(/<ID>Profit and Loss<\/ID>/, "profit-and-loss.xml");
  route(/<ID>Balance Sheet<\/ID>/, "balance-sheet.xml");
  route(/<ID>Bills Receivable<\/ID>/, "bills-receivable.xml");
  route(/<ID>Bills Payable<\/ID>/, "bills-payable-empty.xml");
  route(/<ID>AgnLedgers<\/ID>/, "ledgers-detailed.xml");
  route(/<ID>AgnUnits<\/ID>/, "units.xml");
  route(/<ID>AgnGodowns<\/ID>/, "godowns.xml");
  route(/<ID>AgnVoucherTypes<\/ID>/, "voucher-types.xml");
  route(/<ID>AgnVoucher1<\/ID>/, "vouchers.xml");
  return m;
}

async function connect(allowWrites: boolean, m: MockTally = v2Mock()) {
  const tally = new TallyClient({ url: "http://tally.test:9000", fetchImpl: m.fetch });
  const server = createServer(tally, { allowWrites });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "unit", version: "0" });
  await client.connect(b);
  return { client, m };
}

test("tally_get_financial_report returns structured TB / P&L / BS", async () => {
  const { client } = await connect(false);
  const tb = await call(client, "tally_get_financial_report", { report: "trial_balance", detailed: true });
  assert.equal(tb.isError, false, JSON.stringify(tb.data));
  assert.equal(tb.data.report, "Trial Balance");
  assert.equal(tb.data.totals.debit, 13929);
  assert.ok(tb.data.lines.some((l: any) => l.name === "Sundry Debtors" && l.level === 1));
  const pl = await call(client, "tally_get_financial_report", { report: "profit_and_loss", from_date: "2026-04-01", to_date: "2026-11-30" });
  assert.equal(pl.data.totals.net_profit, 2249);
  assert.match(pl.data.educational_mode_note, /1st, 2nd or 31st/);
  const bs = await call(client, "tally_get_financial_report", { report: "balance_sheet" });
  assert.equal(bs.data.totals.assets, 8929);
  const bad = await call(client, "tally_get_financial_report", { report: "trial_balance", from_date: "2026-12-02", to_date: "2026-12-01" });
  assert.equal(bad.data.error.code, "VALIDATION");
});

test("tally_get_bill_ageing ages pending bills into buckets", async () => {
  const { client, m } = await connect(false);
  const r = await call(client, "tally_get_bill_ageing", { side: "both", as_of_date: "2026-12-31", min_overdue_days: 70 });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  assert.equal(r.data.receivable.bill_count, 6);
  assert.equal(r.data.receivable.buckets["61-90"].amount, 400);
  assert.equal(r.data.receivable.returned, 5, "min_overdue_days filters the bill list");
  assert.equal(r.data.payable.bill_count, 0);
  assert.ok(m.requests.some((b) => b.includes("<SVTODATE>20261231</SVTODATE>")));
});

test("tally_discover_setup / tally_get_gst_summary over fixtures", async () => {
  const { client } = await connect(false);
  const d = await call(client, "tally_discover_setup");
  assert.equal(d.isError, false, JSON.stringify(d.data));
  assert.equal(d.data.company.name, "Agnetify Test Co");
  assert.deepEqual(d.data.ledgers.cash, ["Cash"]);
  assert.deepEqual(d.data.tax_ledgers.CGST, ["Bench CGST 9%"]);
  assert.deepEqual(d.data.inventory.units, ["Nos"]);
  assert.deepEqual(d.data.inventory.godowns, ["Main Location"]);
  assert.equal(d.data.suggested_defaults.sales_ledger, "Agnetify Test Sales");
  assert.ok(d.data.parties.sundry_debtors.bill_wise_count >= 1);
  const g = await call(client, "tally_get_gst_summary", { from_date: "2026-04-01", to_date: "2027-03-31" });
  assert.equal(g.isError, false, JSON.stringify(g.data));
  assert.ok("net_tax_payable" in g.data);
});

test("tally_create_voucher: item invoice dry run resolves item, unit and auto-picks the sales ledger", async () => {
  const { client } = await connect(true);
  const r = await call(client, "tally_create_voucher", {
    voucher_type: "Sales",
    date: "2026-12-01",
    entries: [
      { ledger: "probe bw customer", type: "debit", amount: 472, bill_allocations: [{ type: "New Ref", name: "INV-9", credit_days: 30 }] },
      { ledger: "Bench CGST 9%", type: "credit", amount: 36 },
      { ledger: "Bench SGST 9%", type: "credit", amount: 36 },
    ],
    inventory_entries: [{ item: "agnetify test widget", quantity: 2, rate: 200, gst_rate: 18 }],
    dry_run: true,
  });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  assert.equal(r.data.voucher.mode, "item_invoice");
  assert.equal(r.data.voucher.inventory_entries[0].item, "Agnetify Test Widget");
  assert.equal(r.data.voucher.inventory_entries[0].unit, "Nos");
  assert.equal(r.data.voucher.inventory_entries[0].ledger, "Agnetify Test Sales");
  assert.deepEqual(r.data.warnings, []);
  assert.match(r.data.xml, /<ALLINVENTORYENTRIES.LIST>/);
  const wrongTax = await call(client, "tally_create_voucher", {
    voucher_type: "Sales", date: "2026-12-01",
    entries: [{ ledger: "Probe BW Customer", type: "debit", amount: 400 }],
    inventory_entries: [{ item: "Agnetify Test Widget", quantity: 2, rate: 200, gst_rate: 18 }],
    dry_run: true,
  });
  assert.ok(wrongTax.data.warnings.some((w: string) => /GST check/.test(w)));
  const missing = await call(client, "tally_create_voucher", { voucher_type: "Sales", date: "2026-12-01", entries: [{ ledger: "Cash", type: "debit", amount: 1 }], inventory_entries: [{ item: "Nope", quantity: 1, rate: 1 }], dry_run: true });
  assert.equal(missing.data.error.code, "NOT_FOUND");
});

test("bill_allocations on a non bill-wise ledger is refused with a fix hint", async () => {
  const { client, m } = await connect(true);
  const r = await call(client, "tally_create_voucher", {
    voucher_type: "Sales", date: "2026-12-01",
    entries: [{ ledger: "Agnetify Test Customer", type: "debit", amount: 100, bill_allocations: [{ type: "New Ref", name: "A1" }] }, { ledger: "Agnetify Test Sales", type: "credit", amount: 100 }],
  });
  assert.equal(r.data.error.code, "VALIDATION");
  assert.match(r.data.error.message, /bill_wise: true, allow_alter: true/);
  assert.equal(m.imports.length, 0);
});

test("tally_create_ledger allow_alter merges existing fields (keeps bill_wise)", async () => {
  const { client } = await connect(true);
  const r = await call(client, "tally_create_ledger", { name: "probe bw customer", email: "ap@probe.in", allow_alter: true, dry_run: true });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  assert.equal(r.data.would, "alter");
  assert.equal(r.data.ledger.bill_wise, true);
  assert.ok(r.data.preserved_fields.includes("bill_wise"));
  assert.ok(r.data.preserved_fields.includes("parent"));
  assert.match(r.data.xml, /<ISBILLWISEON>Yes<\/ISBILLWISEON>/);
  assert.match(r.data.xml, /<PARENT>Sundry Debtors<\/PARENT>/);
  assert.match(r.data.xml, /<EMAIL>ap@probe.in<\/EMAIL>/);
  const noParent = await call(client, "tally_create_ledger", { name: "Brand New Ledger", dry_run: true });
  assert.equal(noParent.data.error.code, "VALIDATION");
  const badGstin = await call(client, "tally_create_ledger", { name: "Brand New Ledger", parent: "Sundry Debtors", gstin: "123", dry_run: true });
  assert.equal(badGstin.data.error.code, "VALIDATION");
});

test("tally_cancel_voucher / tally_alter_voucher: dry run, gating and validation", async () => {
  const { client, m } = await connect(true);
  const c = await call(client, "tally_cancel_voucher", { master_id: 2, reason: "duplicate", dry_run: true });
  assert.equal(c.isError, false, JSON.stringify(c.data));
  assert.equal(c.data.would, "cancel");
  assert.match(c.data.xml, /TAGNAME="MasterID" TAGVALUE="2" VCHTYPE="Sales" ACTION="Cancel"/);
  assert.match(c.data.xml, /\[cancelled: duplicate\]/);
  const a = await call(client, "tally_alter_voucher", { master_id: 2, narration: "fixed", dry_run: true });
  assert.equal(a.data.mode, "header");
  assert.match(a.data.xml, /ACTION="Alter"><NARRATION>fixed/);
  const nf = await call(client, "tally_cancel_voucher", { master_id: 999, dry_run: true });
  assert.equal(nf.data.error.code, "NOT_FOUND");
  const nothing = await call(client, "tally_alter_voucher", { master_id: 2 });
  assert.equal(nothing.data.error.code, "VALIDATION");
  const unbalanced = await call(client, "tally_alter_voucher", { master_id: 2, entries: [{ ledger: "Cash", type: "debit", amount: 5 }, { ledger: "Agnetify Test Sales", type: "credit", amount: 4 }], dry_run: true });
  assert.equal(unbalanced.data.error.code, "VALIDATION");
  assert.equal(m.imports.length, 0, "dry runs never import");
  const { client: ro } = await connect(false);
  const blocked = await call(ro, "tally_cancel_voucher", { master_id: 2 });
  assert.equal(blocked.data.error.code, "WRITES_DISABLED");
});

/* ---------------- MCP prompts / resources / SEP-2640 skills ---------------- */

const SkillsListResult = z.object({ resultType: z.string(), skills: z.array(z.any()), ttlMs: z.number(), cacheScope: z.string() }).passthrough();
const SkillsGetResult = z.object({ skill: z.any(), ttlMs: z.number(), cacheScope: z.string() }).passthrough();
const PROMPTS = ["create_gst_sales_invoice", "daily_cash_bank_summary", "gst_summary_check", "monthly_financial_review", "overdue_receivables_followup", "reconcile_party_ledger"];

test("capabilities advertise prompts, resources and the SEP-2640 skills extension", async () => {
  const { client } = await connect(false);
  const caps: any = client.getServerCapabilities();
  assert.ok(caps.prompts, "prompts capability");
  assert.ok(caps.resources, "resources capability");
  assert.deepEqual(caps.extensions, { "io.modelcontextprotocol/skills": {} });
});

test("prompts/list + prompts/get", async () => {
  const { client } = await connect(false);
  const { prompts } = await client.listPrompts();
  assert.deepEqual(prompts.map((p) => p.name).sort(), PROMPTS);
  const inv = prompts.find((p) => p.name === "create_gst_sales_invoice")!;
  assert.ok(inv.arguments!.some((a) => a.name === "customer" && a.required));
  const got = await client.getPrompt({ name: "create_gst_sales_invoice", arguments: { customer: "Sharma Traders", items: "Widget x 2 @ 200" } });
  const text = (got.messages[0].content as any).text as string;
  assert.match(text, /customer: Sharma Traders/);
  assert.match(text, /tally_create_voucher/);
  assert.match(text, /dry_run/);
});

test("resources/list + resources/read (company context, catalog, skills)", async () => {
  const { client } = await connect(false);
  const { resources } = await client.listResources();
  const uris = resources.map((r) => r.uri);
  assert.ok(uris.includes("tally://company/context"));
  assert.ok(uris.includes("tally://workflows/catalog"));
  assert.equal(uris.filter((u) => u.startsWith("skill://")).length, 6);
  const ctx = await client.readResource({ uri: "tally://company/context" });
  const body = JSON.parse((ctx.contents[0] as any).text);
  assert.equal(body.company.name, "Agnetify Test Co");
  const cat = JSON.parse(((await client.readResource({ uri: "tally://workflows/catalog" })).contents[0] as any).text);
  assert.equal(cat.workflows.length, 6);
  assert.ok(cat.workflows.every((w: any) => w.skill_uri.startsWith("skill://") && w.recommended_tools.length > 0));
});

test("skills/list + skills/get: entries, digests match resources/read bytes, -32602 for unknown", async () => {
  const { client } = await connect(false);
  const list = await client.request({ method: "skills/list", params: {} } as any, SkillsListResult);
  assert.equal(list.resultType, "complete");
  assert.equal(list.ttlMs, 300000);
  assert.equal(list.cacheScope, "public");
  assert.equal(list.skills.length, 6);
  for (const s of list.skills) {
    const name = /^skill:\/\/([^/]+)\/SKILL\.md$/.exec(s.uri)![1];
    assert.equal(s.frontmatter.name, name);
    assert.ok(s.frontmatter.description.length > 20);
    const read = await client.readResource({ uri: s.uri });
    assert.equal((read.contents[0] as any).mimeType, "text/markdown");
    const bytes = Buffer.from((read.contents[0] as any).text, "utf8");
    assert.equal(s.resources[0].uri, s.uri);
    assert.equal(s.resources[0].size, bytes.length);
    assert.equal(s.resources[0].digest, "sha256:" + createHash("sha256").update(bytes).digest("hex"));
  }
  const one = await client.request({ method: "skills/get", params: { uri: "skill://gst-summary-check/SKILL.md" } } as any, SkillsGetResult);
  assert.equal(one.skill.frontmatter.name, "gst-summary-check");
  assert.equal(one.ttlMs, 300000);
  await assert.rejects(
    client.request({ method: "skills/get", params: { uri: "skill://nope/SKILL.md" } } as any, SkillsGetResult),
    (e: any) => e.code === -32602 && /Unknown skill/.test(e.message),
  );
});
