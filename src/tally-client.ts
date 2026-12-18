import { TallyError } from "./errors.js";
import {
  asArray,
  decodeTallyBody,
  escapeXml,
  isoToTallyDate,
  isoToTdlDate,
  parseAmount,
  parseQuantity,
  parseTallyXml,
  tallyDateToIso,
  text,
} from "./xml.js";

export interface TallyClientOptions {
  /** Base URL of the TallyPrime XML gateway, e.g. http://localhost:9000 */
  url: string;
  /** Per-request timeout in ms (default 30000). */
  timeoutMs?: number;
  /** Company used when a tool call does not specify one. */
  defaultCompany?: string;
  /** Injectable fetch (tests). */
  fetchImpl?: typeof fetch;
}

export interface ImportResult {
  ok: boolean;
  created: number;
  altered: number;
  deleted: number;
  combined: number;
  ignored: number;
  errors: number;
  cancelled: number;
  exceptions: number;
  lastVchId: number;
  lastMid: number;
  lineErrors: string[];
}

export interface Company { name: string; starting_from: string | null; books_from: string | null; guid: string | null; last_voucher_date?: string | null }
export interface Group { name: string; parent: string | null }
export interface Ledger {
  name: string;
  parent: string;
  opening_balance: number; // Tally signed: negative = Dr
  closing_balance: number; // Tally signed: negative = Dr
  [extra: string]: unknown;
}
export interface BillAllocation { name: string; bill_type: string; amount: number /* Tally signed */ }
export interface LedgerEntry { ledger: string; amount: number /* Tally signed: negative = Dr */; bill_allocations?: BillAllocation[] }
export interface InventoryLine {
  item: string;
  quantity: number;
  unit: string | null;
  rate: string;
  amount: number; // Tally signed
  ledger: string | null;
  godown: string | null;
}
export interface Unit { name: string }
export interface Godown { name: string }
export interface VoucherTypeInfo { name: string; parent: string | null }
export interface Voucher {
  date: string; // YYYY-MM-DD
  voucher_type: string;
  voucher_number: string;
  party: string;
  narration: string;
  master_id: number | null;
  guid: string | null;
  is_cancelled: boolean;
  entries: LedgerEntry[];
  inventory: InventoryLine[];
}
export interface StockItem {
  name: string;
  parent: string;
  base_unit: string;
  opening_quantity: number;
  closing_quantity: number;
  closing_value: number; // Tally signed
  closing_rate: string;
}

/** Collection IDs we send are constants; never user input. */
type CollectionId =
  | "AgnCompanies"
  | "AgnGroups"
  | "AgnLedgers"
  | "AgnVouchers"
  | "AgnVoucher1"
  | "AgnStockItems"
  | "AgnUnits"
  | "AgnGodowns"
  | "AgnVoucherTypes";

/** Built-in Tally reports exported via TYPE=Data (verified on TallyPrime 7.2). */
export type ReportId = "Trial Balance" | "Profit and Loss" | "Balance Sheet" | "Bills Receivable" | "Bills Payable";

export const TALLY_SETUP_HINT =
  "Make sure TallyPrime is running with a company open and that its XML/HTTP server is enabled: " +
  "in TallyPrime press F1 (Help) > Settings > Connectivity > Client/Server configuration, set " +
  "'TallyPrime acts as' to 'Server' (or 'Both'), 'Enable ODBC' to Yes and 'Port' to 9000, then restart TallyPrime. " +
  "If Tally runs on another machine, set TALLY_URL (e.g. http://192.168.1.20:9000) and allow the port in Windows Firewall.";

/** Parse the response of an "Import Data" request. Never trusts ERRORS alone. */
export function parseImportResponse(xml: string): ImportResult {
  const doc = parseTallyXml(xml);
  const r =
    doc?.RESPONSE ??
    doc?.ENVELOPE?.BODY?.DATA?.IMPORTRESULT ??
    doc?.ENVELOPE?.BODY?.IMPORTRESULT ??
    doc?.IMPORTRESULT;
  if (!r || typeof r !== "object") {
    const raw = typeof doc?.RESPONSE === "string" ? doc.RESPONSE : xml.slice(0, 300);
    throw new TallyError("TALLY_BAD_RESPONSE", "Unexpected import response from Tally: " + raw);
  }
  const num = (k: string) => {
    const n = parseInt(text(r[k]), 10);
    return Number.isFinite(n) ? n : 0;
  };
  const lineErrors = asArray<unknown>(r.LINEERROR).map(text).filter(Boolean);
  const res: ImportResult = {
    ok: false,
    created: num("CREATED"),
    altered: num("ALTERED"),
    deleted: num("DELETED"),
    combined: num("COMBINED"),
    ignored: num("IGNORED"),
    errors: num("ERRORS"),
    cancelled: num("CANCELLED"),
    exceptions: num("EXCEPTIONS"),
    lastVchId: num("LASTVCHID"),
    lastMid: num("LASTMID"),
    lineErrors,
  };
  res.ok =
    res.errors === 0 &&
    res.exceptions === 0 &&
    lineErrors.length === 0 &&
    res.created + res.altered + res.deleted + res.combined > 0;
  return res;
}

/** Throws a TallyError if an export response signals failure (STATUS 0 / LINEERROR / Unknown Request). */
export function assertExportOk(doc: any, raw: string): void {
  if (typeof doc?.RESPONSE === "string") {
    throw new TallyError("TALLY_BAD_RESPONSE", "Tally rejected the request: " + doc.RESPONSE);
  }
  const env = doc?.ENVELOPE;
  if (!env) throw new TallyError("TALLY_BAD_RESPONSE", "Unexpected response from Tally (no ENVELOPE): " + raw.slice(0, 200));
  const status = text(env.HEADER?.STATUS);
  const lineErrors = [
    ...asArray<unknown>(env.BODY?.DATA?.LINEERROR),
    ...asArray<unknown>(env.BODY?.LINEERROR),
  ].map(text).filter(Boolean);
  if (status === "0" || lineErrors.length) {
    throw new TallyError("TALLY_BAD_RESPONSE", "Tally returned an error: " + (lineErrors.join("; ") || "STATUS 0"));
  }
}

function collectionNodes(doc: any, tag: string): any[] {
  const coll = doc?.ENVELOPE?.BODY?.DATA?.COLLECTION;
  if (!coll || typeof coll !== "object") return [];
  return asArray(coll[tag]);
}

function nameOf(node: any): string {
  return (node?.["@_NAME"] ?? text(node?.NAME)).toString().trim();
}

export function parseCompanies(doc: any): Company[] {
  return collectionNodes(doc, "COMPANY").map((c) => ({
    name: nameOf(c),
    starting_from: text(c.STARTINGFROM) ? tallyDateToIso(text(c.STARTINGFROM)) : null,
    books_from: text(c.BOOKSFROM) ? tallyDateToIso(text(c.BOOKSFROM)) : null,
    guid: text(c.GUID) || null,
    last_voucher_date: text(c.LASTVOUCHERDATE) ? tallyDateToIso(text(c.LASTVOUCHERDATE)) : null,
  }));
}

export function parseGroups(doc: any): Group[] {
  return collectionNodes(doc, "GROUP").map((g) => ({ name: nameOf(g), parent: text(g.PARENT) || null }));
}

export function parseLedgers(doc: any): Ledger[] {
  return collectionNodes(doc, "LEDGER").map((l) => {
    const out: Ledger = {
      name: nameOf(l),
      parent: text(l.PARENT),
      opening_balance: parseAmount(text(l.OPENINGBALANCE)),
      closing_balance: parseAmount(text(l.CLOSINGBALANCE)),
    };
    const extras: Record<string, string> = {
      guid: text(l.GUID),
      master_id: text(l.MASTERID),
      is_bill_wise_on: text(l.ISBILLWISEON),
      email: text(l.EMAIL),
      mobile: text(l.LEDGERMOBILE),
      phone: text(l.LEDGERPHONE),
      gstin: text(l.PARTYGSTIN),
      pan: text(l.INCOMETAXNUMBER),
      state: text(l.LEDSTATENAME) || text(l.STATENAME),
      tax_type: text(l.TAXTYPE),
      gst_duty_head: text(l.GSTDUTYHEAD),
      gst_registration_type: text(l.GSTREGISTRATIONTYPE),
      affects_stock: text(l.AFFECTSSTOCK),
    };
    for (const [k, v] of Object.entries(extras)) if (v) out[k] = k === "master_id" ? Number(v) : v;
    const addr = asArray<any>(l["ADDRESS.LIST"]?.ADDRESS).map(text).filter(Boolean);
    if (addr.length) out.address = addr;
    return out;
  });
}

export function parseVouchers(doc: any): Voucher[] {
  return collectionNodes(doc, "VOUCHER").map((v) => {
    // Invoice-mode vouchers can export BOTH lists; ALLLEDGERENTRIES is the complete posting set.
    const all = asArray<any>(v["ALLLEDGERENTRIES.LIST"]);
    const entryNodes = all.length ? all : asArray<any>(v["LEDGERENTRIES.LIST"]);
    const entries: LedgerEntry[] = entryNodes
      .map((e) => {
        const out: LedgerEntry = { ledger: text(e.LEDGERNAME), amount: parseAmount(text(e.AMOUNT)) };
        const bills = asArray<any>(e["BILLALLOCATIONS.LIST"])
          .map((b) => ({ name: text(b.NAME), bill_type: text(b.BILLTYPE), amount: parseAmount(text(b.AMOUNT)) }))
          .filter((b) => b.name || b.bill_type);
        if (bills.length) out.bill_allocations = bills;
        return out;
      })
      .filter((e) => e.ledger);
    const inventory: InventoryLine[] = asArray<any>(v["ALLINVENTORYENTRIES.LIST"])
      .map((x) => {
        const q = parseQuantity(text(x.ACTUALQTY) || text(x.BILLEDQTY));
        const acc = asArray<any>(x["ACCOUNTINGALLOCATIONS.LIST"])[0];
        const batch = asArray<any>(x["BATCHALLOCATIONS.LIST"])[0];
        return {
          item: text(x.STOCKITEMNAME),
          quantity: q.quantity,
          unit: q.unit,
          rate: text(x.RATE),
          amount: parseAmount(text(x.AMOUNT)),
          ledger: acc ? text(acc.LEDGERNAME) || null : null,
          godown: batch ? text(batch.GODOWNNAME) || null : null,
        };
      })
      .filter((x) => x.item);
    const mid = parseInt(text(v.MASTERID), 10);
    return {
      date: tallyDateToIso(text(v.DATE)),
      voucher_type: text(v.VOUCHERTYPENAME) || String(v["@_VCHTYPE"] ?? ""),
      voucher_number: text(v.VOUCHERNUMBER),
      party: text(v.PARTYLEDGERNAME),
      narration: text(v.NARRATION),
      master_id: Number.isFinite(mid) ? mid : null,
      guid: text(v.GUID) || null,
      is_cancelled: text(v.ISCANCELLED) === "Yes",
      entries,
      inventory,
    };
  });
}

export function parseStockItems(doc: any): StockItem[] {
  return collectionNodes(doc, "STOCKITEM").map((s) => {
    const open = parseQuantity(text(s.OPENINGBALANCE));
    const close = parseQuantity(text(s.CLOSINGBALANCE));
    return {
      name: nameOf(s),
      parent: text(s.PARENT),
      base_unit: text(s.BASEUNITS) || close.unit || "",
      opening_quantity: open.quantity,
      closing_quantity: close.quantity,
      closing_value: parseAmount(text(s.CLOSINGVALUE)),
      closing_rate: text(s.CLOSINGRATE),
    };
  });
}

/** Wrap a TALLYMESSAGE payload into an Import Data envelope. */
export function buildImportEnvelope(reportName: "All Masters" | "Vouchers", company: string | undefined, tallyMessage: string): string {
  const sv = company ? "<STATICVARIABLES><SVCURRENTCOMPANY>" + escapeXml(company) + "</SVCURRENTCOMPANY></STATICVARIABLES>" : "";
  return (
    "<ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER><BODY><IMPORTDATA><REQUESTDESC>" +
    "<REPORTNAME>" + reportName + "</REPORTNAME>" + sv +
    "</REQUESTDESC><REQUESTDATA><TALLYMESSAGE xmlns:UDF=\"TallyUDF\">" + tallyMessage +
    "</TALLYMESSAGE></REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>"
  );
}

export const VOUCHER_FETCH = [
  "Date",
  "VoucherTypeName",
  "VoucherNumber",
  "PartyLedgerName",
  "Narration",
  "MasterID",
  "GUID",
  "IsCancelled",
  "AllLedgerEntries",
  "AllInventoryEntries",
];

export function buildReportEnvelope(id: ReportId, opts: { company?: string; fromIso?: string; toIso?: string; explode?: boolean }): string {
  const sv: string[] = ["<SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>"];
  if (opts.company) sv.push("<SVCURRENTCOMPANY>" + escapeXml(opts.company) + "</SVCURRENTCOMPANY>");
  if (opts.fromIso) sv.push("<SVFROMDATE>" + isoToTallyDate(opts.fromIso) + "</SVFROMDATE>");
  if (opts.toIso) sv.push("<SVTODATE>" + isoToTallyDate(opts.toIso) + "</SVTODATE>");
  if (opts.explode) sv.push("<EXPLODEFLAG>Yes</EXPLODEFLAG>");
  return (
    "<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Data</TYPE><ID>" + escapeXml(id) +
    "</ID></HEADER><BODY><DESC><STATICVARIABLES>" + sv.join("") + "</STATICVARIABLES></DESC></BODY></ENVELOPE>"
  );
}

export interface CollectionRequest {
  id: CollectionId;
  type: "Company" | "Group" | "Ledger" | "Voucher" | "StockItem" | "Unit" | "Godown" | "VoucherType";
  fetch: string[];
  company?: string;
  /** Pre-validated TDL formulas (never raw user input). */
  filters?: string[];
  fromDate?: string; // YYYYMMDD
  toDate?: string; // YYYYMMDD
}

export function buildCollectionEnvelope(req: CollectionRequest): string {
  const sv: string[] = ["<SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>"];
  if (req.company) sv.push("<SVCURRENTCOMPANY>" + escapeXml(req.company) + "</SVCURRENTCOMPANY>");
  if (req.fromDate) sv.push("<SVFROMDATE>" + escapeXml(req.fromDate) + "</SVFROMDATE>");
  if (req.toDate) sv.push("<SVTODATE>" + escapeXml(req.toDate) + "</SVTODATE>");
  const filters = req.filters ?? [];
  const filterNames = filters.map((_, i) => "AgnFilter" + i);
  const filterAttr = filters.length ? "<FILTER>" + filterNames.join(",") + "</FILTER>" : "";
  const formulas = filters
    .map((f, i) => "<SYSTEM TYPE=\"Formulae\" NAME=\"" + filterNames[i] + "\">" + escapeXml(f) + "</SYSTEM>")
    .join("");
  return (
    "<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE>" +
    "<ID>" + req.id + "</ID></HEADER><BODY><DESC><STATICVARIABLES>" + sv.join("") + "</STATICVARIABLES>" +
    "<TDL><TDLMESSAGE><COLLECTION NAME=\"" + req.id + "\" ISMODIFY=\"No\"><TYPE>" + req.type + "</TYPE>" +
    "<FETCH>" + req.fetch.join(", ") + "</FETCH>" + filterAttr + "</COLLECTION>" + formulas +
    "</TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>"
  );
}

export class TallyClient {
  readonly url: string;
  readonly timeoutMs: number;
  readonly defaultCompany?: string;
  private readonly fetchImpl: typeof fetch;
  /** Tally's gateway is effectively single-threaded: serialize all requests FIFO. */
  private queue: Promise<unknown> = Promise.resolve();
  private pendingCount = 0;

  constructor(opts: TallyClientOptions) {
    this.url = opts.url.replace(/\/+$/, "");
    this.timeoutMs = opts.timeoutMs ?? 30000;
    this.defaultCompany = opts.defaultCompany?.trim() || undefined;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  /** Number of requests currently in-flight or waiting in the serial queue. */
  get pendingRequests(): number {
    return this.pendingCount;
  }

  /** Run a Tally gateway call strictly one-at-a-time in FIFO order. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    this.pendingCount++;
    const run = async () => {
      try {
        return await fn();
      } finally {
        this.pendingCount--;
      }
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => undefined);
    return p;
  }

  /** POST raw XML to Tally and return the decoded, sanitized response text. */
  post(xml: string): Promise<string> {
    return this.enqueue(() => this.send("POST", xml));
  }

  private async send(method: "GET" | "POST", xml?: string): Promise<string> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(this.url, {
        method,
        headers: method === "POST" ? { "Content-Type": "text/xml; charset=utf-8" } : {},
        body: method === "POST" ? xml : undefined,
        signal: ac.signal,
      });
    } catch (err: any) {
      if (ac.signal.aborted) {
        throw new TallyError(
          "TALLY_TIMEOUT",
          "TallyPrime at " + this.url + " did not respond within " + this.timeoutMs + " ms. Tally may be busy (an open dialog or a long report blocks the gateway). Close any open popups in Tally and retry.",
        );
      }
      const code = err?.cause?.code ?? err?.code ?? "";
      throw new TallyError(
        "TALLY_UNREACHABLE",
        "Cannot connect to TallyPrime at " + this.url + (code ? " (" + code + ")" : "") + ". " + TALLY_SETUP_HINT,
      );
    } finally {
      clearTimeout(timer);
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    const body = decodeTallyBody(buf, res.headers.get("content-type"));
    if (!res.ok) {
      throw new TallyError("TALLY_HTTP_ERROR", "TallyPrime returned HTTP " + res.status + ": " + body.slice(0, 200));
    }
    return body;
  }

  async exportCollection(req: CollectionRequest): Promise<any> {
    const raw = await this.post(buildCollectionEnvelope(req));
    let doc: any;
    try {
      doc = parseTallyXml(raw);
    } catch (e: any) {
      throw new TallyError("TALLY_BAD_RESPONSE", "Could not parse Tally response as XML: " + e?.message);
    }
    assertExportOk(doc, raw);
    return doc;
  }

  async listCompanies(): Promise<Company[]> {
    const doc = await this.exportCollection({
      id: "AgnCompanies",
      type: "Company",
      fetch: ["Name", "StartingFrom", "BooksFrom", "GUID", "LastVoucherDate"],
    });
    return parseCompanies(doc);
  }

  /**
   * Resolve which company to use. Tally silently returns EMPTY data for a company
   * that is not loaded, so we always verify the name against the open companies.
   */
  async resolveCompany(company?: string): Promise<string | undefined> {
    const wanted = company?.trim() || this.defaultCompany;
    const companies = await this.listCompanies();
    if (companies.length === 0) {
      throw new TallyError(
        "COMPANY_NOT_LOADED",
        "No company is open in TallyPrime. Open (load) a company in TallyPrime (Alt+F3 / 'Select Company') and retry.",
      );
    }
    if (!wanted) return companies.length === 1 ? companies[0].name : undefined;
    const match = companies.find((c) => c.name.toLowerCase() === wanted.toLowerCase());
    if (!match) {
      throw new TallyError(
        "COMPANY_NOT_LOADED",
        "Company '" + wanted + "' is not open in TallyPrime. Open companies: " +
          companies.map((c) => "'" + c.name + "'").join(", ") +
          ". Load it in TallyPrime (Alt+F3 / 'Select Company') or pass one of the open company names.",
      );
    }
    return match.name;
  }

  async listGroups(company?: string): Promise<Group[]> {
    const doc = await this.exportCollection({ id: "AgnGroups", type: "Group", fetch: ["Name", "Parent"], company });
    return parseGroups(doc);
  }

  async listLedgers(company?: string, detailed = false): Promise<Ledger[]> {
    const fetch = ["Name", "Parent", "OpeningBalance", "ClosingBalance"];
    if (detailed) {
      fetch.push("GUID", "MasterID", "IsBillWiseOn", "Email", "LedgerMobile", "LedgerPhone", "PartyGSTIN", "IncomeTaxNumber", "LedStateName", "Address", "TaxType", "GSTDutyHead", "GSTRegistrationType", "AffectsStock");
    }
    const doc = await this.exportCollection({ id: "AgnLedgers", type: "Ledger", fetch, company });
    return parseLedgers(doc);
  }

  async listVouchers(opts: { company?: string; fromIso?: string; toIso?: string; includeCancelled?: boolean }): Promise<Voucher[]> {
    // Tally ignores SVFROMDATE/SVTODATE for plain Voucher collections, so we add a TDL
    // filter built only from validated dates, and filter again client-side.
    const filters: string[] = [];
    if (opts.fromIso) filters.push("$Date >= $$Date:\"" + isoToTdlDate(opts.fromIso) + "\"");
    if (opts.toIso) filters.push("$Date <= $$Date:\"" + isoToTdlDate(opts.toIso) + "\"");
    const doc = await this.exportCollection({
      id: "AgnVouchers",
      type: "Voucher",
      fetch: VOUCHER_FETCH,
      company: opts.company,
      filters,
    });
    return parseVouchers(doc).filter(
      (v) =>
        (!opts.fromIso || v.date >= opts.fromIso) &&
        (!opts.toIso || v.date <= opts.toIso) &&
        (opts.includeCancelled || !v.is_cancelled),
    );
  }

  /** Fetch one voucher by MasterID or GUID (cancelled vouchers included). Returns null if not found. */
  async getVoucher(opts: { company?: string; masterId?: number; guid?: string }): Promise<Voucher | null> {
    let filter: string;
    if (opts.masterId !== undefined) {
      if (!Number.isInteger(opts.masterId) || opts.masterId <= 0) throw new TallyError("VALIDATION", "master_id must be a positive integer.");
      filter = "$MasterID = " + opts.masterId;
    } else if (opts.guid) {
      if (!/^[A-Za-z0-9-]{8,80}$/.test(opts.guid)) throw new TallyError("VALIDATION", "guid has an invalid format.");
      filter = "$GUID = \"" + opts.guid + "\"";
    } else {
      throw new TallyError("VALIDATION", "Pass master_id or guid.");
    }
    const doc = await this.exportCollection({ id: "AgnVoucher1", type: "Voucher", fetch: VOUCHER_FETCH, company: opts.company, filters: [filter] });
    const list = parseVouchers(doc).filter((v) => (opts.masterId !== undefined ? v.master_id === opts.masterId : v.guid === opts.guid));
    return list[0] ?? null;
  }

  async listUnits(company?: string): Promise<Unit[]> {
    const doc = await this.exportCollection({ id: "AgnUnits", type: "Unit", fetch: ["Name"], company });
    return collectionNodes(doc, "UNIT").map((u) => ({ name: nameOf(u) })).filter((u) => u.name);
  }

  async listGodowns(company?: string): Promise<Godown[]> {
    const doc = await this.exportCollection({ id: "AgnGodowns", type: "Godown", fetch: ["Name"], company });
    return collectionNodes(doc, "GODOWN").map((g) => ({ name: nameOf(g) })).filter((g) => g.name);
  }

  async listVoucherTypes(company?: string): Promise<VoucherTypeInfo[]> {
    const doc = await this.exportCollection({ id: "AgnVoucherTypes", type: "VoucherType", fetch: ["Name", "Parent"], company });
    return collectionNodes(doc, "VOUCHERTYPE").map((t) => ({ name: nameOf(t), parent: text(t.PARENT) || null })).filter((t) => t.name);
  }

  /**
   * Export one of Tally's built-in reports (TYPE=Data) and return the raw XML.
   * Report exports are flat, order-significant tag sequences (see reports.ts).
   */
  async exportReport(id: ReportId, opts: { company?: string; fromIso?: string; toIso?: string; explode?: boolean } = {}): Promise<string> {
    const raw = await this.post(buildReportEnvelope(id, opts));
    let doc: any;
    try {
      doc = parseTallyXml(raw);
    } catch (e: any) {
      throw new TallyError("TALLY_BAD_RESPONSE", "Could not parse Tally report as XML: " + e?.message);
    }
    if (typeof doc?.RESPONSE === "string") throw new TallyError("TALLY_BAD_RESPONSE", "Tally rejected the report request: " + doc.RESPONSE);
    const le = asArray<unknown>(doc?.ENVELOPE?.LINEERROR).map(text).filter(Boolean);
    if (le.length) throw new TallyError("TALLY_BAD_RESPONSE", "Tally returned an error: " + le.join("; "));
    return raw;
  }

  async listStockItems(company?: string): Promise<StockItem[]> {
    const doc = await this.exportCollection({
      id: "AgnStockItems",
      type: "StockItem",
      fetch: ["Name", "Parent", "BaseUnits", "OpeningBalance", "ClosingBalance", "ClosingValue", "ClosingRate"],
      company,
    });
    return parseStockItems(doc);
  }

  /** Send an Import Data request and parse the result (does NOT throw on Tally-level failure). */
  async importData(reportName: "All Masters" | "Vouchers", company: string | undefined, tallyMessage: string): Promise<ImportResult> {
    const raw = await this.post(buildImportEnvelope(reportName, company, tallyMessage));
    return parseImportResponse(raw);
  }

  /** Lightweight connectivity check: GET / answers "TallyPrime Server is Running". */
  async ping(): Promise<{ reachable: true; latencyMs: number; status: string }> {
    const t0 = Date.now();
    const raw = await this.enqueue(() => this.send("GET"));
    let status = raw.trim();
    try {
      const doc = parseTallyXml(raw);
      if (typeof doc?.RESPONSE === "string") status = doc.RESPONSE;
    } catch {
      /* keep raw */
    }
    return { reachable: true, latencyMs: Date.now() - t0, status: status.slice(0, 200) };
  }
}
