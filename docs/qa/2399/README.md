# Pharmacy visual reports (#2399)

The screenshots show the isolated Reports component in Chromium with sample responses. The
before images show Sales from #2402. The after images show the new Purchasing tab in the same
frame. No tenant session or customer data was used. The captures omit the app shell.

| Width | Before                                                                      | After                                                                     |
| ----- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| 375   | [Light](charts-before-375-light.jpg) / [Dark](charts-before-375-dark.jpg)   | [Light](charts-after-375-light.jpg) / [Dark](charts-after-375-dark.jpg)   |
| 768   | [Light](charts-before-768-light.jpg) / [Dark](charts-before-768-dark.jpg)   | [Light](charts-after-768-light.jpg) / [Dark](charts-after-768-dark.jpg)   |
| 1024  | [Light](charts-before-1024-light.jpg) / [Dark](charts-before-1024-dark.jpg) | [Light](charts-after-1024-light.jpg) / [Dark](charts-after-1024-dark.jpg) |
| 1440  | [Light](charts-before-1440-light.jpg) / [Dark](charts-before-1440-dark.jpg) | [Light](charts-after-1440-light.jpg) / [Dark](charts-after-1440-dark.jpg) |

All eight reports rendered at these widths in both themes with normal and reduced motion.
Chromium recorded no page errors, console errors or document overflow. The chart values table
opened a detail panel with Enter and closed it with Escape. These checks exercise rendering,
layout and keyboard interaction. They do not exercise authenticated routing, server hydration
or real network failures. PostgreSQL parity, authorization and React tests cover the data, access
and state transitions separately.

## Scope and calculation checks

Each chart, comparison and detail page loads independently. The report reader requires
operational and financial reports access, the Reports module, the signed-in organization
and an active branch in the reader's scope. The custom period limit is 366 inclusive dates
and the scope limit is 100 branches. Each selected branch uses its own day-end history and
the organization's time zone. Details page in groups of 50. Rankings show ten groups, with
up to 5,000 ranked rows in the expanded figures and workbook.

- Sales, returns and profit use completed sales lines, tenders, physical returns, refunds and
  signed margin postings in the selected dates. Profit identifies unposted lines separately.
- Purchasing also requires the Finance and Procurement modules and finance read permission.
  Signed goods-received accrual postings are grouped by posting day and supplier. The chart
  compares these with completed sales. Dispatched return lines show expected supplier credit.
- Stock requires the Inventory and Finance modules and the existing ledger access check.
  Day-end stock includes signed inventory and transit postings through the selected close,
  including unallocated costs. At most 100,001 indexed inventory lines enter the calculation.
  Above 100,000 the reader refuses to show a partial value. The last point, never a sum of
  daily balances, supplies the headline. The category chart uses the same posted evidence.
  Slow sellers rank medicines with completed sales in the selected period by units sold.
  Current sellable balances and fresh stockout alerts supply the separately labelled current
  expiry and shortage views. The expiry windows are cumulative.
- Credit and closed shifts require the Counter module. Each credit branch is read under its
  own row security setting, restored after the query. Collections exclude refund credits.
  Current overdue balances use the same payment and dishonoured cheque rules as Reports.
  The dashboard's 10,000-event guard applies to each branch's aging history. The chart also
  refuses more than 10,000 matching facts. Closed shift variance is the frozen count less
  expected cash. It excludes handover and late-arrival adjustments used in the day close.
- Imported history uses the existing organization- and branch-bound Abuzar summary. It has
  daily sales and refunds only. The source range is shown separately from the selected
  range. A drill shows the daily summary because individual imported bills are unavailable.
  The summary reader validates the configured file before selecting dates. No imported
  amounts are added to the live reports.
