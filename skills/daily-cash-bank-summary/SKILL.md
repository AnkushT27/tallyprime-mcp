---
name: daily-cash-bank-summary
description: "Summarise today's (or a given day's) cash and bank position in TallyPrime: closing balances, receipts, payments and contra transfers, with anything unusual flagged. Use when: The owner asks 'how much cash/bank do we have', 'what came in and went out today', or wants an end-of-day cash book check."
license: MIT
metadata:
  server: tallyprime-mcp
  mcp-prompt: daily_cash_bank_summary
  title: "Daily cash & bank summary"
---

# Daily cash & bank summary

Summarise today's (or a given day's) cash and bank position in TallyPrime: closing balances, receipts, payments and contra transfers, with anything unusual flagged.

## When to use

The owner asks 'how much cash/bank do we have', 'what came in and went out today', or wants an end-of-day cash book check.

Example request: "What's our cash and bank position today, and what were the big payments?"

## Inputs

- `date`: Day to summarise (YYYY-MM-DD). Defaults to today.
- `company`: Tally company name (optional).

## Tools (tallyprime-mcp)

- `tally_discover_setup`
- `tally_list_ledgers`
- `tally_list_vouchers`

## Steps

1. Call tally_discover_setup to get the exact cash and bank ledger names (ledgers.cash, ledgers.bank).
2. Call tally_list_ledgers with group 'Cash-in-Hand' and again with group 'Bank Accounts' for current closing balances.
3. Call tally_list_vouchers with from_date = to_date = the day (limit 500) and keep Receipt, Payment and Contra vouchers that touch a cash/bank ledger.
4. Total inflows (cash/bank debited) and outflows (cash/bank credited) per ledger; list the largest 5 movements with party and narration.
5. Report: opening -> inflows -> outflows -> closing per cash/bank ledger, plus flags (negative cash, a bank in overdraft, large unexplained payments, contra transfers).

## Guardrails

- Read-only workflow: never post vouchers here.
- Balances are {amount, type: Dr|Cr}; a Cr balance on a cash ledger is an error worth flagging.

## Setup

Requires the `tallyprime-mcp` MCP server connected to TallyPrime's XML gateway (default http://localhost:9000). Write steps need the server started with `--allow-writes`. On an unfamiliar company, read `tally://company/context` or call `tally_discover_setup` first.
