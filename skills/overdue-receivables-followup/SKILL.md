---
name: overdue-receivables-followup
description: "Find overdue customer bills with ageing buckets (1-30, 31-60, 61-90, 90+ days) and draft polite payment follow-up messages per customer. Use when: The owner asks who owes money, which invoices are overdue, or wants payment reminder messages for customers."
license: MIT
metadata:
  server: tallyprime-mcp
  mcp-prompt: overdue_receivables_followup
  title: "Overdue receivables follow-up"
---

# Overdue receivables follow-up

Find overdue customer bills with ageing buckets (1-30, 31-60, 61-90, 90+ days) and draft polite payment follow-up messages per customer.

## When to use

The owner asks who owes money, which invoices are overdue, or wants payment reminder messages for customers.

Example request: "Which customers are overdue by more than 30 days? Draft WhatsApp reminders."

## Inputs

- `min_overdue_days`: Only include bills overdue by at least this many days (default 1).
- `as_of_date`: Ageing date YYYY-MM-DD (default today).
- `company`: Tally company name (optional).

## Tools (tallyprime-mcp)

- `tally_get_bill_ageing`
- `tally_get_outstanding`
- `tally_get_ledger`

## Steps

1. Call tally_get_bill_ageing with side 'receivable' (and min_overdue_days / as_of_date if given).
2. If it returns no bills, fall back to tally_get_outstanding (ledger-level balances) and say bill-wise tracking is off for those parties.
3. Group bills per party: total overdue, oldest overdue days, bill refs with dates and amounts. Sort by overdue amount.
4. For the top parties call tally_get_ledger (voucher_limit 10) to check for recent receipts or credit notes not yet adjusted against bills.
5. Draft one short, polite reminder per party (bill refs, amounts, due dates, total) - escalate tone only for 61-90 and 90+ buckets.

## Guardrails

- Do not send messages yourself; present drafts for the owner to approve.
- Never post receipts in this workflow.

## Setup

Requires the `tallyprime-mcp` MCP server connected to TallyPrime's XML gateway (default http://localhost:9000). Write steps need the server started with `--allow-writes`. On an unfamiliar company, read `tally://company/context` or call `tally_discover_setup` first.
