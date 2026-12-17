import { test } from "node:test";
import assert from "node:assert/strict";
import { buildLedgerMessage, buildVoucherMessage, defaultParty, validateVoucher } from "../../src/builders.js";
import { buildImportEnvelope } from "../../src/tally-client.js";
import { parseTallyXml } from "../../src/xml.js";

const sale = {
  voucher_type: "Sales" as const,
  date: "2026-12-01",
  entries: [
    { ledger: "Agnetify Test Customer", type: "debit" as const, amount: 1180.5 },
    { ledger: "Agnetify Test Sales", type: "credit" as const, amount: 1000 },
    { ledger: "Output GST", type: "credit" as const, amount: 180.5 },
  ],
  narration: "Invoice 42",
  idempotency_key: "INV-42",
};

test("voucher XML uses Tally sign convention and embeds the idempotency tag", () => {
  const xml = buildVoucherMessage(sale);
  const v = parseTallyXml(xml).VOUCHER[0];
  assert.equal(v["@_VCHTYPE"], "Sales");
  assert.equal(v.DATE, "20261201");
  assert.equal(v.PARTYLEDGERNAME, "Agnetify Test Customer");
  assert.equal(v.NARRATION, "Invoice 42 [ref:INV-42]");
  const e = v["ALLLEDGERENTRIES.LIST"];
  assert.deepEqual(
    e.map((x: any) => [x.LEDGERNAME, x.ISDEEMEDPOSITIVE, x.AMOUNT]),
    [
      ["Agnetify Test Customer", "Yes", "-1180.50"],
      ["Agnetify Test Sales", "No", "1000"],
      ["Output GST", "No", "180.50"],
    ],
  );
});

test("unbalanced vouchers are rejected", () => {
  assert.throws(
    () => validateVoucher({ ...sale, entries: [sale.entries[0], { ...sale.entries[1], amount: 999 }] }),
    /not balanced: total debit 1180.50 != total credit 999.00/,
  );
});

test("float-safe balancing (0.1 + 0.2 == 0.3)", () => {
  assert.doesNotThrow(() =>
    validateVoucher({
      voucher_type: "Journal",
      date: "2026-12-01",
      entries: [
        { ledger: "A", type: "debit", amount: 0.1 },
        { ledger: "B", type: "debit", amount: 0.2 },
        { ledger: "C", type: "credit", amount: 0.3 },
      ],
    }),
  );
});

test("voucher validation: dates, entries, keys", () => {
  assert.throws(() => validateVoucher({ ...sale, date: "2026-02-30" }), /real calendar date/);
  assert.throws(() => validateVoucher({ ...sale, date: "01/12/2026" }), /YYYY-MM-DD/);
  assert.throws(() => validateVoucher({ ...sale, entries: [sale.entries[0]] }), /at least 2/);
  assert.throws(() => validateVoucher({ ...sale, entries: sale.entries.map((e) => ({ ...e, type: "debit" as const })) }), /debit AND one credit/);
  assert.throws(() => validateVoucher({ ...sale, entries: [{ ...sale.entries[0], amount: -5 }, sale.entries[1]] }), /positive/);
  assert.throws(() => validateVoucher({ ...sale, entries: [{ ...sale.entries[0], amount: 1.005 }, { ...sale.entries[1], amount: 1.005 }] }), /2 decimal/);
  assert.throws(() => validateVoucher({ ...sale, idempotency_key: "bad key]" }), /idempotency_key/);
});

test("default party ledger depends on voucher type", () => {
  const e = [
    { ledger: "Dr side", type: "debit" as const, amount: 1 },
    { ledger: "Cr side", type: "credit" as const, amount: 1 },
  ];
  assert.equal(defaultParty({ voucher_type: "Sales", date: "2026-12-01", entries: e }), "Dr side");
  assert.equal(defaultParty({ voucher_type: "Receipt", date: "2026-12-01", entries: e }), "Cr side");
  assert.equal(defaultParty({ voucher_type: "Purchase", date: "2026-12-01", entries: e }), "Cr side");
  assert.equal(defaultParty({ voucher_type: "Payment", date: "2026-12-01", entries: e }), "Dr side");
  assert.equal(defaultParty({ voucher_type: "Journal", date: "2026-12-01", entries: e }), undefined);
});

test("XML injection in ledger name / narration cannot add elements to the envelope", () => {
  const evil = "Evil</NAME></NAME.LIST></LEDGER><LEDGER NAME=\"Owned\" ACTION=\"Delete\"><NAME.LIST><NAME>x";
  const env = buildImportEnvelope("All Masters", "Co & Sons", buildLedgerMessage({ name: evil, parent: "Sundry Debtors" }));
  const doc = parseTallyXml(env);
  const msg = doc.ENVELOPE.BODY.IMPORTDATA.REQUESTDATA.TALLYMESSAGE;
  assert.equal(msg.LEDGER.length, 1);
  assert.equal(msg.LEDGER[0]["@_NAME"], evil);
  assert.equal(msg.LEDGER[0]["@_ACTION"], "Create");
  assert.equal(doc.ENVELOPE.BODY.IMPORTDATA.REQUESTDESC.STATICVARIABLES.SVCURRENTCOMPANY, "Co & Sons");

  const vx = buildVoucherMessage({ ...sale, narration: "</NARRATION><ALLLEDGERENTRIES.LIST><LEDGERNAME>Cash</LEDGERNAME><AMOUNT>-1</AMOUNT></ALLLEDGERENTRIES.LIST><NARRATION>" });
  const v = parseTallyXml(vx).VOUCHER[0];
  assert.equal(v["ALLLEDGERENTRIES.LIST"].length, 3);
  assert.match(v.NARRATION, /^<\/NARRATION>/);
});

test("ledger XML: opening balance sign, alter action, optional fields", () => {
  const l = parseTallyXml(
    buildLedgerMessage({ name: "Acme", parent: "Sundry Creditors", opening_balance: 500, opening_balance_type: "Cr", gstin: "27ABCDE1234F1Z5", address: ["Line 1", "Pune"] }, "Alter"),
  ).LEDGER[0];
  assert.equal(l["@_ACTION"], "Alter");
  assert.equal(l.OPENINGBALANCE, "500");
  assert.equal(l.PARTYGSTIN, "27ABCDE1234F1Z5");
  assert.deepEqual(l["ADDRESS.LIST"].ADDRESS, ["Line 1", "Pune"]);
  const dr = parseTallyXml(buildLedgerMessage({ name: "B", parent: "Sundry Debtors", opening_balance: 250 })).LEDGER[0];
  assert.equal(dr.OPENINGBALANCE, "-250");
  assert.throws(() => buildLedgerMessage({ name: "  ", parent: "Sundry Debtors" }), /must not be empty/);
});
