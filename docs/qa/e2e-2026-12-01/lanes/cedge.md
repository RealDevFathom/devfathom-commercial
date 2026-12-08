# Lane cedge: the counter under accidents (double actions, two tills, odd numbers, search, long bills, receipts, keys)

Gulberg Counter E2E, business day 8 Dec 2026, production build at http://pharmacy-counter-e2e.localhost:3100.
Sessions: cedge-cashier (till "Counter F797"), cedge-cashier-b (second till "Counter 1C4D", same QA Cashier sign-in), cedge-owner, cedge-manager.
Both drawers opened with 0.00 at about 19:45 PKT. All figures checked with read-only SQL. Working screenshots and scripts: scratchpad/cedge/.

## Ledger (every bill I paid; all by QA Cashier)

| # | Time PKT | Receipt | Till | Lines | Total | Paid by |
|---|---|---|---|---|---|---|
| 1 | 19:47 | 837 | F797 | Zentro Cream 250mg x1 | 484.50 | Cash 484.50 (exact) |
| 2 | 19:48 | 840 | F797 | Zentro Syrup 50mg x1 | 410.00 | Cash 410.00 (exact; paid from two tabs at once, one payment recorded) |
| 3 | 19:53 | 842 | F797 | Zentro Syrup x1, Mirola Syrup x1, Zentro Drops x1 | 1600.00 | Cash 410.00 (19:49) + Cash 1190.00 (19:53) |
| 4 | 19:56 | 846 | 1C4D | Zentro Cream 250mg x1 (opened and held on F797, resumed on 1C4D) | 484.50 | Cash received 500.00, change 15.50 |

(continued below)

## Findings

(being written as each is reproduced twice)

## Seen once

## Notes on earlier findings

## What worked

## Could not test

## What I ran
