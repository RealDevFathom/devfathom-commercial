# DEV-503 — Medicines and counter page-load measurement

**Every figure in this document is local, synthetic data, not staging.** Staging timings wait
for the infrastructure hold. Nothing here was measured against AWS, staging or production.

Issue #1276 (DEV-503) reported `/pharmacy/medicines` at 3.2 s and `/pharmacy/counter` at 3.8 s.
The code changes are on develop: ed23e6695 (parallel catalogue loads when the URL names the
selection, one shared request context), the 25-row catalogue pages, and DEV-514 (counter
skeleton of the real layout). This document records the measurement that was still open:
before/after load times and profiling of the server components on develop.

## Summary

**Conclusion:** on local synthetic data no measurable improvement is attributable to
ed23e6695; both commits are equally fast once the server is up, and the cold cost is the
server's start-up route preloading (about 2.3 s).

- On a started server, both pages are usable in about **0.5 s (medicines)** and **0.65 s
  (counter)**, cold browser cache or warm, on both the parent of ed23e6695 and develop
  (local, synthetic data, not staging).
- Only the **first request after `next start`** is slow: about 3.3 s for medicines and
  5.4–5.6 s for the counter here, on both commits. The issue's 3.2 s for medicines is close to
  the medicines figure; its 3.8 s for the counter is not reproduced (5.4–5.6 s cold, 0.6–0.7 s
  on a started server). Most of the cold time is the Next.js server preloading every route
  module at start-up (about 2.3 s), then one-off runtime warm-up, not these pages' queries.
- develop and the parent of ed23e6695 differ by tens of milliseconds, not seconds. On a
  started server, develop's medicines page is usable 24–36 ms later (it ships about
  80 KiB more JavaScript, mainly the catalogue approval queue that (a) did not have), and the
  counter about 40–50 ms earlier (ranges overlap). ed23e6695's parallel path only applies when
  the URL already names branch, source and batch; with 25-row pages and local latency its
  saving does not show.
- **No slow query or waterfall was proven**, so no product code changes. One candidate
  (server prefetch of the counter's branch list) was built and measured: no gain warm, and
  about 0.8 s added to the cold first request. It was reverted. Details below.

## Method

### Environment

| Item      | Value                                                                                  |
| --------- | -------------------------------------------------------------------------------------- |
| Machine   | Ephemeral Linux container, 4 vCPU, 15 GB RAM (local, synthetic data, not staging)      |
| Database  | Private PostgreSQL 16.15 on 127.0.0.1:55676, same in-container host as the app         |
| Roles     | `gate_owner` (migrations) and `gate_runtime` (LOGIN NOSUPERUSER NOBYPASSRLS), as CI    |
| App       | `bun run build`, then `next start` (production), Node 22.23.5, bun 1.4.4               |
| Next.js   | 16.4.2 on the parent commit, 16.4.6 on develop (the server's own banner is checked)    |
| Browser   | Headless Chromium (Chrome for Testing 157.0.8103.78) through Playwright, 1280×720      |
| Commits   | (a) `dd75b2e4`, the parent of ed23e6695; (b) develop `064e8ba0`                        |
| Signed in | The seeded pharmacy E2E administrator (workspace `ADMIN`, the seed's pharmacy modules) |

Each commit had its own database, provisioned exactly as `.github/workflows/qa.yml` provisions
the pharmacy lane: `prisma/prepare-extensions.ts`, `prisma migrate deploy` with that commit's
migrations, runtime grants, `prisma db seed`, then `scripts/seed-pharmacy-e2e.ts` (guarded by
`scripts/pharmacy-e2e-environment.ts`).

### Synthetic data

`scripts/dev503-synthetic-medicines.ts` adds, to the seeded workspace:

- 19,000 catalogue medicines (`Synthmed 00001 10 mg Capsule` …), so the catalogue holds 19,003;
- one 19,000-row staged migration batch, profiled and persisted through the same
  `recordSource → profileTable → persistProfile` path an upload takes, with generated gaps
  (1,117 missing batch, 826 missing expiry, 655 missing MRP: 2,598 open exceptions).

All names, codes and prices are generated. No real customer or product data is used. Both
DEV-503 scripts run only against a disposable database on this machine
(`scripts/dev503-local-database.ts`): they refuse staging-demo mode (`STAGING_DEMO_SEED` or
`DEPLOY_ENV` set), require `PHARMACY_E2E=1`, a loopback host and the pharmacy E2E guard's
disposable name and isolated port, and require `DATABASE_URL` to equal the guarded URL. Both databases received
byte-identical source content (same content hash); the headers are ones both commits' profilers
recognise.

### What is measured

`scripts/dev503-measure-page-loads.ts` loads three URLs:

| URL key         | URL                                                                     |
| --------------- | ----------------------------------------------------------------------- |
| `medicines`     | `/pharmacy/medicines` (default selection: first branch, newest batch)   |
| `medicines p.2` | `/pharmacy/medicines?branchId=…&sourceId=…&batchId=…&page=2` (explicit) |
| `counter`       | `/pharmacy/counter`                                                     |

Metrics, in milliseconds from navigation start, from the browser's own timing APIs:

- **TTFB**: `PerformanceNavigationTiming.responseStart`.
- **LCP**: the last `largest-contentful-paint` entry.
- **Usable**: the first animation frame in which the page's first control is on screen,
  enabled and hydrated by React (it carries React's props). Medicines: the first staged-row
  link. Counter: the opening-cash field, the first step on a counter device with no open
  drawer (each fresh browser context is a new counter device).

Three modes, **median of 7 loads** per URL and mode:

- **Cold (server and browser)**: a new `next start` process and an empty browser cache for
  every load; the first request after the server reports ready.
- **Cold browser**: one server, started, idle for 10 s and primed by two loads of each URL in
  another context; every measured load uses a new browser context (empty HTTP cache).
- **Warm**: one server and one browser context, primed by two loads of each URL.

Session cookies come from one real sign-in and are reused, so no load includes sign-in.

## Before / after

Median of 7 runs, with [min–max]. Local, synthetic data, not staging. (a) = `dd75b2e4`, parent
of ed23e6695; (b) = develop `064e8ba0`.

### Cold: first request after `next start`, empty browser cache

| Page          | Commit | TTFB (ms)        | LCP (ms)         | Usable (ms)      |
| ------------- | ------ | ---------------- | ---------------- | ---------------- |
| medicines     | (a)    | 2827 [2679–3229] | 3280 [3104–3656] | 3339 [3088–3642] |
| medicines     | (b)    | 2888 [2728–3475] | 3296 [3204–3904] | 3316 [3226–3935] |
| medicines p.2 | (a)    | 2761 [2722–3511] | 3208 [3180–3940] | 3198 [3160–3940] |
| medicines p.2 | (b)    | 2914 [2809–3098] | 3388 [3256–3564] | 3436 [3275–3572] |
| counter       | (a)    | 2787 [2622–2885] | 5272 [5160–5616] | 5408 [5260–5766] |
| counter       | (b)    | 2928 [2768–3216] | 5480 [5120–5856] | 5634 [5265–6026] |

### Cold browser: started server, empty browser cache

| Page          | Commit | TTFB (ms)  | LCP (ms)      | Usable (ms)   |
| ------------- | ------ | ---------- | ------------- | ------------- |
| medicines     | (a)    | 46 [41–58] | 468 [448–484] | 449 [443–466] |
| medicines     | (b)    | 39 [35–48] | 464 [440–472] | 482 [463–507] |
| medicines p.2 | (a)    | 51 [41–67] | 476 [456–500] | 460 [428–466] |
| medicines p.2 | (b)    | 49 [43–53] | 452 [432–520] | 484 [459–523] |
| counter       | (a)    | 35 [30–41] | 640 [576–756] | 714 [661–816] |
| counter       | (b)    | 44 [34–51] | 588 [556–684] | 670 [636–761] |

### Warm: same server and browser context

| Page          | Commit | TTFB (ms)  | LCP (ms)      | Usable (ms)   |
| ------------- | ------ | ---------- | ------------- | ------------- |
| medicines     | (a)    | 47 [37–57] | 472 [448–500] | 450 [439–463] |
| medicines     | (b)    | 49 [36–52] | 452 [420–476] | 486 [470–505] |
| medicines p.2 | (a)    | 47 [38–64] | 480 [432–528] | 453 [421–516] |
| medicines p.2 | (b)    | 50 [47–64] | 452 [196–480] | 482 [467–495] |
| counter       | (a)    | 34 [30–38] | 620 [564–664] | 664 [598–732] |
| counter       | (b)    | 38 [31–50] | 532 [496–588] | 614 [554–678] |

Medicines' usable time can be a little earlier than its LCP: the row link is usable before a
later, larger paint lands.

Transferred bytes (median, cold browser): medicines 608 KiB on (a), 688 KiB on (b); counter
754 KiB on (a), 765 KiB on (b). Develop's medicines page also renders the catalogue approval
queue, which (a) did not have.

Raw samples: `docs/qa/dev-503/results/base-dd75b2e4.json`,
`docs/qa/dev-503/results/develop-064e8ba0.json` and
`docs/qa/dev-503/results/experiment-counter-prefetch.json`, in the shape
`scripts/dev503-measure-page-loads.ts` writes (`label`, `note`, `next`, `runs`, `summary`,
`results`). They were recorded with an earlier, uncommitted draft of that harness using the
same method. A one-run check of the committed harness on develop fell inside every recorded
range except one cold reading, which was 2 ms above its range.

## Profiling notes (develop)

### 1. Cold first request: start-up preload, not page code

A request sent as soon as `next start` reports ready waited about 3 s whatever it asked for:
`/favicon.ico` 2.4 s, `/login` 3.0 s, `/pharmacy/medicines` 3.0 s, `/pharmacy/counter` 3.1 s.
The next request was fast (`/pharmacy/medicines` second load 78 ms to first byte).

A `--cpu-prof` profile of that first request (3.7 s of samples) spent 2.3 s inside `require`,
1.5 s of it V8 compiling CommonJS (`wrapSafe`). A `Module._load` timing hook showed what was
loading in the 2.3 s after "Ready": route modules unrelated to the request, such as
`api-docs`, `dashboard`, `api/assistant`, `api/pharmacy/print`, `api/pharmacy/sop/evidence`
and `platform/(console)/settings`, plus 13 MB server chunks. This is Next.js
`experimental.preloadEntriesOnStart`, which defaults to `true`: the server loads every route at
start, and a request that arrives during that work queues behind it.

With the request sent 8 s after "Ready" instead, the same first loads took 1.04 s (medicines)
and 0.79 s (counter) to first byte. A profile of that request showed one-off runtime warm-up:
Turbopack module instantiation about 240 ms, Prisma's WASM query compiler and first query
about 170 ms, the first Auth.js JWT decode about 125 ms. After that, the first visit to another
route cost 0.1–0.2 s.

Conclusion: the cold figure is a per-process start-up cost shared by every route. It is paid
once per server start (deploy, scale-out, restart), not by these pages. Setting
`preloadEntriesOnStart: false` would move part of it to the first visit of each route instead;
that is an app-wide deployment trade-off for the owner, not a DEV-503 page fix, so it is not
changed here.

### 2. Medicines: server work about 125 ms, SQL about 19 ms

PostgreSQL statement logging (`log_min_duration_statement = 0`) on one warm load of the default
URL: 58 statements, 19.1 ms of execution in total, all inside about 125 ms of server work.
The HTML, including the streamed catalogue, finished at 154 ms (`responseEnd`).

| Statement (staged catalogue)                                        | Time          |
| ------------------------------------------------------------------- | ------------- |
| 25-row page of `pharmacy_migration_rows` (`ORDER BY rowNumber, id`) | 12.1 ms       |
| `COUNT` of matching rows (twice: filtered total, candidate total)   | 1.35 ms each  |
| `GROUP BY bucket` of open exceptions                                | 0.69 ms       |
| Exceptions for the 25 rows                                          | 0.60 ms       |
| Branch, batch and source look-ups                                   | < 0.1 ms each |

`EXPLAIN ANALYZE` as the runtime role, under RLS: the page read is a sequential scan of the
batch's 19,000 rows with a top-N heapsort (15 ms for page 1; 28 ms for the last page, where the
sort spills 5 MB to disk). The counts use the
`(organizationId, batchId, targetModelKey)` index (index-only scan, 4 ms under `EXPLAIN`).

The page's `ctx.db` is `createTenantDb`: every statement is its own short tenant transaction
(`BEGIN`, `set_config`, query, `COMMIT`) on a pool connection. After the batch check,
`listStagedMedicines` runs four independent reads one after another (filtered count, page read
with its exceptions, candidate count, exception groups): 29 ms from the first `BEGIN` to the
last `COMMIT` in the log. Run concurrently they would be bounded by the page read, so the most
they could save is about 15 ms, which is below the 20–40 ms spread of the page-level medians
and was therefore not changed. The whole query sequence is about 2–3 % of the 0.45–0.5 s
usable time; the rest is the browser downloading, parsing and hydrating JavaScript (about
690 KiB on an empty cache). An index on
`(organizationId, batchId, targetModelKey, rowNumber, id)` would turn the page read into an
index range scan; at 12–28 ms it is not worth a migration now, but it is the first thing to
add if staged batches grow well past 19,000 rows.

### 3. Counter: client-side reads, one branch-keyed round trip

The counter page is a client component; its server render is the shell (TTFB 35–45 ms). The
browser's resource timing on a warm load showed this chain of batched tRPC requests:

| Start–end (ms) | Batch                                                                                     |
| -------------- | ----------------------------------------------------------------------------------------- |
| 283–363        | Shell: notifications, navigation, access checks                                           |
| 380–495        | Counter mount: approving pharmacists, navigation, `counterBranches`, settlement access, … |
| 577–683        | Branch-keyed: refund access, receipt format, open bills, trading day, `drawerStatus`, …   |
| 704–748        | `drawerCashiers`                                                                          |

The opening-cash field is enabled once `drawerStatus` answers, and `drawerStatus` needs the
branch from `counterBranches`, so one round trip sits on the critical path.

**Experiment (reverted).** The counter page prefetched `pharmacySales.counterBranches` on the
server with `createSSRHelpers` and hydrated it (`HydrationBoundary`), so the branch-keyed
reads could join the first client batch. Measured with the same harness (median of 7, local,
synthetic data, not staging):

| Counter              | develop (ms) | develop + prefetch (ms) |
| -------------------- | ------------ | ----------------------- |
| Warm, usable         | 614          | 646                     |
| Cold browser, usable | 670          | 656                     |
| Cold, TTFB           | 2928         | 3716                    |
| Cold, usable         | 5634         | 5491                    |

No gain warm or with a cold browser (inside the spread), and the cold first byte got about
0.8 s slower. `src/lib/trpc-server.ts` imports the full `appRouter` and resolves the tenant
actor a second time, which is the likely cause (not profiled further). The change was not
kept. On a slower network the saved round trip would be worth more; that needs
staging timings, which wait for the infrastructure hold.

## Acceptance criteria status

| Criterion (issue #1276)                           | Status                                                                                                                                                                                                                                                     |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Profiling notes identifying the main costs        | This document: start-up route preload (cold), client JavaScript and hydration (warm), small serial SQL on medicines, one branch-keyed round trip on the counter                                                                                            |
| Medicines catalogue is paginated                  | On develop (25 rows per page, ed23e6695 and earlier)                                                                                                                                                                                                       |
| Counter shell renders before secondary data loads | On develop: `counter/loading.tsx` renders `CounterSkeleton` of the real layout (DEV-514)                                                                                                                                                                   |
| Measurable improvement vs. 3.2 s / 3.8 s          | Not shown for ed23e6695: on a started server both commits are usable at about 0.5 s / 0.65 s (local, synthetic data, not staging). Cold, medicines is about 3.3 s (issue: 3.2 s) and the counter 5.4–5.6 s (issue: 3.8 s, not reproduced), on both commits |

## Reproduce

```bash
# 1. Private PostgreSQL 16 on an isolated port, roles and databases as qa.yml provisions them.
# 2. Seed the pharmacy E2E workspace, then the synthetic medicines:
export PHARMACY_E2E=1 PHARMACY_E2E_DATABASE_URL=postgresql://gate_runtime:…@127.0.0.1:55676/pharmacy_e2e_x
export DATABASE_URL=$PHARMACY_E2E_DATABASE_URL TEST_DATABASE_URL=$PHARMACY_E2E_DATABASE_URL
export PHARMACY_E2E_ADMIN_EMAIL=pharmacy-admin@pharmacy-e2e.test PHARMACY_E2E_ADMIN_PASSWORD=<local value>
bunx tsx scripts/seed-pharmacy-e2e.ts
bunx tsx --conditions=react-server scripts/dev503-synthetic-medicines.ts
# 3. Build the checkout to measure, then (nothing else running on the machine):
AUTH_SECRET=<local value> bunx tsx scripts/dev503-measure-page-loads.ts develop . 4400 7 out.json
```

---

## 2026-12-09: when the counter becomes usable, and a split-request experiment

**Every figure in this section is local, synthetic data, not staging.** Nothing here was
measured against AWS, staging or production.

**Conclusion.** The counter already opens its search box and bill as soon as the two reads they
need (the branch list and the drawer) have answered; every other panel already has its own
loading state. I tried to make that happen sooner by sending the reads the screen waits on in
their own requests. Measured fairly (before and after interleaved), time until the search box
takes typing improved by **8 % on a started server and 4 % cold, and both are inside the
run-to-run range**, and time until payment is enabled got about 6 % slower (also inside the
range). That is under the 15 % bar, so the product change was **not kept**. What this change
keeps is the measurement script, these numbers, and tests that pin the behaviour the ticket
asks for.

### Method

- Script: `scripts/dev503-measure-counter-interactive.ts` (same guard, same environment and
  same server start as `dev503-measure-page-loads.ts`). Raw samples:
  `docs/qa/dev-503/results/counter-ab-{before,after}-r{1,2}.json`.
- Machine: ephemeral Linux container, 4 vCPU, 15 GB RAM. PostgreSQL 16.15 on 127.0.0.1:55676
  (own cluster under `/var/tmp`), roles `gate_owner` and `gate_runtime` (both LOGIN NOSUPERUSER
  NOBYPASSRLS), provisioned as `.github/workflows/qa.yml` does. Production build (`bun run
build`, Next.js 16.4.6) served by `next start`, Node 22.23.5, bun 1.4.5, headless Chromium
  158.0.8127.88 at 1280×720.
- Data: the same synthetic catalogue as above (19,003 medicines), the pharmacy E2E workspace and
  the seeded administrator. Local set-up the seed does not do: that administrator is assigned to
  the one branch, and the branch gets the same regulatory profile `pharmacy-counter.spec.ts`
  inserts in its `beforeAll`.
- Counter state: one set-up pass signs in, opens the cash drawer for this counter device and
  puts one line on the bill. Every measured load starts from that browser storage with an empty
  HTTP cache, like a cashier returning to a counter with an open drawer and an open bill. Every
  load therefore also restores the open bill.
- Metrics, in milliseconds from navigation start: `fcp` first contentful paint (the loading
  skeleton counts as first content); `real` the real counter layout is in the page; `typing` the
  search box is on screen, enabled, hydrated by React and focused, and a test then types into
  it; `pay` the "Take payment" button is enabled and hydrated (a sale could be completed).
- Modes: **cold** = a fresh `next start`, first request after "Ready"; **started** = one server,
  idle 10 s, primed by two loads, a new browser context for every load.
- Runs: 7 per variant per round, two rounds each in the order before, after, before, after
  (**14 runs per variant per mode**). "Before" is develop `816f4b4d` built unchanged, in its own
  checkout; "after" is the experiment below. Median [min–max].

A first, non-interleaved pair (before, then after, 7 runs each) showed time-to-typing 1145 → 782
ms, a 32 % gain. It was **not** a gain: the first contentful paint moved by the same kind of
amount (200 → 152 ms) although nothing the experiment changed can affect it, so the machine had
drifted between the two sets. Those files are kept as
`counter-drift-check-{before,after}.json`. Only the interleaved numbers are used below.

### What the counter waits on

Started server, median of 14 loads; "alone" is the same query sent by itself, 5 times each,
medians pooled over the two "before" rounds. The queries are batched, so a batch answers when its
slowest query does.

| Step                                           | Read (alone)                                                                                                                                                  | What it gates                                                                                                |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Mount batch, 8 reads, 96 ms                    | `counterBranches` (31 ms)                                                                                                                                     | The whole screen: no branch means no search, no bill, no action bar                                          |
|                                                | `settlementAccess` (26 ms)                                                                                                                                    | Payment (and the drawer step; a confirmed "no" lifts it)                                                     |
|                                                | `getNotifications` (28), `navigation` (49), `controlledPharmacists` (38), `counterKeymap` (28), `billDiscountSetting` (24), `approvalAuthenticator.mode` (26) | Nothing at first render                                                                                      |
| Branch-keyed batch, 10 reads, 150 ms           | `drawerStatus` (29 ms)                                                                                                                                        | The search box (an unopened drawer shows the opening-cash step instead)                                      |
|                                                | `tradingDayStatus` (33 ms)                                                                                                                                    | A closed business day replaces the search block with its message                                             |
|                                                | `saleReadiness` (44 ms)                                                                                                                                       | The "cannot sell yet" panel above the search box                                                             |
|                                                | `refundAccess` (26 ms)                                                                                                                                        | Manager-only handover strip and the opening-float field                                                      |
|                                                | `counterCart` (38 ms)                                                                                                                                         | The restored bill, and so "Take payment"                                                                     |
|                                                | `openBills` (35), `counterReceiptFormat` (34), `manualPaymentSettings` (28), `billDiscountSetting`, card `availability` (35)                                  | Nothing at first render: open-bills chip, receipt format, merchant details, whole-bill discount, card option |
| Later batches, sent after the branch-keyed one | `discountMaximum`, `drawerCashiers` (46), `upsellSuggestions` (37)                                                                                            | Discount ceiling, till handover list, complementary items                                                    |

So the search box needs `counterBranches` then `drawerStatus`: two round trips, about 30 ms of
work each, but each sits in a batch of 8 or 10 reads (96 and 150 ms).

### Before and after (interleaved, 14 runs each)

| Mode (server)   | Variant | First content    | Real layout      | Search takes typing  | Typing minus layout | Payment enabled  |
| --------------- | ------- | ---------------- | ---------------- | -------------------- | ------------------- | ---------------- |
| started         | before  | 164 [144–200]    | 617 [540–754]    | **850 [765–981]**    | 238 [202–272]       | 983 [885–1140]   |
| started         | after   | 158 [128–188]    | 624 [540–721]    | **783 [678–895]**    | 157 [134–233]       | 1038 [911–1174]  |
| cold first load | before  | 2288 [2092–2436] | 4003 [3824–4165] | **4328 [4127–4520]** | 319 [281–355]       | 4480 [4268–4668] |
| cold first load | after   | 2206 [1956–2460] | 3906 [3703–4106] | **4148 [3923–4303]** | 208 [183–253]       | 4408 [4197–4569] |

Time to typing: started −67 ms (−7.8 %), cold −180 ms (−4.2 %). The ranges overlap in both modes.
Time until payment is enabled: started +55 ms (+5.7 %), cold −72 ms (−1.6 %), both inside the
range. The cold figures are mostly the server's start-up preload described above; first content
on a cold start is about 2.3 s and the loaded counter about 4 s on this machine, against 3.8 s
in the issue.

### The experiment, and why it was dropped

Six reads were sent as their own requests (the existing `independentSection` query option) instead
of in a batch: `counterBranches`, `settlementAccess`, `tradingDayStatus`, `drawerStatus`,
`saleReadiness` and `refundAccess`, and payment was held while the business-day and readiness
answers were pending, so the order they arrive in could not let a sale through early. The
"typing minus layout" column shows what it did to the segment it targets: 238 → 157 ms started.
But the layout itself did not appear sooner, because the requests run in parallel in one
Node process against one local database and each took **100–160 ms instead of about 30 ms**
alone (`counterBranches` and `settlementAccess`: 100 ms; `tradingDayStatus`, `drawerStatus`,
`saleReadiness`: 124–163 ms). Splitting the batch moved the cost around; it did not remove it.

What I looked at and left alone, because the measurement does not support a change:

- Showing the real counter frame before the branch list arrives. Nothing on the screen can work
  without a branch (the search, bill, drawer and action bar are all branch-keyed), so the existing
  skeleton of the real layout is already the honest state.
- Starting `drawerStatus` for an enrolled counter before the branch list is confirmed. That would
  query ahead of the permission check; not done.
- Moving the secondary panel reads (open bills, receipt format, merchant details, card option)
  into a batch of their own. They are not on the path to the search box; the measurement shows
  only that the batch they share with the drawer takes 150 ms, which the split above already
  tests.

Staging timings still wait for the infrastructure hold, where network round trips (about 25 ms
each here) will weigh more than they do on this machine.

### What stays disabled until the checks load

"Take payment" (button and F9) is disabled with its existing reason until all of these have
answered: payment access (`settlementAccess`, "Checking payment access…"), the bill
(`counterCart`, "Checking the bill. Please wait before taking payment."), and a valid open bill
without a safety block. The search box and bill lines wait for the drawer answer. The component
tests below pin this. The server still checks the drawer, the business day, branch readiness and
payment permission on every write.

### Tests added

`src/components/pharmacy/counter/counter-console.test.tsx`, "secondary panels (DEV-503)":

1. The search box is enabled, focused and takes typing while the open-bills, merchant-details,
   receipt-format, pharmacist, customer, patient, substitute and upsell reads are all pending;
   open bills says "Loading open bills…" in place.
2. A failed open-bills read shows its own alert and Retry, and a failed merchant-details read
   does not stop search or a cash payment.
3. "Take payment" stays disabled while payment access is unknown, while the bill is loading, and
   while the drawer, access and bill answers are missing, and is enabled only after the last of
   them arrives.
