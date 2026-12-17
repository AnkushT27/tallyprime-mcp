---
name: gst-summary-check
description: "Prepare a GSTR-1 / GSTR-3B readiness summary from TallyPrime books: outward and inward taxable value and CGST/SGST/IGST, rate-wise totals, net payable, and data problems to fix before filing. Use when: The owner asks about GST liability for a month, GSTR-1/3B preparation, or whether the books are ready for GST filing."
license: MIT
metadata:
  server: tallyprime-mcp
  mcp-prompt: gst_summary_check
  title: "GST summary & filing readiness"
---

# GST summary & filing readiness

Prepare a GSTR-1 / GSTR-3B readiness summary from TallyPrime books: outward and inward taxable value and CGST/SGST/IGST, rate-wise totals, net payable, and data problems to fix before filing.

## When to use

The owner asks about GST liability for a month, GSTR-1/3B preparation, or whether the books are ready for GST filing.

Example request: "Are we ready to file GST for November? What's the liability?"

## Inputs

- `from_date`: Return period start YYYY-MM-DD (default: first day of last month).
- `to_date`: Return period end YYYY-MM-DD (default: last day of last month).
- `company`: Tally company name (optional).

## Tools (tallyprime-mcp)

- `tally_discover_setup`
- `tally_get_gst_summary`
- `tally_get_ledger`

## Steps

1. Call tally_discover_setup and check tax_ledgers has CGST/SGST/IGST ledgers; warn if not.
2. Call tally_get_gst_summary for the period.
3. Present outward (sales minus credit notes) and inward ITC (purchases minus debit notes) totals by tax head, rate_wise table and the indicative net_tax_payable.
4. List parties_missing_gstin (B2B invoices need the customer GSTIN in GSTR-1) and each issue with voucher number/date so the owner can fix them.
5. End with a checklist: fix issues -> reconcile ITC with GSTR-2B -> file GSTR-1 -> file GSTR-3B.

## Guardrails

- Read-only workflow.
- This is a books-based summary, not a filed return: always say ITC must be matched with GSTR-2B.

## Setup

Requires the `tallyprime-mcp` MCP server connected to TallyPrime's XML gateway (default http://localhost:9000). Write steps need the server started with `--allow-writes`. On an unfamiliar company, read `tally://company/context` or call `tally_discover_setup` first.
