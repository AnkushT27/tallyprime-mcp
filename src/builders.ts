import { TallyError } from "./errors.js";
import { escapeXml, formatAmount, isoToTallyDate, isValidIsoDate } from "./xml.js";

export const VOUCHER_TYPES = ["Sales", "Purchase", "Receipt", "Payment", "Journal"] as const;
export type VoucherType = (typeof VOUCHER_TYPES)[number];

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

export interface VoucherEntryInput {
  ledger: string;
  type: "debit" | "credit";
  amount: number;
}

export interface VoucherInput {
  voucher_type: VoucherType;
  date: string; // YYYY-MM-DD
  entries: VoucherEntryInput[];
  party_ledger?: string;
  narration?: string;
  voucher_number?: string;
  idempotency_key?: string;
}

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

/** Validates a voucher and returns normalized data. Throws TallyError(VALIDATION). */
export function validateVoucher(input: VoucherInput): VoucherInput & { total: number } {
  if (!(VOUCHER_TYPES as readonly string[]).includes(input.voucher_type)) {
    throw new TallyError("VALIDATION", "voucher_type must be one of " + VOUCHER_TYPES.join(", ") + ".");
  }
  if (!isValidIsoDate(input.date)) {
    throw new TallyError("VALIDATION", "Invalid date '" + input.date + "': expected a real calendar date in YYYY-MM-DD format.");
  }
  if (!Array.isArray(input.entries) || input.entries.length < 2) {
    throw new TallyError("VALIDATION", "A voucher needs at least 2 ledger entries (one debit and one credit).");
  }
  let dr = 0;
  let cr = 0;
  const entries = input.entries.map((e, i) => {
    const ledger = validateName("entries[" + i + "].ledger", e.ledger);
    if (!(typeof e.amount === "number" && Number.isFinite(e.amount) && e.amount > 0)) {
      throw new TallyError("VALIDATION", "entries[" + i + "].amount must be a positive number.");
    }
    if (Math.abs(toPaise(e.amount) - e.amount * 100) > 1e-6) {
      throw new TallyError("VALIDATION", "entries[" + i + "].amount has more than 2 decimal places.");
    }
    if (e.type === "debit") dr += toPaise(e.amount);
    else if (e.type === "credit") cr += toPaise(e.amount);
    else throw new TallyError("VALIDATION", "entries[" + i + "].type must be 'debit' or 'credit'.");
    return { ledger, type: e.type, amount: e.amount };
  });
  if (dr === 0 || cr === 0) throw new TallyError("VALIDATION", "A voucher needs at least one debit AND one credit entry.");
  if (dr !== cr) {
    throw new TallyError(
      "VALIDATION",
      "Voucher is not balanced: total debit " + (dr / 100).toFixed(2) + " != total credit " + (cr / 100).toFixed(2) + ".",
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
    narration,
    party_ledger: input.party_ledger ? validateName("party_ledger", input.party_ledger) : undefined,
    voucher_number: input.voucher_number ? validateName("voucher_number", input.voucher_number) : undefined,
    total: dr / 100,
  };
}

/** Default party ledger per voucher type (the side the counter-party normally sits on). */
export function defaultParty(input: VoucherInput): string | undefined {
  const firstOf = (t: "debit" | "credit") => input.entries.find((e) => e.type === t)?.ledger;
  switch (input.voucher_type) {
    case "Sales":
    case "Payment":
      return firstOf("debit");
    case "Purchase":
    case "Receipt":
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

/** Build the <VOUCHER> TALLYMESSAGE body. Every dynamic value is XML-escaped. */
export function buildVoucherMessage(input: VoucherInput): string {
  const v = validateVoucher(input);
  const party = v.party_ledger ?? defaultParty(v);
  const narration = buildNarration(v.narration, v.idempotency_key);
  const type = escapeXml(v.voucher_type);
  const parts: string[] = [];
  parts.push("<VOUCHER VCHTYPE=\"" + type + "\" ACTION=\"Create\" OBJVIEW=\"Accounting Voucher View\">");
  parts.push("<DATE>" + escapeXml(isoToTallyDate(v.date)) + "</DATE>");
  parts.push("<VOUCHERTYPENAME>" + type + "</VOUCHERTYPENAME>");
  if (v.voucher_number) parts.push("<VOUCHERNUMBER>" + escapeXml(v.voucher_number) + "</VOUCHERNUMBER>");
  if (party) parts.push("<PARTYLEDGERNAME>" + escapeXml(party) + "</PARTYLEDGERNAME>");
  if (narration) parts.push("<NARRATION>" + escapeXml(narration) + "</NARRATION>");
  parts.push("<PERSISTEDVIEW>Accounting Voucher View</PERSISTEDVIEW>");
  for (const e of v.entries) {
    const isDr = e.type === "debit";
    // Tally convention: debit => ISDEEMEDPOSITIVE Yes and a negative AMOUNT.
    parts.push(
      "<ALLLEDGERENTRIES.LIST><LEDGERNAME>" + escapeXml(e.ledger) + "</LEDGERNAME>" +
        "<ISDEEMEDPOSITIVE>" + (isDr ? "Yes" : "No") + "</ISDEEMEDPOSITIVE>" +
        "<AMOUNT>" + formatAmount(isDr ? -e.amount : e.amount) + "</AMOUNT></ALLLEDGERENTRIES.LIST>",
    );
  }
  parts.push("</VOUCHER>");
  return parts.join("");
}

/** Build the <LEDGER> TALLYMESSAGE body. */
export function buildLedgerMessage(input: LedgerInput, action: "Create" | "Alter" = "Create"): string {
  const name = escapeXml(validateName("name", input.name));
  const parent = escapeXml(validateName("parent", input.parent));
  const parts: string[] = [];
  parts.push("<LEDGER NAME=\"" + name + "\" ACTION=\"" + action + "\">");
  parts.push("<NAME.LIST><NAME>" + name + "</NAME></NAME.LIST>");
  parts.push("<PARENT>" + parent + "</PARENT>");
  parts.push("<ISBILLWISEON>" + (input.bill_wise ? "Yes" : "No") + "</ISBILLWISEON>");
  if (input.opening_balance !== undefined && input.opening_balance !== 0) {
    if (!Number.isFinite(input.opening_balance) || input.opening_balance < 0) {
      throw new TallyError("VALIDATION", "opening_balance must be a positive number; use opening_balance_type for Dr/Cr.");
    }
    const t = input.opening_balance_type ?? "Dr";
    parts.push("<OPENINGBALANCE>" + formatAmount(t === "Dr" ? -input.opening_balance : input.opening_balance) + "</OPENINGBALANCE>");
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
