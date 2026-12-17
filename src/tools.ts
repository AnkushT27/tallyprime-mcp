import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  BILL_TYPES,
  buildLedgerMessage,
  buildNarration,
  buildVoucherCancelMessage,
  buildVoucherHeaderAlterMessage,
  buildVoucherMessage,
  defaultParty,
  GSTIN_RE,
  inventoryDirection,
  refTag,
  validateName,
  validateVoucher,
  VOUCHER_TYPES,
  type LedgerInput,
  type NormalizedInventoryEntry,
  type VoucherInput,
  type VoucherType,
} from "./builders.js";
import { TallyError } from "./errors.js";
import {
  ageBills,
  buildBalanceSheet,
  buildGstSummary,
  buildProfitAndLoss,
  buildSetupProfile,
  buildTrialBalance,
  groupDescendants,
  ledgersUnder,
  parseBillsReport,
  parseReportRows,
  REPORT_IDS,
  taxHeadOf,
} from "./reports.js";
import { registerSkills, SKILLS_EXTENSION } from "./skills.js";
import { buildImportEnvelope, type ImportResult, type Ledger, TallyClient, type Voucher } from "./tally-client.js";
import { registerWorkflows } from "./workflows.js";
import { drCr, isValidIsoDate, round2, todayIso } from "./xml.js";
import { VERSION } from "./version.js";

export { groupDescendants };

export interface ToolsConfig {
  allowWrites: boolean;
}

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .refine(isValidIsoDate, "Not a real calendar date");
const companyArg = z
  .string()
  .min(1)
  .max(200)
  .optional()
  .describe("Company name as shown in TallyPrime. Defaults to TALLY_COMPANY or the single open company.");

function ok(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function fail(code: string, message: string, details?: unknown): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: { code, message, ...(details ? { details } : {}) } }, null, 2) }],
  };
}

function wrap<A>(fn: (args: A) => Promise<CallToolResult>): (args: A) => Promise<CallToolResult> {
  return async (args: A) => {
    try {
      return await fn(args);
    } catch (e: any) {
      if (e instanceof TallyError) return fail(e.code, e.message, e.details);
      return fail("INTERNAL", e?.message ?? String(e));
    }
  };
}

/** Simple async mutex so check-then-write sequences are atomic within this process. */
class Mutex {
  private p: Promise<void> = Promise.resolve();
  async run<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((r) => (release = r));
    const prev = this.p;
    this.p = prev.then(() => next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

const eq = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

function balance(signed: number) {
  return drCr(signed);
}

function formatLedger(l: Ledger) {
  const { name, parent, opening_balance, closing_balance, ...rest } = l;
  return { name, parent, opening_balance: balance(opening_balance), closing_balance: balance(closing_balance), ...rest };
}

function formatVoucher(v: Voucher) {
  const total = round2(v.entries.filter((e) => e.amount < 0).reduce((s, e) => s - e.amount, 0));
  return {
    date: v.date,
    voucher_type: v.voucher_type,
    voucher_number: v.voucher_number,
    party: v.party || null,
    narration: v.narration || null,
    amount: total,
    master_id: v.master_id,
    guid: v.guid,
    ...(v.is_cancelled ? { is_cancelled: true } : {}),
    entries: v.entries.map((e) => ({
      ledger: e.ledger,
      ...balance(e.amount),
      ...(e.bill_allocations?.length
        ? { bill_allocations: e.bill_allocations.map((b) => ({ name: b.name, bill_type: b.bill_type, ...balance(b.amount) })) }
        : {}),
    })),
    ...(v.inventory.length
      ? {
          inventory: v.inventory.map((i) => ({
            item: i.item,
            quantity: i.quantity,
            unit: i.unit,
            rate: i.rate || null,
            amount: round2(Math.abs(i.amount)),
            direction: i.amount < 0 ? "in" : "out",
            ledger: i.ledger,
            godown: i.godown,
          })),
        }
      : {}),
  };
}

const billAllocationSchema = z.object({
  type: z.enum(BILL_TYPES).describe("'New Ref' = new bill (invoice), 'Agst Ref' = settle an existing bill, 'Advance', 'On Account'."),
  name: z.string().min(1).max(100).optional().describe("Bill reference (e.g. invoice number). Required except for On Account."),
  amount: z.number().positive().optional().describe("Defaults to the entry amount when there is a single allocation."),
  credit_days: z.number().int().min(0).max(3650).optional().describe("New Ref only: credit period in days (sets the due date)."),
  due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isValidIsoDate, "Not a real calendar date").optional().describe("New Ref only: explicit due date."),
});

const entriesSchema = z
  .array(
    z.object({
      ledger: z.string().min(1).max(200),
      type: z.enum(["debit", "credit"]),
      amount: z.number().positive(),
      bill_allocations: z.array(billAllocationSchema).max(50).optional().describe("Bill-wise references for bill-wise party ledgers."),
    }),
  )
  .min(1)
  .max(100);

const inventorySchema = z
  .array(
    z.object({
      item: z.string().min(1).max(200).describe("Stock item name (case-insensitive)."),
      quantity: z.number().positive(),
      rate: z.number().nonnegative().optional().describe("Rate per unit (excl. tax)."),
      amount: z.number().positive().optional().describe("Line taxable value; defaults to quantity x rate."),
      unit: z.string().min(1).max(50).optional().describe("Defaults to the item's base unit."),
      ledger: z.string().min(1).max(200).optional().describe("Sales/purchase ledger for this line; auto-picked when the company has a single one."),
      hsn_code: z.string().regex(/^[0-9A-Za-z]{2,10}$/).optional(),
      gst_rate: z.number().min(0).max(100).optional().describe("GST % for this line; used to cross-check the tax ledger amounts."),
      godown: z.string().min(1).max(200).optional(),
      batch: z.string().min(1).max(200).optional(),
    }),
  )
  .min(1)
  .max(200);

function suggest(names: string[], wanted: string): string[] {
  const w = wanted.toLowerCase();
  const words = w.split(/\s+/).filter((x) => x.length > 2);
  return names
    .filter((n) => {
      const l = n.toLowerCase();
      return l.includes(w) || w.includes(l) || words.some((x) => l.includes(x));
    })
    .slice(0, 5);
}

function importFailure(what: string, r: ImportResult): CallToolResult {
  const msgs = r.lineErrors.length ? r.lineErrors : ["Tally reported ERRORS=" + r.errors + ", EXCEPTIONS=" + r.exceptions + " without details."];
  const hints: string[] = [];
  if (msgs.some((m) => /date/i.test(m))) {
    hints.push(
      "Check the date is inside the company's books period. TallyPrime Educational Mode only accepts voucher dates on the 1st, 2nd and 31st of a month.",
    );
  }
  if (msgs.some((m) => /ledger.*(does not exist|not found)|could not find/i.test(m))) {
    hints.push("Create the missing ledger first (tally_create_ledger) or fix the ledger name.");
  }
  return fail("IMPORT_FAILED", "Tally did not " + what + ": " + msgs.join(" | "), { tally_response: r, hints });
}

export function createServer(client: TallyClient, config: ToolsConfig): McpServer {
  const server = new McpServer(
    { name: "tallyprime-mcp", version: VERSION },
    {
      capabilities: {
        // SEP-2640 Skills over MCP: skills/list + skills/get, skill files served as skill:// resources.
        extensions: { [SKILLS_EXTENSION]: {} },
      },
      instructions:
        "Tools for TallyPrime accounting data via its local XML gateway. Balances are returned as {amount, type: Dr|Cr}. " +
        "On an unfamiliar company call tally_discover_setup first (or read resource tally://company/context) to learn the exact ledger names. " +
        "Ready-made workflows are available as MCP prompts, skills (skills/list) and resource tally://workflows/catalog. " +
        "Always confirm with the user before calling write tools without dry_run. Write tools are " +
        (config.allowWrites ? "ENABLED." : "DISABLED (read-only server); dry_run previews still work."),
    },
  );
  const writeLock = new Mutex();
  const readOnly = { readOnlyHint: true, openWorldHint: false } as const;

  function requireWrites(): CallToolResult | null {
    if (config.allowWrites) return null;
    return fail(
      "WRITES_DISABLED",
      "This TallyPrime MCP server is running in read-only mode, so nothing was written. " +
        "Use dry_run: true to preview, or restart the server with --allow-writes (or TALLY_ALLOW_WRITES=true) to enable writes.",
    );
  }

  server.registerTool(
    "tally_health",
    {
      title: "TallyPrime health check",
      description: "Check that TallyPrime's XML gateway is reachable and list the open companies. Call this first if other tools fail.",
      inputSchema: {},
      annotations: readOnly,
    },
    wrap(async () => {
      const ping = await client.ping();
      const companies = await client.listCompanies();
      return ok({
        tally_url: client.url,
        reachable: ping.reachable,
        server_status: ping.status,
        latency_ms: ping.latencyMs,
        open_companies: companies.map((c) => c.name),
        default_company: client.defaultCompany ?? null,
        writes_enabled: config.allowWrites,
        server_version: VERSION,
        warnings: companies.length === 0 ? ["No company is open in TallyPrime; open one to use the data tools."] : [],
        next_step: "Call tally_discover_setup to learn this company's ledger names, tax ledgers and stock units.",
      });
    }),
  );

  server.registerTool(
    "tally_list_companies",
    {
      title: "List open companies",
      description: "List the companies currently open (loaded) in TallyPrime, with financial year start and books-beginning dates.",
      inputSchema: {},
      annotations: readOnly,
    },
    wrap(async () => {
      const companies = await client.listCompanies();
      return ok({ count: companies.length, companies });
    }),
  );

  server.registerTool(
    "tally_list_ledgers",
    {
      title: "List ledgers",
      description:
        "List ledgers (accounts) with parent group, opening and closing balance (Dr/Cr). Filter by group (includes sub-groups, e.g. 'Sundry Debtors') and/or a name search.",
      inputSchema: {
        company: companyArg,
        group: z.string().min(1).max(200).optional().describe("Only ledgers under this group or its sub-groups."),
        search: z.string().min(1).max(200).optional().describe("Case-insensitive substring match on ledger name."),
        limit: z.number().int().min(1).max(5000).default(200).describe("Max ledgers to return (default 200)."),
      },
      annotations: readOnly,
    },
    wrap(async ({ company, group, search, limit }) => {
      const co = await client.resolveCompany(company);
      let ledgers = await client.listLedgers(co);
      if (group) {
        const groups = await client.listGroups(co);
        const g = groups.find((x) => eq(x.name, group));
        if (!g) {
          throw new TallyError("NOT_FOUND", "Group '" + group + "' not found in " + (co ?? "the active company") + ".", {
            similar_groups: suggest(groups.map((x) => x.name), group),
          });
        }
        const set = groupDescendants(groups, g.name);
        ledgers = ledgers.filter((l) => set.has(l.parent.toLowerCase()));
      }
      if (search) ledgers = ledgers.filter((l) => l.name.toLowerCase().includes(search.toLowerCase()));
      ledgers.sort((a, b) => a.name.localeCompare(b.name));
      return ok({
        company: co ?? null,
        total_matched: ledgers.length,
        returned: Math.min(limit, ledgers.length),
        ledgers: ledgers.slice(0, limit).map(formatLedger),
      });
    }),
  );

  server.registerTool(
    "tally_get_ledger",
    {
      title: "Get ledger details",
      description: "Get one ledger's details (group, balances, GSTIN/contact if set) plus its most recent voucher entries.",
      inputSchema: {
        company: companyArg,
        name: z.string().min(1).max(200).describe("Exact ledger name (case-insensitive)."),
        voucher_limit: z.number().int().min(0).max(500).default(20).describe("How many recent vouchers to include (default 20)."),
        from_date: isoDate.optional().describe("Only vouchers on/after this date (YYYY-MM-DD)."),
        to_date: isoDate.optional().describe("Only vouchers on/before this date (YYYY-MM-DD)."),
      },
      annotations: readOnly,
    },
    wrap(async ({ company, name, voucher_limit, from_date, to_date }) => {
      const co = await client.resolveCompany(company);
      const ledgers = await client.listLedgers(co, true);
      const l = ledgers.find((x) => eq(x.name, name));
      if (!l) {
        throw new TallyError("NOT_FOUND", "Ledger '" + name + "' not found in " + (co ?? "the active company") + ".", {
          similar_ledgers: suggest(ledgers.map((x) => x.name), name),
        });
      }
      let recent: Array<ReturnType<typeof formatVoucher> & { this_ledger: ReturnType<typeof drCr> }> = [];
      if (voucher_limit > 0) {
        const vouchers = await client.listVouchers({ company: co, fromIso: from_date, toIso: to_date });
        recent = vouchers
          .filter((v) => v.entries.some((e) => eq(e.ledger, l.name)))
          .sort((a, b) => b.date.localeCompare(a.date) || (b.master_id ?? 0) - (a.master_id ?? 0))
          .slice(0, voucher_limit)
          .map((v) => {
            const f = formatVoucher(v);
            const signed = v.entries.filter((e) => eq(e.ledger, l.name)).reduce((s, e) => s + e.amount, 0);
            return { ...f, this_ledger: balance(round2(signed)) };
          });
      }
      return ok({ company: co ?? null, ledger: formatLedger(l), recent_vouchers: recent });
    }),
  );

  server.registerTool(
    "tally_list_vouchers",
    {
      title: "List vouchers",
      description: "List vouchers (transactions) with ledger entries, newest first. Filter by date range, voucher type and party.",
      inputSchema: {
        company: companyArg,
        from_date: isoDate.optional().describe("Start date YYYY-MM-DD (inclusive)."),
        to_date: isoDate.optional().describe("End date YYYY-MM-DD (inclusive)."),
        voucher_type: z.string().min(1).max(100).optional().describe("e.g. Sales, Purchase, Receipt, Payment, Journal."),
        party: z.string().min(1).max(200).optional().describe("Case-insensitive substring match on party ledger name."),
        include_cancelled: z.boolean().default(false).describe("Include cancelled vouchers (excluded by default)."),
        limit: z.number().int().min(1).max(5000).default(50).describe("Max vouchers to return (default 50)."),
      },
      annotations: readOnly,
    },
    wrap(async ({ company, from_date, to_date, voucher_type, party, include_cancelled, limit }) => {
      if (from_date && to_date && from_date > to_date) throw new TallyError("VALIDATION", "from_date must be on or before to_date.");
      const co = await client.resolveCompany(company);
      let vouchers = await client.listVouchers({ company: co, fromIso: from_date, toIso: to_date, includeCancelled: include_cancelled });
      if (voucher_type) vouchers = vouchers.filter((v) => eq(v.voucher_type, voucher_type));
      if (party) vouchers = vouchers.filter((v) => v.party.toLowerCase().includes(party.toLowerCase()));
      vouchers.sort((a, b) => b.date.localeCompare(a.date) || (b.master_id ?? 0) - (a.master_id ?? 0));
      return ok({
        company: co ?? null,
        filters: { from_date: from_date ?? null, to_date: to_date ?? null, voucher_type: voucher_type ?? null, party: party ?? null },
        total_matched: vouchers.length,
        returned: Math.min(limit, vouchers.length),
        vouchers: vouchers.slice(0, limit).map(formatVoucher),
      });
    }),
  );

  server.registerTool(
    "tally_list_stock_items",
    {
      title: "List stock items",
      description: "List inventory stock items with stock group, base unit, closing quantity, rate and closing value.",
      inputSchema: {
        company: companyArg,
        search: z.string().min(1).max(200).optional().describe("Case-insensitive substring match on item name."),
        limit: z.number().int().min(1).max(5000).default(200),
      },
      annotations: readOnly,
    },
    wrap(async ({ company, search, limit }) => {
      const co = await client.resolveCompany(company);
      let items = await client.listStockItems(co);
      if (search) items = items.filter((i) => i.name.toLowerCase().includes(search.toLowerCase()));
      items.sort((a, b) => a.name.localeCompare(b.name));
      const totalValue = round2(items.reduce((s, i) => s + Math.abs(i.closing_value), 0));
      return ok({
        company: co ?? null,
        total_matched: items.length,
        returned: Math.min(limit, items.length),
        total_closing_value: totalValue,
        stock_items: items.slice(0, limit).map((i) => ({
          name: i.name,
          stock_group: i.parent,
          base_unit: i.base_unit,
          opening_quantity: i.opening_quantity,
          closing_quantity: i.closing_quantity,
          closing_rate: i.closing_rate || null,
          closing_value: round2(Math.abs(i.closing_value)),
        })),
      });
    }),
  );

  server.registerTool(
    "tally_get_outstanding",
    {
      title: "Receivables & payables",
      description:
        "Summarise outstanding receivables (ledgers under Sundry Debtors) and payables (under Sundry Creditors), including sub-groups, with per-party closing balances and totals.",
      inputSchema: {
        company: companyArg,
        include_zero: z.boolean().default(false).describe("Include parties with a zero balance."),
        limit: z.number().int().min(1).max(5000).default(100).describe("Max parties per side, largest first."),
      },
      annotations: readOnly,
    },
    wrap(async ({ company, include_zero, limit }) => {
      const co = await client.resolveCompany(company);
      const groups = await client.listGroups(co);
      const ledgers = await client.listLedgers(co);
      const side = (root: string, debitIsOutstanding: boolean) => {
        const set = groupDescendants(groups, root);
        const parties = ledgers
          .filter((l) => set.has(l.parent.toLowerCase()))
          .filter((l) => include_zero || l.closing_balance !== 0)
          .map((l) => ({
            name: l.name,
            group: l.parent,
            outstanding: round2(debitIsOutstanding ? -l.closing_balance : l.closing_balance),
            closing_balance: balance(l.closing_balance),
          }))
          .sort((a, b) => b.outstanding - a.outstanding);
        const total = round2(parties.reduce((s, p) => s + p.outstanding, 0));
        return { group: root, party_count: parties.length, total_outstanding: total, parties: parties.slice(0, limit) };
      };
      const receivables = side("Sundry Debtors", true);
      const payables = side("Sundry Creditors", false);
      return ok({
        company: co ?? null,
        note: "Receivable outstanding = Dr balance of debtors; payable outstanding = Cr balance of creditors. Negative values mean advances.",
        receivables,
        payables,
        net_position: round2(receivables.total_outstanding - payables.total_outstanding),
      });
    }),
  );

  server.registerTool(
    "tally_create_ledger",
    {
      title: "Create or alter ledger (write)",
      description:
        "Create a ledger under a parent group. Refuses to overwrite an existing ledger unless allow_alter is true; when altering, every field you omit " +
        "(parent, bill_wise, GSTIN, email, mobile, address, opening balance) is preserved from the existing ledger. Use dry_run: true to preview. Requires --allow-writes.",
      inputSchema: {
        company: companyArg,
        name: z.string().min(1).max(200),
        parent: z.string().min(1).max(200).optional().describe("Parent group, e.g. 'Sundry Debtors', 'Sales Accounts', 'Bank Accounts'. Required when creating."),
        opening_balance: z.number().nonnegative().optional(),
        opening_balance_type: z.enum(["Dr", "Cr"]).optional().describe("Default Dr."),
        bill_wise: z.boolean().optional().describe("Maintain bill-by-bill balances (for parties)."),
        gstin: z.string().max(20).optional(),
        email: z.string().max(200).optional(),
        mobile: z.string().max(30).optional(),
        address: z.array(z.string().max(200)).max(5).optional(),
        allow_alter: z.boolean().default(false).describe("If a ledger with this name exists, alter it (omitted fields are kept) instead of refusing."),
        dry_run: z.boolean().default(false).describe("Validate and preview the XML without writing to Tally."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    wrap(async (args) => {
      if (!args.dry_run) {
        const blocked = requireWrites();
        if (blocked) return blocked;
      }
      return writeLock.run(async () => {
        const name = validateName("name", args.name);
        const co = await client.resolveCompany(args.company);
        const groups = await client.listGroups(co);
        const ledgers = await client.listLedgers(co, true);
        const existing = ledgers.find((l) => eq(l.name, name));
        if (existing && !args.allow_alter) {
          return fail(
            "CONFLICT",
            "Ledger '" + existing.name + "' already exists under '" + existing.parent + "'. Nothing was written. Pass allow_alter: true to modify it.",
            { existing: formatLedger(existing) },
          );
        }
        if (!existing && !args.parent) throw new TallyError("VALIDATION", "parent is required when creating a new ledger.");
        const wantedParent = args.parent ?? existing!.parent;
        const parent = groups.find((g) => eq(g.name, wantedParent));
        if (!parent) {
          throw new TallyError("NOT_FOUND", "Parent group '" + wantedParent + "' does not exist. Nothing was written.", {
            similar_groups: suggest(groups.map((g) => g.name), wantedParent),
          });
        }
        if (args.gstin && !GSTIN_RE.test(args.gstin.trim().toUpperCase())) {
          throw new TallyError("VALIDATION", "gstin '" + args.gstin + "' is not a valid 15-character GSTIN (e.g. 27AAAAA0000A1Z5).");
        }
        const action = existing ? "Alter" : "Create";
        const finalName = existing?.name ?? name;
        let input: LedgerInput;
        const preserved: string[] = [];
        if (existing) {
          // Merge: anything not passed keeps its current value in Tally (never silently reset bill-wise, GSTIN, etc.).
          const keep = <T,>(field: string, given: T | undefined, current: T | undefined): T | undefined => {
            if (given !== undefined) return given;
            if (current !== undefined && current !== "" && !(Array.isArray(current) && current.length === 0)) preserved.push(field);
            return current;
          };
          const ob = existing.opening_balance;
          input = {
            name: finalName,
            parent: parent.name,
            bill_wise: keep("bill_wise", args.bill_wise, existing.is_bill_wise_on ? existing.is_bill_wise_on === "Yes" : undefined),
            gstin: keep("gstin", args.gstin?.trim().toUpperCase(), existing.gstin as string | undefined),
            email: keep("email", args.email, existing.email as string | undefined),
            mobile: keep("mobile", args.mobile, existing.mobile as string | undefined),
            address: keep("address", args.address, existing.address as string[] | undefined),
            opening_balance: args.opening_balance ?? (ob !== 0 ? Math.abs(ob) : undefined),
            opening_balance_type: args.opening_balance !== undefined ? args.opening_balance_type : ob < 0 ? "Dr" : "Cr",
          };
          if (args.opening_balance === undefined && ob !== 0) preserved.push("opening_balance");
          if (!args.parent) preserved.push("parent");
        } else {
          input = { ...args, name: finalName, parent: parent.name, gstin: args.gstin?.trim().toUpperCase() };
        }
        const msg = buildLedgerMessage(input, action);
        const summary = {
          name: finalName,
          parent: parent.name,
          bill_wise: input.bill_wise ?? false,
          gstin: input.gstin ?? null,
          email: input.email ?? null,
          mobile: input.mobile ?? null,
        };
        if (args.dry_run) {
          return ok({
            dry_run: true,
            would: action === "Create" ? "create" : "alter",
            company: co ?? null,
            ledger: summary,
            ...(existing ? { preserved_fields: preserved, existing: formatLedger(existing) } : {}),
            writes_enabled: config.allowWrites,
            xml: buildImportEnvelope("All Masters", co, msg),
          });
        }
        const r = await client.importData("All Masters", co, msg);
        if (!r.ok) return importFailure(action.toLowerCase() + " the ledger", r);
        return ok({
          success: true,
          action: action === "Create" ? "created" : "altered",
          company: co ?? null,
          ledger: summary,
          ...(existing ? { preserved_fields: preserved } : {}),
          tally_response: r,
        });
      });
    }),
  );

  server.registerTool(
    "tally_create_voucher",
    {
      title: "Create voucher (write)",
      description:
        "Create a voucher: " + VOUCHER_TYPES.join(", ") + ". Entries must balance (total debit = total credit). " +
        "For an item (GST) invoice pass inventory_entries (stock item, quantity, rate) - stock quantities update in Tally; ledger entries then hold the party and tax ledgers, " +
        "and item amounts count as credit (Sales/Debit Note) or debit (Purchase/Credit Note). Attach bill references with entries[].bill_allocations ('New Ref' with credit_days, 'Agst Ref' to settle). " +
        "Pass an idempotency_key so retries never create duplicates (stored in the narration as [ref:KEY]). Use dry_run: true to preview. Requires --allow-writes.",
      inputSchema: {
        company: companyArg,
        voucher_type: z.enum(VOUCHER_TYPES),
        date: isoDate.describe("Voucher date YYYY-MM-DD."),
        entries: entriesSchema.describe("Ledger lines; e.g. Sales: debit customer, credit sales account (+ credit CGST/SGST)."),
        inventory_entries: inventorySchema.optional().describe("Item lines for an item invoice (Sales, Purchase, Credit Note, Debit Note)."),
        party_ledger: z.string().min(1).max(200).optional().describe("Party ledger; defaults by voucher type."),
        narration: z.string().max(1000).optional(),
        voucher_number: z.string().min(1).max(100).optional(),
        idempotency_key: z
          .string()
          .regex(/^[A-Za-z0-9._:-]{1,64}$/)
          .optional()
          .describe("Unique key for this voucher (e.g. invoice id). If a (non-cancelled) voucher with this key exists, nothing is created."),
        dry_run: z.boolean().default(false),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    wrap(async (args) => {
      if (!args.dry_run) {
        const blocked = requireWrites();
        if (blocked) return blocked;
      }
      const input: VoucherInput = {
        voucher_type: args.voucher_type,
        date: args.date,
        entries: args.entries,
        inventory_entries: args.inventory_entries,
        party_ledger: args.party_ledger,
        narration: args.narration,
        voucher_number: args.voucher_number,
        idempotency_key: args.idempotency_key,
      };
      const v = validateVoucher(input);
      return writeLock.run(async () => {
        const co = await client.resolveCompany(args.company);
        const hasInv = !!v.inventory_entries?.length;
        const needDetail = hasInv || v.entries.some((e) => e.bill_allocations?.length);
        const ledgers = await client.listLedgers(co, needDetail);
        const byName = (n: string) => ledgers.find((l) => eq(l.name, n));
        const canonical = (n: string) => byName(n)?.name;
        const warnings: string[] = [];
        const names = [...v.entries.map((e) => e.ledger), ...(v.party_ledger ? [v.party_ledger] : []), ...(v.inventory_entries ?? []).map((x) => x.ledger).filter((x): x is string => !!x)];
        const missing = [...new Set(names.filter((n) => !canonical(n)))];
        if (missing.length) {
          throw new TallyError("NOT_FOUND", "Ledger(s) not found: " + missing.map((m) => "'" + m + "'").join(", ") + ". Nothing was written.", {
            suggestions: Object.fromEntries(missing.map((m) => [m, suggest(ledgers.map((l) => l.name), m)])),
          });
        }
        for (const e of v.entries) {
          if (e.bill_allocations?.length && byName(e.ledger)?.is_bill_wise_on !== "Yes") {
            throw new TallyError(
              "VALIDATION",
              "Ledger '" + canonical(e.ledger) + "' does not maintain bill-by-bill balances, so bill_allocations cannot be recorded. " +
                "Enable it with tally_create_ledger { name, bill_wise: true, allow_alter: true } first. Nothing was written.",
            );
          }
        }
        let invEntries: NormalizedInventoryEntry[] | undefined = v.inventory_entries;
        let groups: Awaited<ReturnType<TallyClient["listGroups"]>> | undefined;
        if (hasInv) {
          const items = await client.listStockItems(co);
          groups = await client.listGroups(co);
          const out = inventoryDirection(v.voucher_type) === "out";
          const isSalesSide = v.voucher_type === "Sales" || v.voucher_type === "Credit Note";
          const pool = ledgersUnder(groups, ledgers, isSalesSide ? "Sales Accounts" : "Purchase Accounts");
          const stockPool = pool.filter((l) => l.affects_stock === "Yes");
          const autoLedger = pool.length === 1 ? pool[0].name : stockPool.length === 1 ? stockPool[0].name : undefined;
          let godowns: string[] | undefined;
          invEntries = [];
          for (const [i, x] of (v.inventory_entries as NormalizedInventoryEntry[]).entries()) {
            const item = items.find((s) => eq(s.name, x.item));
            if (!item) {
              throw new TallyError("NOT_FOUND", "Stock item '" + x.item + "' not found. Nothing was written.", {
                similar_items: suggest(items.map((s) => s.name), x.item),
              });
            }
            const ledger = x.ledger ? canonical(x.ledger)! : autoLedger;
            if (!ledger) {
              throw new TallyError(
                "VALIDATION",
                "inventory_entries[" + i + "].ledger is required: this company has " + pool.length + " " + (isSalesSide ? "sales" : "purchase") + " ledgers. Nothing was written.",
                { candidates: pool.map((l) => l.name) },
              );
            }
            if (x.godown) {
              godowns ??= (await client.listGodowns(co)).map((g) => g.name);
              const g = godowns.find((n) => eq(n, x.godown!));
              if (!g) throw new TallyError("NOT_FOUND", "Godown '" + x.godown + "' not found. Nothing was written.", { godowns });
              x.godown = g;
            }
            const unit = x.unit || item.base_unit;
            if (x.unit && item.base_unit && !eq(x.unit, item.base_unit)) warnings.push("inventory_entries[" + i + "]: unit '" + x.unit + "' differs from the item's base unit '" + item.base_unit + "'.");
            if (out && item.closing_quantity < x.quantity) {
              warnings.push("'" + item.name + "' has only " + item.closing_quantity + " " + item.base_unit + " in stock; this sale makes it negative.");
            }
            invEntries.push({ ...x, item: item.name, unit, ledger });
          }
          // GST cross-check (warn only).
          const withRate = invEntries.filter((x) => x.gst_rate !== undefined);
          if (withRate.length) {
            const taxSet = new Map(ledgersUnder(groups, ledgers, "Duties & Taxes").map((l) => [l.name.toLowerCase(), taxHeadOf(l)]));
            const expected = round2(withRate.reduce((s, x) => s + (x.amount * (x.gst_rate ?? 0)) / 100, 0));
            const actual = round2(
              v.entries.filter((e) => ["CGST", "SGST", "IGST"].includes(taxSet.get(e.ledger.toLowerCase()) ?? "")).reduce((s, e) => s + e.amount, 0),
            );
            if (Math.abs(expected - actual) > 1) {
              warnings.push("GST check: item gst_rate implies tax " + expected.toFixed(2) + " but CGST/SGST/IGST ledger entries total " + actual.toFixed(2) + ".");
            }
          }
        }
        const normalized: VoucherInput = {
          ...v,
          entries: v.entries.map((e) => ({ ...e, ledger: canonical(e.ledger)! })),
          inventory_entries: invEntries,
          party_ledger: v.party_ledger ? canonical(v.party_ledger) : undefined,
        };
        if (v.idempotency_key) {
          const tag = refTag(v.idempotency_key);
          const all = await client.listVouchers({ company: co });
          const dup = all.find((x) => x.narration.includes(tag));
          if (dup) {
            return ok({
              success: true,
              created: false,
              duplicate: true,
              message: "A voucher with idempotency_key '" + v.idempotency_key + "' already exists; nothing was created.",
              existing_voucher: formatVoucher(dup),
            });
          }
        }
        const msg = buildVoucherMessage(normalized);
        const summary = {
          voucher_type: v.voucher_type,
          date: v.date,
          party_ledger: normalized.party_ledger ?? defaultParty(normalized) ?? null,
          narration: buildNarration(v.narration, v.idempotency_key) || null,
          total: v.total,
          entries: normalized.entries,
          ...(invEntries?.length ? { inventory_entries: invEntries, mode: "item_invoice" } : {}),
        };
        if (args.dry_run) {
          return ok({
            dry_run: true,
            would: "create",
            company: co ?? null,
            writes_enabled: config.allowWrites,
            voucher: summary,
            warnings,
            xml: buildImportEnvelope("Vouchers", co, msg),
          });
        }
        const r = await client.importData("Vouchers", co, msg);
        if (!r.ok) return importFailure("create the voucher", r);
        return ok({ success: true, created: true, company: co ?? null, master_id: r.lastVchId || null, voucher: summary, warnings, tally_response: r });
      });
    }),
  );
  server.registerTool(
    "tally_alter_voucher",
    {
      title: "Alter voucher (write)",
      description:
        "Alter an existing voucher identified by master_id (or guid): change its date and/or narration (other lines are kept), or replace all ledger entries of an accounting voucher " +
        "(must balance). Item invoices cannot have their lines replaced - cancel and recreate instead. Use dry_run: true to preview. Requires --allow-writes.",
      inputSchema: {
        company: companyArg,
        master_id: z.number().int().positive().optional().describe("Voucher MasterID (from tally_list_vouchers)."),
        guid: z.string().min(8).max(80).optional().describe("Voucher GUID (alternative to master_id)."),
        date: isoDate.optional().describe("New voucher date YYYY-MM-DD."),
        narration: z.string().max(1000).optional().describe("New narration (an existing [ref:KEY] idempotency tag is preserved)."),
        entries: entriesSchema.optional().describe("Replace ALL ledger entries (accounting vouchers only)."),
        party_ledger: z.string().min(1).max(200).optional(),
        dry_run: z.boolean().default(false),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    wrap(async (args) => {
      if (!args.dry_run) {
        const blocked = requireWrites();
        if (blocked) return blocked;
      }
      if (args.master_id === undefined && !args.guid) throw new TallyError("VALIDATION", "Pass master_id or guid.");
      if (args.date === undefined && args.narration === undefined && !args.entries && !args.party_ledger) {
        throw new TallyError("VALIDATION", "Nothing to change: pass date, narration, entries and/or party_ledger.");
      }
      return writeLock.run(async () => {
        const co = await client.resolveCompany(args.company);
        const existing = await client.getVoucher({ company: co, masterId: args.master_id, guid: args.guid });
        if (!existing || existing.master_id === null) throw new TallyError("NOT_FOUND", "Voucher " + (args.master_id ?? args.guid) + " not found. Nothing was changed.");
        if (existing.is_cancelled) throw new TallyError("CONFLICT", "Voucher " + existing.master_id + " is cancelled; it cannot be altered.");
        const target = { masterId: existing.master_id, existingDate: existing.date, existingType: existing.voucher_type };
        const oldRef = /\[ref:[A-Za-z0-9._:-]{1,64}\]/.exec(existing.narration)?.[0];
        let narration = args.narration;
        if (narration !== undefined && oldRef && !narration.includes(oldRef)) narration = (narration.trim() + " " + oldRef).trim();
        let msg: string;
        let mode: "header" | "full";
        if (args.entries || args.party_ledger) {
          if (existing.inventory.length) {
            throw new TallyError("VALIDATION", "Voucher " + existing.master_id + " is an item invoice; its lines cannot be replaced here. Cancel it (tally_cancel_voucher) and create a new one.");
          }
          if (!(VOUCHER_TYPES as readonly string[]).includes(existing.voucher_type)) {
            throw new TallyError("VALIDATION", "Replacing entries is supported for standard voucher types only (" + VOUCHER_TYPES.join(", ") + "); this voucher is '" + existing.voucher_type + "'.");
          }
          const ledgers = await client.listLedgers(co);
          const canonical = (n: string) => ledgers.find((l) => eq(l.name, n))?.name;
          const srcEntries = args.entries ?? existing.entries.map((e) => ({ ledger: e.ledger, type: e.amount < 0 ? ("debit" as const) : ("credit" as const), amount: Math.abs(e.amount) }));
          const names = [...srcEntries.map((e) => e.ledger), ...(args.party_ledger ? [args.party_ledger] : [])];
          const missing = [...new Set(names.filter((n) => !canonical(n)))];
          if (missing.length) throw new TallyError("NOT_FOUND", "Ledger(s) not found: " + missing.map((m) => "'" + m + "'").join(", ") + ". Nothing was changed.");
          const input: VoucherInput = {
            voucher_type: existing.voucher_type as VoucherType,
            date: args.date ?? existing.date,
            entries: srcEntries.map((e) => ({ ...e, ledger: canonical(e.ledger)! })),
            party_ledger: args.party_ledger ? canonical(args.party_ledger) : existing.party || undefined,
            narration: narration ?? existing.narration,
          };
          msg = buildVoucherMessage(input, target);
          mode = "full";
        } else {
          msg = buildVoucherHeaderAlterMessage(target, { date: args.date, narration });
          mode = "header";
        }
        if (args.dry_run) {
          return ok({ dry_run: true, would: "alter", mode, company: co ?? null, existing_voucher: formatVoucher(existing), writes_enabled: config.allowWrites, xml: buildImportEnvelope("Vouchers", co, msg) });
        }
        const r = await client.importData("Vouchers", co, msg);
        if (!r.ok) return importFailure("alter the voucher", r);
        const after = await client.getVoucher({ company: co, masterId: existing.master_id });
        return ok({ success: true, altered: true, mode, company: co ?? null, before: formatVoucher(existing), after: after ? formatVoucher(after) : null, tally_response: r });
      });
    }),
  );

  server.registerTool(
    "tally_cancel_voucher",
    {
      title: "Cancel voucher (write)",
      description:
        "Cancel a voucher by master_id (or guid). Tally keeps the voucher number in the series but removes all its accounting, stock and bill effects. " +
        "Safer than deleting. Use dry_run: true to preview. Requires --allow-writes.",
      inputSchema: {
        company: companyArg,
        master_id: z.number().int().positive().optional(),
        guid: z.string().min(8).max(80).optional(),
        reason: z.string().max(300).optional().describe("Why it is being cancelled (appended to the narration)."),
        dry_run: z.boolean().default(false),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    wrap(async (args) => {
      if (!args.dry_run) {
        const blocked = requireWrites();
        if (blocked) return blocked;
      }
      if (args.master_id === undefined && !args.guid) throw new TallyError("VALIDATION", "Pass master_id or guid.");
      return writeLock.run(async () => {
        const co = await client.resolveCompany(args.company);
        const v = await client.getVoucher({ company: co, masterId: args.master_id, guid: args.guid });
        if (!v || v.master_id === null) throw new TallyError("NOT_FOUND", "Voucher " + (args.master_id ?? args.guid) + " not found. Nothing was changed.");
        if (v.is_cancelled) return ok({ success: true, cancelled: false, already_cancelled: true, company: co ?? null, voucher: formatVoucher(v) });
        const note = "[cancelled" + (args.reason?.trim() ? ": " + args.reason.trim() : "") + "]";
        const narration = ((v.narration ? v.narration + " " : "") + note).slice(0, 1000);
        const target = { masterId: v.master_id, existingDate: v.date, existingType: v.voucher_type };
        const msg = buildVoucherCancelMessage(target, narration);
        if (args.dry_run) {
          return ok({ dry_run: true, would: "cancel", company: co ?? null, voucher: formatVoucher(v), writes_enabled: config.allowWrites, xml: buildImportEnvelope("Vouchers", co, msg) });
        }
        const r = await client.importData("Vouchers", co, msg);
        if (!r.ok) return importFailure("cancel the voucher", r);
        const after = await client.getVoucher({ company: co, masterId: v.master_id });
        if (!after?.is_cancelled) throw new TallyError("TALLY_BAD_RESPONSE", "Tally accepted the cancel request but the voucher is not marked cancelled.", { tally_response: r });
        return ok({ success: true, cancelled: true, company: co ?? null, voucher: formatVoucher(after), tally_response: r });
      });
    }),
  );

  server.registerTool(
    "tally_get_financial_report",
    {
      title: "Financial statements",
      description:
        "Export TallyPrime's built-in Trial Balance, Profit & Loss or Balance Sheet for a period, parsed into structured lines (group/ledger, level) and totals " +
        "(TB debit/credit + difference, P&L income/expenses/net profit, BS assets/liabilities). detailed: true explodes groups into sub-groups/ledgers.",
      inputSchema: {
        company: companyArg,
        report: z.enum(["trial_balance", "profit_and_loss", "balance_sheet"]),
        from_date: isoDate.optional().describe("Period start YYYY-MM-DD (default: Tally's current period start)."),
        to_date: isoDate.optional().describe("Period end / as-on date YYYY-MM-DD (default: Tally's current date)."),
        detailed: z.boolean().default(false).describe("Explode groups into sub-groups and ledgers."),
      },
      annotations: readOnly,
    },
    wrap(async ({ company, report, from_date, to_date, detailed }) => {
      if (from_date && to_date && from_date > to_date) throw new TallyError("VALIDATION", "from_date must be on or before to_date.");
      const co = await client.resolveCompany(company);
      const groups = await client.listGroups(co);
      const ledgers = await client.listLedgers(co);
      const id = REPORT_IDS[report];
      const opts = { company: co, fromIso: from_date, toIso: to_date };
      const topRows = parseReportRows(await client.exportReport(id, opts));
      const rows = detailed ? parseReportRows(await client.exportReport(id, { ...opts, explode: true })) : topRows;
      const built =
        report === "trial_balance"
          ? buildTrialBalance(rows, groups, ledgers, topRows)
          : report === "profit_and_loss"
            ? buildProfitAndLoss(rows, groups, ledgers, topRows)
            : buildBalanceSheet(rows, groups, ledgers, topRows);
      return ok({
        company: co ?? null,
        report: id,
        period: {
          from_date: from_date ?? null,
          to_date: to_date ?? null,
          note: from_date || to_date ? undefined : "Tally's current period (financial year start to the company's current date).",
        },
        ...(([from_date, to_date].filter(Boolean) as string[]).some((d) => ![1, 2, 31].includes(+d.slice(8, 10)))
          ? { educational_mode_note: "TallyPrime Educational Mode silently ignores period dates other than the 1st, 2nd or 31st of a month (licensed TallyPrime accepts any date)." }
          : {}),
        detailed,
        line_count: built.lines.length,
        ...built,
      });
    }),
  );

  server.registerTool(
    "tally_get_bill_ageing",
    {
      title: "Bill-wise ageing (overdue)",
      description:
        "Pending bills (bill-by-bill) from Tally's Bills Receivable / Bills Payable with party, bill ref, bill date, due date, overdue days and pending amount, " +
        "plus ageing buckets (not_due, 1-30, 31-60, 61-90, 90+) and a per-party summary. Only ledgers with bill-wise details on are covered.",
      inputSchema: {
        company: companyArg,
        side: z.enum(["receivable", "payable", "both"]).default("receivable"),
        as_of_date: isoDate.optional().describe("Age bills as of this date (default: today)."),
        party: z.string().min(1).max(200).optional().describe("Case-insensitive substring filter on party name."),
        min_overdue_days: z.number().int().min(0).max(10000).default(0).describe("Only bills overdue by at least this many days."),
        limit: z.number().int().min(1).max(5000).default(200).describe("Max bills per side."),
      },
      annotations: readOnly,
    },
    wrap(async ({ company, side, as_of_date, party, min_overdue_days, limit }) => {
      const co = await client.resolveCompany(company);
      const asOf = as_of_date ?? todayIso();
      const one = async (s: "receivable" | "payable") => {
        const raw = await client.exportReport(s === "receivable" ? "Bills Receivable" : "Bills Payable", { company: co, toIso: as_of_date });
        let bills = parseBillsReport(raw);
        if (party) bills = bills.filter((b) => b.party.toLowerCase().includes(party.toLowerCase()));
        const aged = ageBills(bills, asOf, s);
        const rows = aged.rows.filter((r) => r.overdue_days >= min_overdue_days);
        return {
          total_outstanding: aged.total_outstanding,
          total_overdue: aged.total_overdue,
          bill_count: aged.rows.length,
          buckets: aged.buckets,
          parties: aged.parties,
          returned: Math.min(limit, rows.length),
          bills: rows.slice(0, limit).map((r) => ({
            party: r.party,
            bill_ref: r.bill_ref,
            bill_date: r.bill_date,
            due_date: r.due_date,
            overdue_days: r.overdue_days,
            bucket: r.bucket,
            pending_amount: r.outstanding,
            tally_overdue_days: r.tally_overdue_days,
          })),
        };
      };
      const out: Record<string, unknown> = { company: co ?? null, as_of_date: asOf, bucket_definition: "Days past due date: not_due (<=0), 1-30, 31-60, 61-90, 90+." };
      if (side !== "payable") out.receivable = await one("receivable");
      if (side !== "receivable") out.payable = await one("payable");
      out.note = "Covers parties with 'Maintain balances bill-by-bill' = Yes. Use tally_get_outstanding for ledger-level totals of all parties.";
      return ok(out);
    }),
  );

  server.registerTool(
    "tally_get_gst_summary",
    {
      title: "GST summary (GSTR-1 / 3B readiness)",
      description:
        "Summarise outward supplies (Sales, Credit Notes) and inward supplies (Purchases, Debit Notes) for a period: taxable value and CGST/SGST/IGST/Cess from tax ledger postings, " +
        "rate-wise totals, indicative net GST payable, parties missing GSTIN and vouchers with missing/odd tax breakup. Works even if GST portal filing is not configured in Tally.",
      inputSchema: {
        company: companyArg,
        from_date: isoDate.optional().describe("Default: first day of the current month."),
        to_date: isoDate.optional().describe("Default: today."),
        max_issues: z.number().int().min(0).max(1000).default(100),
      },
      annotations: readOnly,
    },
    wrap(async ({ company, from_date, to_date, max_issues }) => {
      const today = todayIso();
      const from = from_date ?? today.slice(0, 8) + "01";
      const to = to_date ?? today;
      if (from > to) throw new TallyError("VALIDATION", "from_date must be on or before to_date.");
      const co = await client.resolveCompany(company);
      const groups = await client.listGroups(co);
      const ledgers = await client.listLedgers(co, true);
      const voucherTypes = await client.listVoucherTypes(co);
      const vouchers = await client.listVouchers({ company: co, fromIso: from, toIso: to });
      const s = buildGstSummary({ vouchers, groups, ledgers, voucherTypes });
      return ok({
        company: co ?? null,
        period: { from_date: from, to_date: to },
        ...s,
        issues: s.issues.slice(0, max_issues),
        issues_truncated: s.issues.length > max_issues,
        disclaimer: "Books-based summary for review before filing; reconcile ITC with GSTR-2B and verify on the GST portal.",
      });
    }),
  );

  server.registerTool(
    "tally_discover_setup",
    {
      title: "Discover company setup",
      description:
        "Inspect the open Tally company and return what an agent needs to work with existing books without configuration: company & financial year, cash/bank ledgers, " +
        "sales/purchase ledgers, GST/TDS tax ledgers, party group counts (bill-wise, GSTIN), stock units, godowns, sample stock items, voucher types and suggested default ledgers. Call this first on an unfamiliar company.",
      inputSchema: { company: companyArg },
      annotations: readOnly,
    },
    wrap(async ({ company }) => ok(await discoverSetup(client, company))),
  );

  registerWorkflows(server, client, (c) => discoverSetup(c));
  registerSkills(server);

  return server;
}

/** Shared by the tally_discover_setup tool and the tally://company/context resource. */
export async function discoverSetup(client: TallyClient, company?: string) {
  const companies = await client.listCompanies();
  const co = await client.resolveCompany(company);
  if (!co) {
    throw new TallyError("COMPANY_AMBIGUOUS", "Several companies are open: " + companies.map((c) => "'" + c.name + "'").join(", ") + ". Pass company to choose one (or set TALLY_COMPANY).", {
      open_companies: companies.map((c) => c.name),
    });
  }
  const groups = await client.listGroups(co);
  const ledgers = await client.listLedgers(co, true);
  const stock = await client.listStockItems(co);
  const units = await client.listUnits(co);
  const godowns = await client.listGodowns(co);
  const voucherTypes = await client.listVoucherTypes(co);
  return {
    generated_at: new Date().toISOString(),
    tally_url: client.url,
    ...buildSetupProfile({
      company: companies.find((c) => c.name === co) ?? null,
      openCompanies: companies.map((c) => c.name),
      groups,
      ledgers,
      stock,
      units,
      godowns,
      voucherTypes,
      today: todayIso(),
    }),
  };
}

