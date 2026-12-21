# Pharmacy dashboard sales periods

`/dashboard` opens **Live** for today's branch business day. One segmented control switches
between **Live** (DevFathom sales only) and **All-time sales** (imported Abuzar history plus
DevFathom sales). A period picker sits next to it with the same choices in both views: Today,
Yesterday, This week, This month, Last month, This year and Custom range; All-time sales adds
All time, which is its default. Weeks start Monday. Business days follow each branch's day-end.

The URL holds `view`, `preset`, `from` and `to`, so refresh, Back and shared links keep the
choice. Only a custom range is pinned to its dates; every other preset moves with the calendar
("This month" opened next month means next month), and `from`/`to` are rewritten to match.

Both views use one layout: the same tiles in the same order and the same branch picker. Every
tile and total covers the chosen period. A period shorter than a week charts the 14 days ending
with it for context, without changing any total. Charts group periods over 93 days by month and
over 1,095 days by year. Stock, reorder and money-owed cards are positions, not period totals:
they always show today and say so when the period does not include today. All-time sales adds a
"Where these sales come from" section that splits the total into imported and DevFathom parts.
Money tiles, the period controls and the sales request exist only for `reports:financial`.

## Optional private import

Native-only environments need no configuration. After reviewing a generated summary, an
operator can configure these **server-only** environment variables in the isolated process:

- `PHARMACY_IMPORTED_TRADE_FILE`: absolute path to a private UTF-8 JSON summary outside Git.
- `PHARMACY_IMPORTED_TRADE_ORGANIZATION_ID`: explicit organization binding.
- `PHARMACY_IMPORTED_TRADE_BRANCH_ID`: explicit branch binding.

No importer, archive database reader, migration or seeded production data is included.
Do not place the file under `public`, `src`, or any committed directory. Keep credentials,
customer details and original source records out of the summary. Restart after changing
configuration; replace summaries atomically. The adapter reads only after financial and
dashboard access checks. The independently configured organization/branch and the file's
identifiers must agree. A different tenant or unassigned branch cannot read the file.
If the file is malformed or its identifiers disagree with the configured binding, the dashboard
asks an administrator to check the import file. It shows no sales totals from that request.

The strict JSON format is:

```text
{
  version: 1,
  organizationId: string,
  branchId: string,
  lastImportedDay: "YYYY-MM-DD",
  days: [
    { date: "YYYY-MM-DD", salesMinor: integer, refundsMinor: integer }
  ]
}
```

Use unique, valid business dates (1900–2099), sorted preferably ascending. All amounts are
nonnegative, safe integer minor units in the organization's currency. Summarize posted sales
into `salesMinor` and historical `sales-return` amounts into `refundsMinor`; report refunds
separately, not subtracted twice from sales. Do not include drafts, voided transactions, margin,
cash variance or other fields. An omitted date means no posted sales or returns that day.
The operator must verify that the source dates match the branch's business-day convention.

`lastImportedDay` is an explicit **inclusive** completeness watermark, not inferred from the
last nonzero row. Every row must be on or before it. In All-time sales only, native sales,
returns, margin and closes for that branch start the next business day. Other branches retain
all native history. Live sales always includes native records only, without the watermark.
Configure the watermark only after reconciling the archive through that day: native entries
on/before it are intentionally excluded in All-time sales, even if absent from the summary.
One configured file binds one branch; multi-branch archive ingestion is outside this adapter.

## Verification

Run the dashboard-period, dashboard-trade, imported-trade, pharmacy-reports and
pharmacy-dashboard-content unit suites. They use synthetic fixtures, without a database.
Verify an imported day, the inclusive watermark, the next native day and an unrelated branch;
confirm separate refunds and null archived margin/cash. Check denied financial access,
unassigned branch and wrong organization before attempting any local archive integration.

Browser acceptance still requires the actual tenant shell at 375/768/1024/1440 in light/dark,
including reduced motion, keyboard/focus, overflow, loading/error/empty/denied states, refresh,
back and shared links. Any demo integration run must first verify every configured database
URL targets 127.0.0.1:55426 and disable external integrations in its own process. Do not reset
or mutate that database for this check.
