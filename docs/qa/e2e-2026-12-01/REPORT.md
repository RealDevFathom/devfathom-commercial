# Pharmacy end-to-end QA pass, 1 December 2026 (findings only)

Status: IN PROGRESS. This file is updated as the pass goes on. Nothing in the product was changed.

Tested: branch `develop` at commit `ccae7a7`, run locally in a private container against a private
PostgreSQL 16 database holding synthetic data only.

## Summary

(to be written when the pass is complete)

## Findings

Being collected by seven parallel test lanes (trading day, stock, roles and permissions, money and
reports, and three screen-by-screen lanes) plus a code-level audit. Each finding is re-checked
before it is listed here.

First observations by the lead, to be confirmed by the stock lane before they count:

- Medicine import: the review table shows "Not supplied as text" for quantity, MRP, purchase price,
  price per unit and units per pack although the uploaded file had all of them
  (`screenshots/F-import-not-supplied-as-text-1440-light.png`).
- Medicine import: the template promises "prices, pack size and opening stock" in one file, but
  stock is not added; the owner must prepare a second file in a different template for
  "Import opening stock".
- Medicine import and inventory screens use words a shop owner would not know ("Staged means
  unverified source evidence", "Ledger projection", "Distinct co-author required",
  "ORGANIZATION-SCOPED") and show a raw SHA256 file hash and an internal column-mapping string.

## Seen once

(none recorded yet)

## What was run so far

- Local PostgreSQL 16 on a private port; all 339 migrations applied; base seed; the repository's
  pharmacy counter end-to-end seed; a second branch and one user per built-in role added on top of
  it using the repository's role templates; 300 synthetic medicines loaded through the product's own
  "Medicine import template" screen.
- `bun run test:e2e:pharmacy-counter -- --trace off` (counter, offline counter, procedures and
  first-sale specs): 39 tests, 35 passed, 3 failed, 1 skipped.
  - `time-to-first-sale.spec.ts`: not a product failure. It needs platform administrator variables
    that this run did not set.
  - `pharmacy-counter-offline.spec.ts` and `pharmacy-counter-offline-sale.spec.ts`: the counter did
    not show its offline state after the browser was reopened with no network. Cause not
    established: this container's browser is a newer build than the one the repository pins, and the
    run used the development server, so this may be the environment. Needs a re-run on the pinned
    browser before it is treated as a product fault.
  - Side effect: the run overwrote two tracked images under `qa-evidence/dev-957-phase-2/`
    (restored, not committed).
- `pharmacy-purchasing.spec.ts`: first attempt is not valid (the local server ran out of memory
  while seven testers were using it); to be re-run when the machine is quiet.

## Needs the owner's decision

(none recorded yet)
