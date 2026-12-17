import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  buildLedgerMessage,
  buildNarration,
  buildVoucherMessage,
  defaultParty,
  refTag,
  validateName,
  validateVoucher,
  VOUCHER_TYPES,
  type VoucherInput,
} from "./builders.js";
import { TallyError } from "./errors.js";
import { buildImportEnvelope, type Group, type ImportResult, type Ledger, TallyClient, type Voucher } from "./tally-client.js";
import { drCr, isValidIsoDate, round2 } from "./xml.js";
import { VERSION } from "./version.js";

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
    entries: v.entries.map((e) => ({ ledger: e.ledger, ...balance(e.amount) })),
  };
}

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
      instructions:
        "Tools for TallyPrime accounting data via its local XML gateway. Balances are returned as {amount, type: Dr|Cr}. " +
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
        limit: z.number().int().min(1).max(5000).default(50).describe("Max vouchers to return (default 50)."),
      },
      annotations: readOnly,
    },
    wrap(async ({ company, from_date, to_date, voucher_type, party, limit }) => {
      if (from_date && to_date && from_date > to_date) throw new TallyError("VALIDATION", "from_date must be on or before to_date.");
      const co = await client.resolveCompany(company);
      let vouchers = await client.listVouchers({ company: co, fromIso: from_date, toIso: to_date });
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
      title: "Create ledger (write)",
      description:
        "Create a ledger under a parent group. Refuses to overwrite an existing ledger unless allow_alter is true. Use dry_run: true to preview. Requires the server to run with --allow-writes.",
      inputSchema: {
        company: companyArg,
        name: z.string().min(1).max(200),
        parent: z.string().min(1).max(200).describe("Parent group, e.g. 'Sundry Debtors', 'Sales Accounts', 'Bank Accounts'."),
        opening_balance: z.number().nonnegative().optional(),
        opening_balance_type: z.enum(["Dr", "Cr"]).optional().describe("Default Dr."),
        bill_wise: z.boolean().optional().describe("Maintain bill-by-bill balances (for parties)."),
        gstin: z.string().max(20).optional(),
        email: z.string().max(200).optional(),
        mobile: z.string().max(30).optional(),
        address: z.array(z.string().max(200)).max(5).optional(),
        allow_alter: z.boolean().default(false).describe("If a ledger with this name exists, alter it instead of refusing."),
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
        const ledgers = await client.listLedgers(co);
        const parent = groups.find((g) => eq(g.name, args.parent));
        if (!parent) {
          throw new TallyError("NOT_FOUND", "Parent group '" + args.parent + "' does not exist. Nothing was written.", {
            similar_groups: suggest(groups.map((g) => g.name), args.parent),
          });
        }
        const existing = ledgers.find((l) => eq(l.name, name));
        if (existing && !args.allow_alter) {
          return fail(
            "CONFLICT",
            "Ledger '" + existing.name + "' already exists under '" + existing.parent + "'. Nothing was written. Pass allow_alter: true to modify it.",
            { existing: formatLedger(existing) },
          );
        }
        const action = existing ? "Alter" : "Create";
        const finalName = existing?.name ?? name;
        const msg = buildLedgerMessage({ ...args, name: finalName, parent: parent.name }, action);
        if (args.dry_run) {
          return ok({
            dry_run: true,
            would: action === "Create" ? "create" : "alter",
            company: co ?? null,
            ledger: { name: finalName, parent: parent.name },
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
          ledger: { name: finalName, parent: parent.name },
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
        "Create an accounting voucher (Sales, Purchase, Receipt, Payment, Journal). Entries must balance (total debit = total credit). " +
        "Pass an idempotency_key so retries never create duplicates (stored in the narration as [ref:KEY]). Use dry_run: true to preview. Requires --allow-writes.",
      inputSchema: {
        company: companyArg,
        voucher_type: z.enum(VOUCHER_TYPES),
        date: isoDate.describe("Voucher date YYYY-MM-DD."),
        entries: z
          .array(
            z.object({
              ledger: z.string().min(1).max(200),
              type: z.enum(["debit", "credit"]),
              amount: z.number().positive(),
            }),
          )
          .min(2)
          .max(100)
          .describe("Ledger lines; e.g. Sales: debit customer, credit sales account."),
        party_ledger: z.string().min(1).max(200).optional().describe("Party ledger; defaults by voucher type."),
        narration: z.string().max(1000).optional(),
        voucher_number: z.string().min(1).max(100).optional(),
        idempotency_key: z
          .string()
          .regex(/^[A-Za-z0-9._:-]{1,64}$/)
          .optional()
          .describe("Unique key for this voucher (e.g. invoice id). If a voucher with this key exists, nothing is created."),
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
        party_ledger: args.party_ledger,
        narration: args.narration,
        voucher_number: args.voucher_number,
        idempotency_key: args.idempotency_key,
      };
      const v = validateVoucher(input);
      return writeLock.run(async () => {
        const co = await client.resolveCompany(args.company);
        const ledgers = await client.listLedgers(co);
        const canonical = (n: string) => ledgers.find((l) => eq(l.name, n))?.name;
        const names = [...v.entries.map((e) => e.ledger), ...(v.party_ledger ? [v.party_ledger] : [])];
        const missing = [...new Set(names.filter((n) => !canonical(n)))];
        if (missing.length) {
          throw new TallyError("NOT_FOUND", "Ledger(s) not found: " + missing.map((m) => "'" + m + "'").join(", ") + ". Nothing was written.", {
            suggestions: Object.fromEntries(missing.map((m) => [m, suggest(ledgers.map((l) => l.name), m)])),
          });
        }
        const normalized: VoucherInput = {
          ...v,
          entries: v.entries.map((e) => ({ ...e, ledger: canonical(e.ledger)! })),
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
        };
        if (args.dry_run) {
          return ok({
            dry_run: true,
            would: "create",
            company: co ?? null,
            writes_enabled: config.allowWrites,
            voucher: summary,
            xml: buildImportEnvelope("Vouchers", co, msg),
          });
        }
        const r = await client.importData("Vouchers", co, msg);
        if (!r.ok) return importFailure("create the voucher", r);
        return ok({ success: true, created: true, company: co ?? null, master_id: r.lastVchId || null, voucher: summary, tally_response: r });
      });
    }),
  );

  return server;
}
