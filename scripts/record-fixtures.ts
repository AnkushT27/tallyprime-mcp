/**
 * Records raw XML responses from a LIVE TallyPrime instance into tests/fixtures/
 * so unit tests run in CI without Tally. Usage:
 *   TALLY_URL=http://localhost:9000 TALLY_COMPANY="Agnetify Test Co" npm run record-fixtures
 * NOTE: creates one throwaway ledger ("Fixture Ledger <timestamp>") in the company.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { buildCollectionEnvelope, buildImportEnvelope, TallyClient } from "../src/tally-client.js";
import { buildLedgerMessage, buildVoucherMessage } from "../src/builders.js";

const url = process.env.TALLY_URL ?? "http://localhost:9000";
const company = process.env.TALLY_COMPANY ?? "Agnetify Test Co";
const client = new TallyClient({ url });
const dir = new URL("../tests/fixtures/", import.meta.url);
mkdirSync(dir, { recursive: true });
const save = (name: string, body: string) => {
  writeFileSync(new URL(name, dir), body);
  console.log("saved", name, body.length, "bytes");
};

save("companies.xml", await client.post(buildCollectionEnvelope({ id: "AgnCompanies", type: "Company", fetch: ["Name", "StartingFrom", "BooksFrom", "GUID"] })));
save("groups.xml", await client.post(buildCollectionEnvelope({ id: "AgnGroups", type: "Group", fetch: ["Name", "Parent"], company })));
save(
  "ledgers.xml",
  await client.post(
    buildCollectionEnvelope({
      id: "AgnLedgers",
      type: "Ledger",
      fetch: ["Name", "Parent", "OpeningBalance", "ClosingBalance", "GUID", "MasterID", "IsBillWiseOn", "Email", "LedgerMobile", "LedgerPhone", "PartyGSTIN", "IncomeTaxNumber", "LedStateName", "Address"],
      company,
    }),
  ),
);
const vFetch = ["Date", "VoucherTypeName", "VoucherNumber", "PartyLedgerName", "Narration", "MasterID", "GUID", "AllLedgerEntries"];
save("vouchers.xml", await client.post(buildCollectionEnvelope({ id: "AgnVouchers", type: "Voucher", fetch: vFetch, company })));
save(
  "vouchers-filtered-empty.xml",
  await client.post(buildCollectionEnvelope({ id: "AgnVouchers", type: "Voucher", fetch: vFetch, company, filters: ['$Date >= $$Date:"2-Dec-2026"', '$Date <= $$Date:"31-Dec-2026"'] })),
);
save("stock-items.xml", await client.post(buildCollectionEnvelope({ id: "AgnStockItems", type: "StockItem", fetch: ["Name", "Parent", "BaseUnits", "OpeningBalance", "ClosingBalance", "ClosingValue", "ClosingRate"], company })));
save("unknown-company-ledgers.xml", await client.post(buildCollectionEnvelope({ id: "AgnLedgers", type: "Ledger", fetch: ["Name"], company: "No Such Company Ltd" })));
save("unknown-request.xml", await client.post("<ENVELOPE/>"));

const name = "Fixture Ledger " + Date.now();
const msg = buildLedgerMessage({ name, parent: "Sundry Debtors" });
save("import-ledger-created.xml", await client.post(buildImportEnvelope("All Masters", company, msg)));
save("import-ledger-altered.xml", await client.post(buildImportEnvelope("All Masters", company, msg)));
const badDate = buildVoucherMessage({
  voucher_type: "Receipt",
  date: "2026-12-17",
  entries: [
    { ledger: "Cash", type: "debit", amount: 1 },
    { ledger: name, type: "credit", amount: 1 },
  ],
  narration: "fixture: educational-mode disallowed date",
});
save("import-voucher-lineerror.xml", await client.post(buildImportEnvelope("Vouchers", company, badDate)));
const badLedger = buildVoucherMessage({
  voucher_type: "Receipt",
  date: "2026-12-01",
  entries: [
    { ledger: "Cash", type: "debit", amount: 1 },
    { ledger: "Ledger That Does Not Exist", type: "credit", amount: 1 },
  ],
});
save("import-voucher-missing-ledger.xml", await client.post(buildImportEnvelope("Vouchers", company, badLedger)));
