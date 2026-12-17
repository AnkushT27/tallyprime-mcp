import type { Group, Ledger, StockItem, Voucher, VoucherTypeInfo, Company, Unit, Godown } from "./tally-client.js";
import { GSTIN_RE } from "./builders.js";
import { daysBetween, findText, hasTag, type OrderedNode, parseAmount, parseOrderedXml, parseTallyReportDate, round2 } from "./xml.js";

/* ------------------------------------------------------------------ */
/* Financial statements                                                */
/* ------------------------------------------------------------------ */

export type FinancialReportKind = "trial_balance" | "profit_and_loss" | "balance_sheet";
export const REPORT_IDS = {
  trial_balance: "Trial Balance",
  profit_and_loss: "Profit and Loss",
  balance_sheet: "Balance Sheet",
} as const;

export interface RawReportRow {
  name: string;
  /** Trial Balance closing debit (positive number) */
  debit: number;
  /** Trial Balance closing credit (positive number) */
  credit: number;
  /** P&L / BS main column, Tally signed (negative = Dr) */
  main: number | null;
  /** P&L / BS sub column, Tally signed */
  sub: number | null;
}

const NAME_TAGS = new Set(["DSPACCNAME", "BSNAME"]);
const AMOUNT_TAGS = new Set(["DSPACCINFO", "PLAMT", "BSAMT"]);

/**
 * Tally exports Trial Balance / P&L / Balance Sheet as a flat sequence of
 * (name, amount) sibling pairs directly under ENVELOPE, e.g.
 *   <DSPACCNAME><DSPDISPNAME>Sales Accounts</DSPDISPNAME></DSPACCNAME>
 *   <DSPACCINFO><DSPCLDRAMT><DSPCLDRAMTA/></DSPCLDRAMT><DSPCLCRAMT><DSPCLCRAMTA>7249.00</DSPCLCRAMTA></DSPCLCRAMT></DSPACCINFO>
 * (P&L uses PLAMT{PLSUBAMT,BSMAINAMT}; Balance Sheet uses BSNAME + BSAMT{BSSUBAMT,BSMAINAMT}).
 */
export function parseReportRows(xml: string): RawReportRow[] {
  const top = parseOrderedXml(xml);
  const env = top.find((n) => n.tag === "ENVELOPE");
  const seq: OrderedNode[] = env ? env.children : top;
  const rows: RawReportRow[] = [];
  let cur: RawReportRow | null = null;
  const num = (s: string) => (s.trim() === "" ? null : parseAmount(s));
  for (const n of seq) {
    if (NAME_TAGS.has(n.tag)) {
      const name = findText(n, "DSPDISPNAME") || n.text;
      cur = { name, debit: 0, credit: 0, main: null, sub: null };
      rows.push(cur);
    } else if (AMOUNT_TAGS.has(n.tag) && cur) {
      if (hasTag(n, "DSPCLDRAMTA") || hasTag(n, "DSPCLCRAMTA")) {
        const dr = num(findText(n, "DSPCLDRAMTA"));
        const cr = num(findText(n, "DSPCLCRAMTA"));
        cur.debit = dr === null ? 0 : round2(Math.abs(dr));
        cur.credit = cr === null ? 0 : round2(Math.abs(cr));
      } else {
        cur.main = num(findText(n, "BSMAINAMT"));
        cur.sub = num(findText(n, "PLSUBAMT") || findText(n, "BSSUBAMT"));
      }
      cur = null;
    }
  }
  return rows;
}

export interface ReportLine {
  name: string;
  kind: "group" | "ledger" | "other";
  parent: string | null;
  level: number;
  [k: string]: unknown;
}

function classifier(groups: Group[], ledgers: Ledger[]) {
  const g = new Map(groups.map((x) => [x.name.toLowerCase(), x]));
  const l = new Map(ledgers.map((x) => [x.name.toLowerCase(), x]));
  return (name: string): { kind: ReportLine["kind"]; parent: string | null } => {
    const k = name.toLowerCase();
    if (g.has(k)) return { kind: "group", parent: g.get(k)!.parent };
    if (l.has(k)) return { kind: "ledger", parent: l.get(k)!.parent };
    return { kind: "other", parent: null };
  };
}

/** Level of each row in an exploded report: a row is nested under the nearest preceding row that is its parent. */
function assignLevels(lines: Array<{ name: string; parent: string | null; kind?: string }>): number[] {
  const stack: string[] = [];
  return lines.map((ln) => {
    // Rows that are neither groups nor ledgers (e.g. "Opening Stock" under Current Assets) nest under the current row.
    if (ln.kind === "other") return stack.length;
    const p = (ln.parent ?? "").toLowerCase();
    while (stack.length && stack[stack.length - 1] !== p) stack.pop();
    const level = stack.length;
    stack.push(ln.name.toLowerCase());
    return level;
  });
}

/**
 * rows: the report rows to show (exploded or not). topRows: the NON-exploded export, whose rows are all
 * top-level - used for totals so nesting heuristics can never double count.
 */
export function buildTrialBalance(rows: RawReportRow[], groups: Group[], ledgers: Ledger[], topRows: RawReportRow[] = rows) {
  const cls = classifier(groups, ledgers);
  const pre = rows.map((r) => ({ ...r, ...cls(r.name) }));
  const levels = rows === topRows ? pre.map(() => 0) : assignLevels(pre);
  const lines = pre.map((r, i) => ({ name: r.name, kind: r.kind, parent: r.parent, level: levels[i], debit: r.debit, credit: r.credit }));
  const top = topRows;
  const totalDr = round2(top.reduce((s, x) => s + x.debit, 0));
  const totalCr = round2(top.reduce((s, x) => s + x.credit, 0));
  const diff = round2(totalDr - totalCr);
  return {
    lines,
    totals: { debit: totalDr, credit: totalCr, difference: diff, balanced: diff === 0 },
    notes:
      diff === 0
        ? []
        : [
            "Trial Balance does not tally by " + Math.abs(diff).toFixed(2) + " (" + (diff > 0 ? "Dr" : "Cr") + " excess). " +
              "In Tally this is usually a 'Difference in opening balances' (e.g. opening stock or ledger opening balances entered without a matching capital/opening entry).",
          ],
  };
}

export function buildProfitAndLoss(rows: RawReportRow[], groups: Group[], ledgers: Ledger[], topRows: RawReportRow[] = rows) {
  const cls = classifier(groups, ledgers);
  const lines = rows.map((r) => {
    const c = cls(r.name.replace(/^(Add|Less)\s*:\s*/i, "").replace(/\s*:\s*$/, ""));
    const isMain = r.main !== null;
    const amt = (isMain ? r.main : r.sub) ?? 0;
    return {
      name: r.name.replace(/\s*:\s*$/, ""),
      kind: c.kind,
      parent: c.parent,
      level: isMain ? 0 : 1,
      amount: round2(Math.abs(amt)),
      // Breakdown lines (e.g. "Less: Closing Stock") are components of their section, not income/expense by themselves.
      side: !isMain || amt === 0 ? null : amt > 0 ? ("income" as const) : ("expense" as const),
    };
  });
  const main = topRows.filter((r) => r.main !== null);
  const income = round2(main.filter((r) => (r.main ?? 0) > 0).reduce((s, r) => s + (r.main ?? 0), 0));
  const expense = round2(-main.filter((r) => (r.main ?? 0) < 0).reduce((s, r) => s + (r.main ?? 0), 0));
  const net = round2(income - expense);
  return {
    lines,
    totals: { income, expenses: expense, net_profit: net, result: net >= 0 ? "profit" : "loss" },
    notes: ["Sections (level 0) carry Tally's main column; level-1 lines are the breakdown (e.g. Opening Stock, Purchases, Closing Stock inside Cost of Sales)."],
  };
}

export function buildBalanceSheet(rows: RawReportRow[], groups: Group[], ledgers: Ledger[], topRows: RawReportRow[] = rows) {
  const cls = classifier(groups, ledgers);
  const lines = rows.map((r) => {
    const c = cls(r.name);
    const isMain = r.main !== null;
    const amt = (isMain ? r.main : r.sub) ?? 0;
    return {
      name: r.name,
      kind: c.kind,
      parent: c.parent,
      level: isMain || r.sub === null ? 0 : 1,
      amount: round2(Math.abs(amt)),
      side: amt === 0 ? null : amt > 0 ? ("liabilities" as const) : ("assets" as const),
    };
  });
  const top = topRows.filter((r) => r.main !== null);
  const liab = round2(top.filter((r) => (r.main ?? 0) > 0).reduce((s, r) => s + (r.main ?? 0), 0));
  const assets = round2(-top.filter((r) => (r.main ?? 0) < 0).reduce((s, r) => s + (r.main ?? 0), 0));
  const diff = round2(assets - liab);
  return {
    lines,
    totals: { liabilities: liab, assets, difference: diff, balanced: diff === 0 },
    notes:
      diff === 0
        ? []
        : ["Balance Sheet differs by " + Math.abs(diff).toFixed(2) + ": Tally shows this as 'Diff. in Opening Balances' (typically opening stock or opening balances without a matching capital entry)."],
  };
}

/* ------------------------------------------------------------------ */
/* Bills receivable / payable + ageing                                 */
/* ------------------------------------------------------------------ */

export interface PendingBill {
  bill_ref: string;
  party: string;
  bill_date: string | null;
  due_date: string | null;
  pending_amount: number;
  pending_type: "Dr" | "Cr" | null;
  tally_overdue_days: number | null;
}

/**
 * "Bills Receivable" / "Bills Payable" export as repeating
 *   <BILLFIXED><BILLDATE>1-Oct-26</BILLDATE><BILLREF>INV-1</BILLREF><BILLPARTY>X</BILLPARTY></BILLFIXED>
 *   <BILLCL>-472.00</BILLCL><BILLDUE>31-Oct-26</BILLDUE><BILLOVERDUE>32</BILLOVERDUE>
 */
export function parseBillsReport(xml: string): PendingBill[] {
  const top = parseOrderedXml(xml);
  const env = top.find((n) => n.tag === "ENVELOPE");
  const seq = env ? env.children : top;
  const out: PendingBill[] = [];
  let cur: PendingBill | null = null;
  for (const n of seq) {
    if (n.tag === "BILLFIXED") {
      cur = {
        bill_ref: findText(n, "BILLREF"),
        party: findText(n, "BILLPARTY"),
        bill_date: parseTallyReportDate(findText(n, "BILLDATE")),
        due_date: null,
        pending_amount: 0,
        pending_type: null,
        tally_overdue_days: null,
      };
      out.push(cur);
    } else if (cur && n.tag === "BILLCL") {
      const a = parseAmount(n.text);
      cur.pending_amount = round2(Math.abs(a));
      cur.pending_type = a === 0 ? null : a < 0 ? "Dr" : "Cr";
    } else if (cur && n.tag === "BILLDUE") {
      cur.due_date = parseTallyReportDate(n.text);
    } else if (cur && n.tag === "BILLOVERDUE") {
      const d = parseInt(n.text, 10);
      cur.tally_overdue_days = Number.isFinite(d) ? d : null;
    }
  }
  return out;
}

export const AGEING_BUCKETS = ["not_due", "1-30", "31-60", "61-90", "90+"] as const;
export type AgeingBucket = (typeof AGEING_BUCKETS)[number];

export function bucketFor(overdueDays: number): AgeingBucket {
  if (overdueDays <= 0) return "not_due";
  if (overdueDays <= 30) return "1-30";
  if (overdueDays <= 60) return "31-60";
  if (overdueDays <= 90) return "61-90";
  return "90+";
}

export function ageBills(bills: PendingBill[], asOf: string, side: "receivable" | "payable") {
  // Receivable bills are Dr (customer owes us); Cr pending on a receivable = advance / on-account credit.
  const normal = side === "receivable" ? "Dr" : "Cr";
  const rows = bills.map((b) => {
    const due = b.due_date ?? b.bill_date;
    const overdue = due ? daysBetween(due, asOf) : 0;
    const signed = b.pending_type === normal ? b.pending_amount : -b.pending_amount;
    return { ...b, side, overdue_days: Math.max(0, overdue), days_since_bill: b.bill_date ? daysBetween(b.bill_date, asOf) : null, bucket: bucketFor(overdue), outstanding: round2(signed) };
  });
  const buckets: Record<AgeingBucket, { count: number; amount: number }> = Object.fromEntries(
    AGEING_BUCKETS.map((k) => [k, { count: 0, amount: 0 }]),
  ) as any;
  const parties = new Map<string, { party: string; bills: number; outstanding: number; overdue_amount: number; oldest_overdue_days: number }>();
  for (const r of rows) {
    buckets[r.bucket].count++;
    buckets[r.bucket].amount = round2(buckets[r.bucket].amount + r.outstanding);
    const p = parties.get(r.party) ?? { party: r.party, bills: 0, outstanding: 0, overdue_amount: 0, oldest_overdue_days: 0 };
    p.bills++;
    p.outstanding = round2(p.outstanding + r.outstanding);
    if (r.overdue_days > 0) p.overdue_amount = round2(p.overdue_amount + r.outstanding);
    p.oldest_overdue_days = Math.max(p.oldest_overdue_days, r.overdue_days);
    parties.set(r.party, p);
  }
  const total = round2(rows.reduce((s, r) => s + r.outstanding, 0));
  const overdue = round2(rows.filter((r) => r.overdue_days > 0).reduce((s, r) => s + r.outstanding, 0));
  return {
    rows: rows.sort((a, b) => b.overdue_days - a.overdue_days || b.outstanding - a.outstanding),
    buckets,
    parties: [...parties.values()].sort((a, b) => b.overdue_amount - a.overdue_amount || b.outstanding - a.outstanding),
    total_outstanding: total,
    total_overdue: overdue,
  };
}

/* ------------------------------------------------------------------ */
/* Group helpers                                                       */
/* ------------------------------------------------------------------ */

/** All group names that are 'root' or (transitively) under it, lower-cased. */
export function groupDescendants(groups: Group[], root: string): Set<string> {
  const out = new Set<string>([root.toLowerCase()]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const g of groups) {
      if (g.parent && out.has(g.parent.toLowerCase()) && !out.has(g.name.toLowerCase())) {
        out.add(g.name.toLowerCase());
        grew = true;
      }
    }
  }
  return out;
}

export function ledgersUnder(groups: Group[], ledgers: Ledger[], root: string): Ledger[] {
  const set = groupDescendants(groups, root);
  return ledgers.filter((l) => set.has(l.parent.toLowerCase()));
}

export type TaxHead = "CGST" | "SGST" | "IGST" | "CESS" | "TDS" | "TCS" | "OTHER";

/** Classify a Duties & Taxes ledger by its GST duty head (if configured) or its name. */
export function taxHeadOf(l: Ledger): TaxHead {
  const head = String(l.gst_duty_head ?? "").toUpperCase();
  const name = l.name.toUpperCase();
  const t = head + " " + name;
  if (/\bCGST\b|CENTRAL TAX/.test(t)) return "CGST";
  if (/\bSGST\b|\bUTGST\b|STATE TAX|SGST\/UTGST/.test(t)) return "SGST";
  if (/\bIGST\b|INTEGRATED TAX/.test(t)) return "IGST";
  if (/\bCESS\b/.test(t)) return "CESS";
  if (/\bTDS\b/.test(t)) return "TDS";
  if (/\bTCS\b/.test(t)) return "TCS";
  return "OTHER";
}

/* ------------------------------------------------------------------ */
/* Setup discovery (zero-config onboarding for an existing company)     */
/* ------------------------------------------------------------------ */

export function financialYearOf(startIso: string | null, today: string): { from: string; to: string } | null {
  if (!startIso) return null;
  const md = startIso.slice(5);
  let y = +today.slice(0, 4);
  if (today.slice(5) < md) y -= 1;
  const from = y + "-" + md;
  const end = new Date(Date.UTC(y + 1, +md.slice(0, 2) - 1, +md.slice(3, 5)) - 86400000).toISOString().slice(0, 10);
  return { from, to: end };
}

export interface SetupInput {
  company: Company | null;
  openCompanies: string[];
  groups: Group[];
  ledgers: Ledger[];
  stock: StockItem[];
  units: Unit[];
  godowns: Godown[];
  voucherTypes: VoucherTypeInfo[];
  today: string;
}

export function buildSetupProfile(x: SetupInput) {
  const names = (ls: Ledger[], n = 50) => ls.map((l) => l.name).sort((a, b) => a.localeCompare(b)).slice(0, n);
  const cash = ledgersUnder(x.groups, x.ledgers, "Cash-in-Hand");
  const bank = [...ledgersUnder(x.groups, x.ledgers, "Bank Accounts"), ...ledgersUnder(x.groups, x.ledgers, "Bank OD A/c")];
  const sales = ledgersUnder(x.groups, x.ledgers, "Sales Accounts");
  const purchase = ledgersUnder(x.groups, x.ledgers, "Purchase Accounts");
  const taxes = ledgersUnder(x.groups, x.ledgers, "Duties & Taxes");
  const debtors = ledgersUnder(x.groups, x.ledgers, "Sundry Debtors");
  const creditors = ledgersUnder(x.groups, x.ledgers, "Sundry Creditors");
  const directExp = ledgersUnder(x.groups, x.ledgers, "Direct Expenses");
  const indirectExp = ledgersUnder(x.groups, x.ledgers, "Indirect Expenses");
  const indirectInc = ledgersUnder(x.groups, x.ledgers, "Indirect Incomes");
  const byHead: Record<string, string[]> = {};
  for (const t of taxes) (byHead[taxHeadOf(t)] ??= []).push(t.name);
  const partyStats = (ls: Ledger[]) => ({
    count: ls.length,
    bill_wise_count: ls.filter((l) => l.is_bill_wise_on === "Yes").length,
    with_gstin: ls.filter((l) => !!l.gstin).length,
    invalid_gstin: ls.filter((l) => l.gstin && !GSTIN_RE.test(String(l.gstin))).map((l) => l.name).slice(0, 20),
    sample: names(ls, 15),
  });
  const vtBase = new Map<string, string[]>();
  for (const t of x.voucherTypes) {
    const base = t.parent && t.parent !== t.name ? t.parent : t.name;
    if (!vtBase.has(base)) vtBase.set(base, []);
    vtBase.get(base)!.push(t.name);
  }
  const pick = (ls: Ledger[], prefer: RegExp) => ls.find((l) => prefer.test(l.name))?.name ?? (ls.length === 1 ? ls[0].name : ls[0]?.name ?? null);
  const warnings: string[] = [];
  if (!sales.length) warnings.push("No ledger under 'Sales Accounts' - create one before posting sales.");
  if (!purchase.length) warnings.push("No ledger under 'Purchase Accounts'.");
  if (!byHead.CGST && !byHead.SGST && !byHead.IGST) warnings.push("No GST tax ledgers (CGST/SGST/IGST) found under 'Duties & Taxes'; GST invoices will need them.");
  if (sales.length && sales.every((l) => l.affects_stock !== "Yes") && x.stock.length) {
    warnings.push("Sales ledgers do not have 'Inventory values are affected' = Yes; item invoices still work, but accounting-mode invoices will not move stock.");
  }
  const fy = financialYearOf(x.company?.starting_from ?? null, x.today);
  return {
    company: x.company
      ? {
          name: x.company.name,
          financial_year_start: x.company.starting_from,
          books_from: x.company.books_from,
          current_financial_year: fy,
          last_voucher_date: x.company.last_voucher_date ?? null,
        }
      : null,
    open_companies: x.openCompanies,
    ledgers: {
      cash: names(cash),
      bank: names(bank),
      sales: names(sales),
      purchase: names(purchase),
      direct_expenses: names(directExp, 25),
      indirect_expenses: names(indirectExp, 25),
      indirect_incomes: names(indirectInc, 25),
    },
    tax_ledgers: {
      CGST: byHead.CGST ?? [],
      SGST: byHead.SGST ?? [],
      IGST: byHead.IGST ?? [],
      CESS: byHead.CESS ?? [],
      TDS: byHead.TDS ?? [],
      TCS: byHead.TCS ?? [],
      other: byHead.OTHER ?? [],
    },
    parties: { sundry_debtors: partyStats(debtors), sundry_creditors: partyStats(creditors) },
    inventory: {
      stock_item_count: x.stock.length,
      units: x.units.map((u) => u.name),
      godowns: x.godowns.map((g) => g.name),
      sample_items: x.stock
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, 15)
        .map((s) => ({ name: s.name, unit: s.base_unit, closing_quantity: s.closing_quantity, stock_group: s.parent })),
    },
    voucher_types: Object.fromEntries([...vtBase.entries()].filter(([k]) => /^(Sales|Purchase|Receipt|Payment|Journal|Contra|Credit Note|Debit Note)$/.test(k))),
    suggested_defaults: {
      cash_ledger: pick(cash, /^cash$/i),
      bank_ledger: pick(bank, /./),
      sales_ledger: pick(sales, /^sales$|sales/i),
      purchase_ledger: pick(purchase, /^purchase$|purchase/i),
      cgst_ledger: byHead.CGST?.[0] ?? null,
      sgst_ledger: byHead.SGST?.[0] ?? null,
      igst_ledger: byHead.IGST?.[0] ?? null,
    },
    counts: { groups: x.groups.length, ledgers: x.ledgers.length },
    warnings,
    next_steps: [
      "Use the exact ledger names above in tally_create_voucher (names are matched case-insensitively).",
      "Call prompts/list (or read tally://workflows/catalog) for ready-made accounting workflows.",
    ],
  };
}

/* ------------------------------------------------------------------ */
/* GST summary                                                         */
/* ------------------------------------------------------------------ */

export interface GstSummaryInput {
  vouchers: Voucher[];
  groups: Group[];
  ledgers: Ledger[];
  voucherTypes: VoucherTypeInfo[];
}

const STANDARD_RATES = [0, 0.1, 0.25, 1.5, 3, 5, 6, 12, 18, 28, 40];

export function buildGstSummary(x: GstSummaryInput) {
  const baseOf = new Map(x.voucherTypes.map((t) => [t.name.toLowerCase(), t.parent && t.parent !== t.name ? t.parent : t.name]));
  const resolveBase = (n: string) => {
    let cur = n;
    for (let i = 0; i < 5; i++) {
      const b = baseOf.get(cur.toLowerCase());
      if (!b || b === cur) break;
      cur = b;
    }
    return cur;
  };
  const sales = new Set(ledgersUnder(x.groups, x.ledgers, "Sales Accounts").map((l) => l.name.toLowerCase()));
  const purchase = new Set(ledgersUnder(x.groups, x.ledgers, "Purchase Accounts").map((l) => l.name.toLowerCase()));
  const taxLedgers = new Map(ledgersUnder(x.groups, x.ledgers, "Duties & Taxes").map((l) => [l.name.toLowerCase(), taxHeadOf(l)]));
  const parties = new Map(
    [...ledgersUnder(x.groups, x.ledgers, "Sundry Debtors"), ...ledgersUnder(x.groups, x.ledgers, "Sundry Creditors")].map((l) => [l.name.toLowerCase(), l]),
  );
  type Bucket = { voucher_count: number; taxable_value: number; cgst: number; sgst: number; igst: number; cess: number; total_tax: number; b2b_count: number; b2c_count: number };
  const empty = (): Bucket => ({ voucher_count: 0, taxable_value: 0, cgst: 0, sgst: 0, igst: 0, cess: 0, total_tax: 0, b2b_count: 0, b2c_count: 0 });
  const sections: Record<"sales" | "credit_notes" | "purchases" | "debit_notes", Bucket> = {
    sales: empty(),
    credit_notes: empty(),
    purchases: empty(),
    debit_notes: empty(),
  };
  const rateWise = new Map<string, { direction: "outward" | "inward"; rate: number; taxable_value: number; tax: number }>();
  const missingGstin = new Map<string, { party: string; vouchers: number; taxable_value: number }>();
  const issues: Array<{ voucher_number: string; date: string; voucher_type: string; party: string | null; master_id: number | null; issue: string }> = [];
  for (const v of x.vouchers) {
    if (v.is_cancelled) continue;
    const base = resolveBase(v.voucher_type);
    const key = base === "Sales" ? "sales" : base === "Credit Note" ? "credit_notes" : base === "Purchase" ? "purchases" : base === "Debit Note" ? "debit_notes" : null;
    if (!key) continue;
    const accSet = key === "sales" || key === "credit_notes" ? sales : purchase;
    let taxable = 0;
    const tax = { CGST: 0, SGST: 0, IGST: 0, CESS: 0 } as Record<string, number>;
    for (const e of v.entries) {
      const n = e.ledger.toLowerCase();
      if (accSet.has(n) || (accSet === sales ? purchase : sales).has(n)) taxable += Math.abs(e.amount);
      else if (taxLedgers.has(n)) {
        const h = taxLedgers.get(n)!;
        if (h in tax) tax[h] += Math.abs(e.amount);
      }
    }
    if (taxable === 0 && v.inventory.length) taxable = v.inventory.reduce((s, i) => s + Math.abs(i.amount), 0);
    const totalTax = tax.CGST + tax.SGST + tax.IGST + tax.CESS;
    const b = sections[key];
    b.voucher_count++;
    b.taxable_value += taxable;
    b.cgst += tax.CGST;
    b.sgst += tax.SGST;
    b.igst += tax.IGST;
    b.cess += tax.CESS;
    b.total_tax += totalTax;
    const party = v.party ? parties.get(v.party.toLowerCase()) : undefined;
    const gstin = party?.gstin ? String(party.gstin) : "";
    if (gstin && GSTIN_RE.test(gstin)) b.b2b_count++;
    else b.b2c_count++;
    const id = { voucher_number: v.voucher_number, date: v.date, voucher_type: v.voucher_type, party: v.party || null, master_id: v.master_id };
    if (v.party && !gstin) {
      const m = missingGstin.get(v.party) ?? { party: v.party, vouchers: 0, taxable_value: 0 };
      m.vouchers++;
      m.taxable_value = round2(m.taxable_value + taxable);
      missingGstin.set(v.party, m);
    }
    if (gstin && !GSTIN_RE.test(gstin)) issues.push({ ...id, issue: "Party GSTIN '" + gstin + "' has an invalid format." });
    if (taxable > 0 && totalTax === 0) issues.push({ ...id, issue: "No GST tax ledger (CGST/SGST/IGST) posted - exempt/nil-rated, or tax breakup missing." });
    if (taxable === 0 && totalTax > 0) issues.push({ ...id, issue: "Tax posted but no sales/purchase ledger found to derive the taxable value." });
    if (Math.abs(tax.CGST - tax.SGST) > 0.01) issues.push({ ...id, issue: "CGST (" + round2(tax.CGST) + ") and SGST (" + round2(tax.SGST) + ") differ - intra-state supplies must split equally." });
    if ((tax.CGST > 0 || tax.SGST > 0) && tax.IGST > 0) issues.push({ ...id, issue: "Both CGST/SGST and IGST on one voucher - check place of supply." });
    if (taxable > 0 && totalTax > 0) {
      const raw = ((tax.CGST + tax.SGST + tax.IGST) / taxable) * 100;
      const rate = STANDARD_RATES.reduce((a, r) => (Math.abs(r - raw) < Math.abs(a - raw) ? r : a), 0);
      if (Math.abs(rate - raw) > 0.6) issues.push({ ...id, issue: "Effective GST rate " + raw.toFixed(2) + "% is not a standard slab." });
      const dir = key === "sales" || key === "credit_notes" ? "outward" : "inward";
      const sign = key === "credit_notes" || key === "debit_notes" ? -1 : 1;
      const rk = dir + ":" + rate;
      const rw = rateWise.get(rk) ?? { direction: dir, rate, taxable_value: 0, tax: 0 };
      rw.taxable_value = round2(rw.taxable_value + sign * taxable);
      rw.tax = round2(rw.tax + sign * (tax.CGST + tax.SGST + tax.IGST));
      rateWise.set(rk, rw);
    }
  }
  for (const b of Object.values(sections)) for (const k of ["taxable_value", "cgst", "sgst", "igst", "cess", "total_tax"] as const) b[k] = round2(b[k]);
  const net = (a: Bucket, c: Bucket) => ({
    taxable_value: round2(a.taxable_value - c.taxable_value),
    cgst: round2(a.cgst - c.cgst),
    sgst: round2(a.sgst - c.sgst),
    igst: round2(a.igst - c.igst),
    cess: round2(a.cess - c.cess),
    total_tax: round2(a.total_tax - c.total_tax),
  });
  const outward = net(sections.sales, sections.credit_notes);
  const inward = net(sections.purchases, sections.debit_notes);
  const missing = [...missingGstin.values()].sort((a, b) => b.taxable_value - a.taxable_value);
  return {
    outward: { ...outward, sales: sections.sales, credit_notes: sections.credit_notes },
    inward_itc: { ...inward, purchases: sections.purchases, debit_notes: sections.debit_notes },
    net_tax_payable: {
      cgst: round2(outward.cgst - inward.cgst),
      sgst: round2(outward.sgst - inward.sgst),
      igst: round2(outward.igst - inward.igst),
      cess: round2(outward.cess - inward.cess),
      total: round2(outward.total_tax - inward.total_tax),
      note: "Indicative GSTR-3B position (outward tax minus books ITC). Real ITC is limited to what appears in GSTR-2B; offset order IGST > CGST > SGST is not applied here.",
    },
    rate_wise: [...rateWise.values()].sort((a, b) => a.direction.localeCompare(b.direction) || a.rate - b.rate),
    parties_missing_gstin: missing,
    issues,
    readiness: {
      gstr1_b2b_ready: sections.sales.b2b_count,
      gstr1_b2c_vouchers: sections.sales.b2c_count,
      issue_count: issues.length,
      status: issues.length === 0 ? "ready" : "needs_review",
    },
  };
}
