---
name: create-gst-sales-invoice
description: "Create a GST sales invoice with stock items in TallyPrime: resolve the customer, items, sales ledger and CGST/SGST or IGST ledgers, preview with dry_run, then post so stock and receivables update. Use when: The owner asks to bill a customer, raise an invoice, or record a sale of items with GST."
license: MIT
metadata:
  server: tallyprime-mcp
  mcp-prompt: create_gst_sales_invoice
  title: "Create a GST sales invoice"
---

# Create a GST sales invoice

Create a GST sales invoice with stock items in TallyPrime: resolve the customer, items, sales ledger and CGST/SGST or IGST ledgers, preview with dry_run, then post so stock and receivables update.

## When to use

The owner asks to bill a customer, raise an invoice, or record a sale of items with GST.

Example request: "Bill Sharma Traders for 2 Widgets at 200 each plus 18% GST, 30 days credit."

## Inputs

- `customer` (required): Customer (party) ledger name.
- `items` (required): Items as 'name x qty @ rate' separated by ';' (e.g. 'Widget x 2 @ 200').
- `date`: Invoice date YYYY-MM-DD (default today).
- `gst_rate`: GST % (default 18).
- `interstate`: 'yes' for IGST (inter-state), otherwise CGST+SGST.
- `credit_days`: Credit period in days for the bill reference (bill-wise customers).

## Tools (tallyprime-mcp)

- `tally_discover_setup`
- `tally_list_ledgers`
- `tally_list_stock_items`
- `tally_create_ledger`
- `tally_create_voucher`

## Steps

1. Call tally_discover_setup: note suggested_defaults.sales_ledger, tax_ledgers.CGST / SGST / IGST and units.
2. Find the customer with tally_list_ledgers (group 'Sundry Debtors', search). If missing, ask before creating it with tally_create_ledger (parent 'Sundry Debtors', bill_wise true, gstin if known).
3. Resolve each item with tally_list_stock_items; check closing_quantity covers the quantity.
4. Compute taxable value per line (qty x rate), tax = taxable x rate%: intra-state split equally into CGST and SGST, inter-state all IGST. Round to 2 decimals.
5. Call tally_create_voucher with voucher_type 'Sales', inventory_entries [{item, quantity, rate, ledger: sales ledger, gst_rate, hsn_code?}], entries [customer debit = taxable + tax (with bill_allocations [{type: 'New Ref', name: invoice no, credit_days}] if the customer is bill-wise), CGST credit, SGST credit] and idempotency_key = invoice number, dry_run true.
6. Show the preview (lines, tax, total, warnings) and get confirmation, then call again with dry_run false.
7. Confirm by checking tally_list_stock_items (quantity reduced) and tally_get_ledger for the customer.

## Guardrails

- Always dry_run first and get explicit confirmation before posting.
- Always pass an idempotency_key so a retry never double-posts.
- TallyPrime Educational Mode only accepts dates on the 1st, 2nd or 31st of a month.

## Setup

Requires the `tallyprime-mcp` MCP server connected to TallyPrime's XML gateway (default http://localhost:9000). Write steps need the server started with `--allow-writes`. On an unfamiliar company, read `tally://company/context` or call `tally_discover_setup` first.
