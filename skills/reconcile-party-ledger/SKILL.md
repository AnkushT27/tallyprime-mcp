---
name: reconcile-party-ledger
description: "Reconcile a customer or supplier account in TallyPrime against the party's statement: balance, voucher history, pending bills and mismatches. Use when: The owner asks to match a party's statement, check what a customer/supplier really owes, or explain a balance difference."
license: MIT
metadata:
  server: tallyprime-mcp
  mcp-prompt: reconcile_party_ledger
  title: "Reconcile a party ledger"
---

# Reconcile a party ledger

Reconcile a customer or supplier account in TallyPrime against the party's statement: balance, voucher history, pending bills and mismatches.

## When to use

The owner asks to match a party's statement, check what a customer/supplier really owes, or explain a balance difference.

Example request: "Reconcile Bench Supplier Beta - their statement says we owe 4,940."

## Inputs

- `party` (required): Party ledger name.
- `from_date`: Statement start YYYY-MM-DD (optional).
- `to_date`: Statement end YYYY-MM-DD (optional).
- `party_balance`: Balance as per the party's statement, e.g. '12500 Dr' (optional).

## Tools (tallyprime-mcp)

- `tally_get_ledger`
- `tally_list_vouchers`
- `tally_get_bill_ageing`

## Steps

1. Call tally_get_ledger for the party (voucher_limit 200, with from_date/to_date) for the balance and voucher history.
2. Call tally_get_bill_ageing with party filter (side 'both') to list pending bills and on-account amounts.
3. Build a running-balance statement (date, voucher type/number, debit, credit, balance).
4. If party_balance is given, compute the difference and look for likely causes: unadjusted receipts (on-account), missing invoices/credit notes, duplicate entries, TDS deductions, date cut-off.
5. Summarise matched vs unmatched items and propose (but do not post) correcting entries.

## Guardrails

- Read-only by default; any correcting voucher must be previewed with dry_run and confirmed.

## Setup

Requires the `tallyprime-mcp` MCP server connected to TallyPrime's XML gateway (default http://localhost:9000). Write steps need the server started with `--allow-writes`. On an unfamiliar company, read `tally://company/context` or call `tally_discover_setup` first.
