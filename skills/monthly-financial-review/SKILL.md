---
name: monthly-financial-review
description: "Month-end review from TallyPrime: Profit & Loss, Balance Sheet and Trial Balance for the period, key ratios, receivables/payables position and anomalies. Use when: The owner asks how the business did this month/quarter/year, for a P&L or balance sheet, or for a month-end close check."
license: MIT
metadata:
  server: tallyprime-mcp
  mcp-prompt: monthly_financial_review
  title: "Monthly financial review"
---

# Monthly financial review

Month-end review from TallyPrime: Profit & Loss, Balance Sheet and Trial Balance for the period, key ratios, receivables/payables position and anomalies.

## When to use

The owner asks how the business did this month/quarter/year, for a P&L or balance sheet, or for a month-end close check.

Example request: "Give me last month's P&L and balance sheet with anything I should worry about."

## Inputs

- `from_date`: Period start YYYY-MM-DD (default: first day of last month).
- `to_date`: Period end YYYY-MM-DD (default: last day of last month).
- `company`: Tally company name (optional).

## Tools (tallyprime-mcp)

- `tally_get_financial_report`
- `tally_get_outstanding`
- `tally_get_bill_ageing`
- `tally_list_stock_items`

## Steps

1. Call tally_get_financial_report report 'profit_and_loss' for the period: income, expenses, net profit.
2. Call tally_get_financial_report report 'balance_sheet' (to_date = period end) and 'trial_balance' (detailed true) to check the books tally.
3. Call tally_get_outstanding and tally_get_bill_ageing (receivable) for working capital: debtors, creditors, overdue.
4. Call tally_list_stock_items for closing stock value.
5. Report: headline numbers, gross/net margin, top expense heads, cash + bank, debtor days if computable, and anomalies (TB difference, negative stock, suspense balances).

## Guardrails

- Read-only workflow.
- If the Trial Balance shows a difference, explain it (often opening-balance difference) instead of hiding it.

## Setup

Requires the `tallyprime-mcp` MCP server connected to TallyPrime's XML gateway (default http://localhost:9000). Write steps need the server started with `--allow-writes`. On an unfamiliar company, read `tally://company/context` or call `tally_discover_setup` first.
