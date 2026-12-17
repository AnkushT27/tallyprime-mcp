import { TallyError } from "./errors.js";
import { addDays, escapeXml, formatAmount, isoToTallyDate, isoToTallyJd, isoToTdlDate, isValidIsoDate } from "./xml.js";

export const VOUCHER_TYPES = ["Sales", "Purchase", "Receipt", "Payment", "Journal", "Contra", "Credit Note", "Debit Note"] as const;
export type VoucherType = (typeof VOUCHER_TYPES)[number];
/** Voucher types that can carry inventory (item invoice) lines. */
export const INVENTORY_VOUCHER_TYPES = ["Sales", "Purchase", "Credit Note", "Debit Note"] as const;
export const BILL_TYPES = ["New Ref", "Agst Ref", "Advance", "On Account"] as const;
export type BillType = (typeof BILL_TYPES)[number];

export interface LedgerInput {
  name: string;
  parent: string;
  opening_balance?: number;
  opening_balance_type?: "Dr" | "Cr";
  bill_wise?: boolean;
  gstin?: string;
  email?: string;
  mobile?: string;
  address?: string[];
}

export interface BillAllocationInput {
  type: BillType;
  name?: string;
  amount?: number;
  credit_days?: number;
  due_date?: string;
}

export interface VoucherEntryInput {
  ledger: string;
  type: "debit" | "credit";
  amount: number;
  bill_allocations?: BillAllocationInput[];
}

export interface InventoryEntryInput {
  item: string;
  quantity: number;
  rate?: number;
  amount?: number;
  unit?: string;
  /** Sales / purchase ledger the line is allocated to. */
  ledger?: string;
  hsn_code?: string;
  gst_rate?: number;
  godown?: string;
  batch?: string;
}

export interface VoucherInput {
  voucher_type: VoucherType;
  date: string; // YYYY-MM-DD
  entries: VoucherEntryInput[];
  inventory_entries?: InventoryEntryInput[];
  party_ledger?: string;
  narration?: string;
  voucher_number?: string;
  idempotency_key?: string;
}

export interface NormalizedInventoryEntry extends InventoryEntryInput {
  rate: number;
  amount: number;
  unit: string;
  ledger: string;
}

export type NormalizedVoucher = VoucherInput & {
  total: number;
  inventory_entries?: NormalizedInventoryEntry[];
};

export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,64}$/;

export function refTag(key: string): string {
  return "[ref:" + key + "]";
}

export function validateName(label: string, value: string): string {
  const v = (value ?? "").trim();
  if (!v) throw new TallyError("VALIDATION", label + " must not be empty.");
  if (v.length > 200) throw new TallyError("VALIDATION", label + " is too long (max 200 characters).");
  if (/[\u0000-\u001F]/.test(v)) throw new TallyError("VALIDATION", label + " contains control characters.");
  return v;
}

function toPaise(amount: number): number {
  return Math.round(amount * 100);
}

function checkMoney(label: string, n: unknown): number {
  if (!(typeof n === "number" && Number.isFinite(n) && n > 0)) throw new TallyError("VALIDATION", label + " must be a positive number.");
  if (Math.abs(toPaise(n) - n * 100) > 1e-6) throw new TallyError("VALIDATION", label + " has more than 2 decimal places.");
  return n;
}

/** Stock moves OUT for Sales / Debit Note (purchase return); IN for Purchase / Credit Note (sales return). */
export function inventoryDirection(t: VoucherType): "out" | "in" {
  return t === "Sales" || t === "Debit Note" ? "out" : "in";
}

export function isInventoryVoucherType(t: string): boolean {
  return (INVENTORY_VOUCHER_TYPES as readonly string[]).includes(t);
}

function validateBills(label: string, entry: VoucherEntryInput, voucherDate: string): BillAllocationInput[] | undefined {
  const bills = entry.bill_allocations;
  if (!bills || bills.length === 0) return undefined;
  if (bills.length > 50) throw new TallyError("VALIDATION", label + ".bill_allocations: max 50 allocations.");
  let sum = 0;
  const out = bills.map((b, j) => {
    const l = label + ".bill_allocations[" + j + "]";
    if (!(BILL_TYPES as readonly string[]).includes(b.type)) throw new TallyError("VALIDATION", l + ".type must be one of " + BILL_TYPES.join(", ") + ".");
    const name = b.type === "On Account" ? (b.name ? validateName(l + ".name", b.name) : undefined) : validateName(l + ".name", b.name ?? "");
    const amount = b.amount === undefined && bills.length === 1 ? entry.amount : checkMoney(l + ".amount", b.amount);
    sum += toPaise(amount);
    if (b.credit_days !== undefined && !(Number.isInteger(b.credit_days) && b.credit_days >= 0 && b.credit_days <= 3650)) {
      throw new TallyError("VALIDATION", l + ".credit_days must be a whole number of days (0-3650).");
    }
    if (b.due_date !== undefined) {
      if (!isValidIsoDate(b.due_date)) throw new TallyError("VALIDATION", l + ".due_date must be YYYY-MM-DD.");
      if (b.due_date < voucherDate) throw new TallyError("VALIDATION", l + ".due_date must be on or after the voucher date.");
    }
    if ((b.credit_days !== undefined || b.due_date !== undefined) && b.type !== "New Ref") {
      throw new TallyError("VALIDATION", l + ": credit_days / due_date only apply to 'New Ref' bills.");
    }
    return { type: b.type, name, amount, credit_days: b.credit_days, due_date: b.due_date };
  });
  if (sum !== toPaise(entry.amount)) {
    throw new TallyError(
      "VALIDATION",
      label + ".bill_allocations total " + (sum / 100).toFixed(2) + " must equal the entry amount " + entry.amount.toFixed(2) + ".",
    );
  }
  return out;
}

/** Validates a voucher and returns normalized data. Throws TallyError(VALIDATION). */
export function validateVoucher(input: VoucherInput): NormalizedVoucher {
  if (!(VOUCHER_TYPES as readonly string[]).includes(input.voucher_type)) {
    throw new TallyError("VALIDATION", "voucher_type must be one of " + VOUCHER_TYPES.join(", ") + ".");
  }
  if (!isValidIsoDate(input.date)) {
    throw new TallyError("VALIDATION", "Invalid date '" + input.date + "': expected a real calendar date in YYYY-MM-DD format.");
  }
  const inv = input.inventory_entries ?? [];
  if (inv.length && !isInventoryVoucherType(input.voucher_type)) {
    throw new TallyError("VALIDATION", "inventory_entries are only supported on " + INVENTORY_VOUCHER_TYPES.join(", ") + " vouchers.");
  }
  if (inv.length > 200) throw new TallyError("VALIDATION", "Too many inventory_entries (max 200).");
  const minEntries = inv.length ? 1 : 2;
  if (!Array.isArray(input.entries) || input.entries.length < minEntries) {
    throw new TallyError(
      "VALIDATION",
      inv.length
        ? "An item invoice needs at least 1 ledger entry (the party, plus any tax ledgers)."
        : "A voucher needs at least 2 ledger entries (one debit and one credit).",
    );
  }
  let dr = 0;
  let cr = 0;
  const entries = input.entries.map((e, i) => {
    const label = "entries[" + i + "]";
    const ledger = validateName(label + ".ledger", e.ledger);
    checkMoney(label + ".amount", e.amount);
    if (e.type === "debit") dr += toPaise(e.amount);
    else if (e.type === "credit") cr += toPaise(e.amount);
    else throw new TallyError("VALIDATION", label + ".type must be 'debit' or 'credit'.");
    const bills = validateBills(label, { ...e, ledger }, input.date);
    return { ledger, type: e.type, amount: e.amount, ...(bills ? { bill_allocations: bills } : {}) };
  });
  let invEntries: NormalizedInventoryEntry[] | undefined;
  if (inv.length) {
    const dir = inventoryDirection(input.voucher_type);
    invEntries = inv.map((x, i) => {
      const l = "inventory_entries[" + i + "]";
      const item = validateName(l + ".item", x.item);
      if (!(typeof x.quantity === "number" && Number.isFinite(x.quantity) && x.quantity > 0)) {
        throw new TallyError("VALIDATION", l + ".quantity must be a positive number.");
      }
      let rate = x.rate;
      let amount = x.amount;
      if (rate !== undefined && !(Number.isFinite(rate) && rate >= 0)) throw new TallyError("VALIDATION", l + ".rate must be >= 0.");
      if (amount === undefined) {
        if (rate === undefined) throw new TallyError("VALIDATION", l + ": pass rate or amount.");
        amount = Math.round(rate * x.quantity * 100) / 100;
      } else {
        checkMoney(l + ".amount", amount);
        if (rate === undefined) rate = Math.round((amount / x.quantity) * 10000) / 10000;
        else if (Math.abs(Math.round(rate * x.quantity * 100) - toPaise(amount)) > 1) {
          throw new TallyError("VALIDATION", l + ": amount " + amount + " != quantity x rate (" + x.quantity + " x " + rate + ").");
        }
      }
      if (!(amount > 0)) throw new TallyError("VALIDATION", l + ": line amount must be positive.");
      if (x.gst_rate !== undefined && !(x.gst_rate >= 0 && x.gst_rate <= 100)) throw new TallyError("VALIDATION", l + ".gst_rate must be 0-100.");
      if (x.hsn_code !== undefined && !/^[0-9A-Za-z]{2,10}$/.test(x.hsn_code)) throw new TallyError("VALIDATION", l + ".hsn_code must be 2-10 letters/digits.");
      if (dir === "out") cr += toPaise(amount);
      else dr += toPaise(amount);
      return {
        ...x,
        item,
        rate,
        amount,
        unit: x.unit ? validateName(l + ".unit", x.unit) : "",
        ledger: x.ledger ? validateName(l + ".ledger", x.ledger) : "",
        godown: x.godown ? validateName(l + ".godown", x.godown) : undefined,
        batch: x.batch ? validateName(l + ".batch", x.batch) : undefined,
      };
    });
  }
  if (dr === 0 || cr === 0) throw new TallyError("VALIDATION", "A voucher needs at least one debit AND one credit entry.");
  if (dr !== cr) {
    throw new TallyError(
      "VALIDATION",
      "Voucher is not balanced: total debit " + (dr / 100).toFixed(2) + " != total credit " + (cr / 100).toFixed(2) + "." +
        (inv.length ? " (Item line amounts count as " + (inventoryDirection(input.voucher_type) === "out" ? "credit" : "debit") + ".)" : ""),
    );
  }
  if (input.idempotency_key !== undefined && !IDEMPOTENCY_KEY_RE.test(input.idempotency_key)) {
    throw new TallyError("VALIDATION", "idempotency_key must be 1-64 chars of letters, digits, '.', '_', ':' or '-'.");
  }
  const narration = (input.narration ?? "").trim();
  if (narration.length > 1000) throw new TallyError("VALIDATION", "narration is too long (max 1000 characters).");
  return {
    ...input,
    entries,
    inventory_entries: invEntries,
    narration,
    party_ledger: input.party_ledger ? validateName("party_ledger", input.party_ledger) : undefined,
    voucher_number: input.voucher_number ? validateName("voucher_number", input.voucher_number) : undefined,
    total: dr / 100,
  };
}

/** Default party ledger per voucher type (the side the counter-party normally sits on). */
export function defaultParty(input: Pick<VoucherInput, "voucher_type" | "entries"> & Partial<VoucherInput>): string | undefined {
  const firstOf = (t: "debit" | "credit") => input.entries.find((e) => e.type === t)?.ledger;
  switch (input.voucher_type) {
    case "Sales":
    case "Payment":
    case "Debit Note":
      return firstOf("debit");
    case "Purchase":
    case "Receipt":
    case "Credit Note":
      return firstOf("credit");
    default:
      return undefined;
  }
}

export function buildNarration(narration: string | undefined, idempotencyKey?: string): string {
  const n = (narration ?? "").trim();
  if (!idempotencyKey) return n;
  return (n ? n + " " : "") + refTag(idempotencyKey);
}

function fmtQty(q: number): string {
  return String(Math.round(q * 10000) / 10000);
}

export function buildBillAllocations(entry: VoucherEntryInput, voucherDate: string): string {
  if (!entry.bill_allocations?.length) return "";
  const isDr = entry.type === "debit";
  return entry.bill_allocations
    .map((b) => {
      const amount = b.amount ?? entry.amount;
      let cp = "";
      if (b.type === "New Ref" && (b.credit_days !== undefined || b.due_date !== undefined)) {
        const due = b.due_date ?? addDays(voucherDate, b.credit_days ?? 0);
        const p = b.credit_days !== undefined && !b.due_date ? b.credit_days + " Days" : isoToTdlDate(due);
        // JD = Tally day number of the due date (verified live on TallyPrime 7.2).
        cp = "<BILLCREDITPERIOD JD=\"" + isoToTallyJd(due) + "\" P=\"" + escapeXml(p) + "\">" + escapeXml(p) + "</BILLCREDITPERIOD>";
      }
      return (
        "<BILLALLOCATIONS.LIST>" +
        (b.name ? "<NAME>" + escapeXml(b.name) + "</NAME>" : "") +
        "<BILLTYPE>" + escapeXml(b.type) + "</BILLTYPE>" + cp +
        "<AMOUNT>" + formatAmount(isDr ? -amount : amount) + "</AMOUNT></BILLALLOCATIONS.LIST>"
      );
    })
    .join("");
}

function ledgerLine(tag: string, e: VoucherEntryInput, date: string, isParty: boolean): string {
  const isDr = e.type === "debit";
  // Tally convention: debit => ISDEEMEDPOSITIVE Yes and a negative AMOUNT.
  return (
    "<" + tag + "><LEDGERNAME>" + escapeXml(e.ledger) + "</LEDGERNAME>" +
    "<ISDEEMEDPOSITIVE>" + (isDr ? "Yes" : "No") + "</ISDEEMEDPOSITIVE>" +
    (isParty ? "<ISPARTYLEDGER>Yes</ISPARTYLEDGER>" : "") +
    "<AMOUNT>" + formatAmount(isDr ? -e.amount : e.amount) + "</AMOUNT>" +
    buildBillAllocations(e, date) +
    "</" + tag + ">"
  );
}

function inventoryLine(x: NormalizedInventoryEntry, type: VoucherType): string {
  const out = inventoryDirection(type) === "out";
  const amt = formatAmount(out ? x.amount : -x.amount);
  const deemed = out ? "No" : "Yes";
  const unit = x.unit ? " " + escapeXml(x.unit) : "";
  const qty = " " + fmtQty(x.quantity) + unit;
  const parts: string[] = [];
  parts.push("<ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>" + escapeXml(x.item) + "</STOCKITEMNAME>");
  parts.push("<ISDEEMEDPOSITIVE>" + deemed + "</ISDEEMEDPOSITIVE>");
  if (x.hsn_code) parts.push("<GSTHSNNAME>" + escapeXml(x.hsn_code) + "</GSTHSNNAME>");
  parts.push("<RATE>" + formatAmount(x.rate) + (x.unit ? "/" + escapeXml(x.unit) : "") + "</RATE>");
  parts.push("<AMOUNT>" + amt + "</AMOUNT><ACTUALQTY>" + qty + "</ACTUALQTY><BILLEDQTY>" + qty + "</BILLEDQTY>");
  if (x.godown || x.batch) {
    parts.push(
      "<BATCHALLOCATIONS.LIST><GODOWNNAME>" + escapeXml(x.godown ?? "Main Location") + "</GODOWNNAME>" +
        "<BATCHNAME>" + escapeXml(x.batch ?? "Primary Batch") + "</BATCHNAME>" +
        "<AMOUNT>" + amt + "</AMOUNT><ACTUALQTY>" + qty + "</ACTUALQTY><BILLEDQTY>" + qty + "</BILLEDQTY></BATCHALLOCATIONS.LIST>",
    );
  }
  parts.push(
    "<ACCOUNTINGALLOCATIONS.LIST><LEDGERNAME>" + escapeXml(x.ledger) + "</LEDGERNAME><ISDEEMEDPOSITIVE>" + deemed +
      "</ISDEEMEDPOSITIVE><AMOUNT>" + amt + "</AMOUNT></ACCOUNTINGALLOCATIONS.LIST>",
  );
  parts.push("</ALLINVENTORYENTRIES.LIST>");
  return parts.join("");
}

export interface VoucherTarget {
  /** Alter an existing voucher identified by MasterID (date + type are of the EXISTING voucher). */
  masterId: number;
  existingDate: string; // YYYY-MM-DD
  existingType: string;
}

/**
 * Build the <VOUCHER> TALLYMESSAGE body. Every dynamic value is XML-escaped.
 * Accounting vouchers use ALLLEDGERENTRIES.LIST; item invoices (inventory_entries) use
 * LEDGERENTRIES.LIST + ALLINVENTORYENTRIES.LIST with ISINVOICE=Yes (verified live on TallyPrime 7.2:
 * ALLLEDGERENTRIES.LIST in invoice view is rejected with EXCEPTIONS=1).
 */
export function buildVoucherMessage(input: VoucherInput, target?: VoucherTarget): string {
  const v = validateVoucher(input);
  if (v.inventory_entries?.some((x) => !x.ledger)) {
    throw new TallyError("VALIDATION", "Every inventory entry needs a sales/purchase ledger (inventory_entries[].ledger).");
  }
  const party = v.party_ledger ?? defaultParty(v);
  const narration = buildNarration(v.narration, v.idempotency_key);
  const type = escapeXml(v.voucher_type);
  const isInvoice = !!v.inventory_entries?.length;
  const view = isInvoice ? "Invoice Voucher View" : "Accounting Voucher View";
  const parts: string[] = [];
  const head = target
    ? "<VOUCHER DATE=\"" + isoToTallyDate(target.existingDate) + "\" TAGNAME=\"MasterID\" TAGVALUE=\"" + target.masterId +
      "\" VCHTYPE=\"" + escapeXml(target.existingType) + "\" ACTION=\"Alter\" OBJVIEW=\"" + view + "\">"
    : "<VOUCHER VCHTYPE=\"" + type + "\" ACTION=\"Create\" OBJVIEW=\"" + view + "\">";
  parts.push(head);
  parts.push("<DATE>" + escapeXml(isoToTallyDate(v.date)) + "</DATE>");
  parts.push("<VOUCHERTYPENAME>" + type + "</VOUCHERTYPENAME>");
  if (v.voucher_number) parts.push("<VOUCHERNUMBER>" + escapeXml(v.voucher_number) + "</VOUCHERNUMBER>");
  if (party) parts.push("<PARTYLEDGERNAME>" + escapeXml(party) + "</PARTYLEDGERNAME>");
  if (narration) parts.push("<NARRATION>" + escapeXml(narration) + "</NARRATION>");
  parts.push("<PERSISTEDVIEW>" + view + "</PERSISTEDVIEW>");
  if (isInvoice) parts.push("<ISINVOICE>Yes</ISINVOICE>");
  const tag = isInvoice ? "LEDGERENTRIES.LIST" : "ALLLEDGERENTRIES.LIST";
  for (const e of v.entries) parts.push(ledgerLine(tag, e, v.date, !!party && e.ledger === party));
  for (const x of v.inventory_entries ?? []) parts.push(inventoryLine(x, v.voucher_type));
  parts.push("</VOUCHER>");
  return parts.join("");
}

/** Partial alter (only the given header fields change; Tally keeps the existing ledger lines - verified live). */
export function buildVoucherHeaderAlterMessage(t: VoucherTarget, changes: { date?: string; narration?: string }): string {
  const parts = [
    "<VOUCHER DATE=\"" + isoToTallyDate(t.existingDate) + "\" TAGNAME=\"MasterID\" TAGVALUE=\"" + t.masterId + "\" VCHTYPE=\"" +
      escapeXml(t.existingType) + "\" ACTION=\"Alter\">",
  ];
  if (changes.date) parts.push("<DATE>" + isoToTallyDate(changes.date) + "</DATE>");
  if (changes.narration !== undefined) parts.push("<NARRATION>" + escapeXml(changes.narration) + "</NARRATION>");
  parts.push("</VOUCHER>");
  return parts.join("");
}

/** Cancel a voucher by MasterID (keeps the voucher number in the series, zeroes its effect - verified live). */
export function buildVoucherCancelMessage(t: VoucherTarget, narration: string): string {
  return (
    "<VOUCHER DATE=\"" + isoToTallyDate(t.existingDate) + "\" TAGNAME=\"MasterID\" TAGVALUE=\"" + t.masterId + "\" VCHTYPE=\"" +
    escapeXml(t.existingType) + "\" ACTION=\"Cancel\"><NARRATION>" + escapeXml(narration) + "</NARRATION></VOUCHER>"
  );
}

/** Build the <LEDGER> TALLYMESSAGE body. Optional fields that are undefined are omitted. */
export function buildLedgerMessage(input: LedgerInput, action: "Create" | "Alter" = "Create"): string {
  const name = escapeXml(validateName("name", input.name));
  const parent = escapeXml(validateName("parent", input.parent));
  const parts: string[] = [];
  parts.push("<LEDGER NAME=\"" + name + "\" ACTION=\"" + action + "\">");
  parts.push("<NAME.LIST><NAME>" + name + "</NAME></NAME.LIST>");
  parts.push("<PARENT>" + parent + "</PARENT>");
  if (input.bill_wise !== undefined || action === "Create") {
    parts.push("<ISBILLWISEON>" + (input.bill_wise ? "Yes" : "No") + "</ISBILLWISEON>");
  }
  if (input.opening_balance !== undefined) {
    if (!Number.isFinite(input.opening_balance) || input.opening_balance < 0) {
      throw new TallyError("VALIDATION", "opening_balance must be a positive number; use opening_balance_type for Dr/Cr.");
    }
    if (input.opening_balance !== 0 || action === "Alter") {
      const t = input.opening_balance_type ?? "Dr";
      parts.push("<OPENINGBALANCE>" + formatAmount(t === "Dr" ? -input.opening_balance : input.opening_balance) + "</OPENINGBALANCE>");
    }
  }
  if (input.gstin) parts.push("<PARTYGSTIN>" + escapeXml(input.gstin.trim()) + "</PARTYGSTIN>");
  if (input.email) parts.push("<EMAIL>" + escapeXml(input.email.trim()) + "</EMAIL>");
  if (input.mobile) parts.push("<LEDGERMOBILE>" + escapeXml(input.mobile.trim()) + "</LEDGERMOBILE>");
  if (input.address?.length) {
    parts.push("<ADDRESS.LIST TYPE=\"String\">" + input.address.map((a) => "<ADDRESS>" + escapeXml(a) + "</ADDRESS>").join("") + "</ADDRESS.LIST>");
  }
  parts.push("</LEDGER>");
  return parts.join("");
}

export const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
