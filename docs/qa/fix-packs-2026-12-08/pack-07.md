# Pack 07: Counter screen: plain words, bill display and keyboard/menu behaviour

MIGRATION: no

Items: 12 (M-sized: 1)

Files this pack owns (only this pack may edit them; paths as written in the QA tables, "ACC/" and "FIN/" expanded):

- `src/app/(app)/pharmacy/counter/page.tsx`
- `src/components/pharmacy/counter/counter-cart.tsx`
- `src/components/pharmacy/counter/counter-console.tsx`
- `src/components/pharmacy/counter/counter-discount.tsx`
- `src/components/pharmacy/counter/counter-open-bills.tsx`
- `src/components/pharmacy/counter/counter-receipt-view.tsx`
- `src/components/pharmacy/counter/counter-return-panel.tsx`
- `src/components/pharmacy/counter/counter-search-results.tsx`
- `src/components/pharmacy/counter/counter-tender-panel.tsx`
- `src/components/pharmacy/counter/counter-void-dialog.tsx`

Rules for the worker: edit only the files above. Evidence below is copied from the QA verification tables (line numbers are on origin/develop b2a01bfc4). A file named in evidence but not listed above is read-only context.

## 07.01 Counter opens for someone who may not sell, and answers "DANGER ... no permission" to a search

- Source ids: perm.md 10, authcode.md S8
- Size: S-M
- Edits: `src/app/(app)/pharmacy/counter/page.tsx`, `src/components/pharmacy/counter/counter-search-results.tsx`
- Defect and evidence:
  - [10] Counter opens as a working till for people who cannot sell: src/app/(app)/pharmacy/counter/page.tsx:1-15 (no access gate, renders console directly); only a hint at src/components/pharmacy/counter/counter-console.tsx:1843
  - [S8] Counter opens for someone who may not sell and answers "DANGER ... no permission" to a search: src/app/(app)/pharmacy/counter/page.tsx has no permission check (no capability or redirect found) ... search error shows the raw server text at src/components/pharmacy/counter/counter-search-results.tsx:143-163
- Fix (as written):
  - [10] Gate the counter page (or console) on `pharmacy:counter` with one "no counter access, ask the owner" panel; reuse `settlementAccess` already queried in the console
  - [S8] Gate the counter page on `pharmacy:counter` with one line "Ask the owner for the Take payment right"; map the generic refusal in the search error
- Note: Edit counter/page.tsx and counter-search-results.tsx only; do not edit counter-console.tsx for this item (PR 2392 edits it).
- Done when: counter page test: a user without `pharmacy:counter` sees one "ask the owner for the Take payment right" panel; search refusal is mapped to plain words.

## 07.02 Returns screen and reprinted receipt show codes (WRONG_ITEM, RESTOCK, BANK_TRANSFER)

- Source ids: code-audit.md C-01
- Size: S
- Edits: `src/components/pharmacy/counter/counter-return-panel.tsx`
- Defect and evidence:
  - [C-01] Returns screen and reprinted receipt show codes (WRONG_ITEM, RESTOCK, BANK_TRANSFER): counter-return-panel.tsx:153-155 (codes), :765 (reprint uses `toISOString()` and raw reason), :1422-1431 (history prints `row.reason`, `integrityDecision`, `row.type`)
- Fix (as written):
  - [C-01] Map reason, stock decision and tender type to the same labels the picker uses; format the reprint time on the shop clock (`src/components/pharmacy/counter/`)
- Done when: counter-return-panel test: reason, stock decision and tender show picker labels; reprint time uses the shop clock.

## 07.03 Payment types, base units and points history shown in system words on the counter

- Source ids: code-audit.md C-02, code-audit.md C-06
- Size: S
- Edits: `src/components/pharmacy/counter/counter-receipt-view.tsx`, `src/components/pharmacy/counter/counter-console.tsx`, `src/components/pharmacy/counter/counter-return-panel.tsx`
- Defect and evidence:
  - [C-02] Payment types shown as DB words (CASH, CREDIT, BANK_TRANSFER, JAZZCASH); khata called CREDIT: counter-receipt-view.tsx:679 ... counter-console.tsx:3305 (khata statement prints UTC time and raw kind), :6321-6323 (Points ledger)
  - [C-06] Counter wording: tender, base units, ledger, countersign, deployment: counter-return-panel.tsx:790,1096,1099 ("base units"), :1198,1327,1337 ("Choose tender", "Original tender"); counter-console.tsx:3749 ("loyalty tender"
- Fix (as written):
  - [C-02] Run `tenderTypeLabel` and a plain ledger-kind map at the 6 remaining places; "Khata" instead of CREDIT
  - [C-06] Reword about 16 strings: payment, tablets or the medicine's unit, points history, "second pharmacist must approve with their PIN"
- Note: The message-catalogue strings of C-06 are in pack 05. counter-console.tsx is also edited by PRs 2392/2424: rebase risk.
- Done when: tests: "Choose tender" and "base units" gone from the return panel; khata statement shows shop time and "Khata"; "Points ledger" reads "Points history".

## 07.04 Open bills list has identical Resume/Void buttons; void dialog names no bill

- Source ids: code-audit.md C-23
- Size: S
- Edits: `src/components/pharmacy/counter/counter-open-bills.tsx`, `src/components/pharmacy/counter/counter-void-dialog.tsx`
- Defect and evidence:
  - [C-23] Open bills list: identical Resume/Void buttons, void confirmation names no bill: counter-open-bills.tsx:128-132 (row text: opened time, counts, amount), :144-170 (buttons named "Resume" and "Void" only); counter-void-dialog.tsx:93-96 (no bill identity)
- Fix (as written):
  - [C-23] Give each button an `aria-label` with time, lines and amount; repeat them in the void dialog
- Done when: counter-open-bills test: each button has an `aria-label` with time, lines and amount; the void dialog repeats them.

## 07.05 Counter More menu does not close on Escape or on tabbing away

- Source ids: code-audit.md C-25
- Size: S
- Edits: `src/components/pharmacy/counter/counter-console.tsx`
- Defect and evidence:
  - [C-25] More menu and Notifications panel do not close on Escape or on tabbing away: counter-console.tsx:2102-2128 (Escape only while focus is inside the panel or button, :2107; outside press was added, focus-leave was not)
- Fix (as written):
  - [C-25] Close on Escape anywhere while open, close on focus leaving, return focus to the opener
- Note: The top-bar bell half of C-25 is in pack 12.
- Done when: counter-console test: Escape closes the More menu from anywhere, focus leaving closes it, focus returns to the opener.

## 07.06 Keyboard order: More reached before Open bills, Returns, Sign out

- Source ids: code-audit.md C-29
- Size: S
- Edits: `src/components/pharmacy/counter/counter-console.tsx`
- Defect and evidence:
  - [C-29] Keyboard order: More reached before Open bills, Returns, Sign out: counter-console.tsx:4466 (`order-last` on the More button, placed earlier in the DOM)
- Fix (as written):
  - [C-29] Move the More button last in the DOM and remove `order-last`
- Done when: counter-console test: the More button is last in DOM order and has no `order-last`.

## 07.07 Loyalty panel repeats its title (counter console half of heading levels)

- Source ids: code-audit.md C-31
- Size: S
- Edits: `src/components/pharmacy/counter/counter-console.tsx`
- Defect and evidence:
  - [C-31] Counter panels skip heading levels; loyalty panel repeats its title: counter-console.tsx:6212 (overlay title) and :6221 (SectionCard title, same text)
- Fix (as written):
  - [C-31] Remove the duplicate title
- Note: The counter-rx-panel headings are in pack 05.
- Done when: counter-console test: the loyalty overlay renders its title once.

## 07.08 Refused first line leaves an empty bill open (void or skip it)

- Source ids: trade.md C9
- Size: S
- Edits: `src/components/pharmacy/counter/counter-console.tsx`
- Defect and evidence:
  - [C9] Refused first line leaves an empty bill open, counted as holding stock: src/components/pharmacy/counter/counter-console.tsx:2375 (`ensureSale()` before the line is accepted)
- Fix (as written):
  - [C9] void/skip empty bills on refusal
- Note: The day-close warning count is in pack 06.
- Done when: counter-console test: a refused first line leaves no open empty sale.

## 07.09 Customer card goes back to Walk-in after reload

- Source ids: trade.md S1
- Size: M
- Edits: `src/components/pharmacy/counter/counter-console.tsx`
- Defect and evidence:
  - [S1] Customer card back to Walk-in after reload: src/components/pharmacy/counter/counter-console.tsx:853 (`customerId` is React state; set at :3240, :3671, :3717 only)
- Fix (as written):
  - [S1] Restore the bill's customer from the sale on reload
- Done when: counter-console test: after reload the bill's customer is restored from the sale.

## 07.10 Small wording slips ("1 units", "1 notes", greyed Rx label button)

- Source ids: trade.md K2
- Size: S
- Edits: `src/components/pharmacy/counter/counter-cart.tsx`, `src/components/pharmacy/counter/counter-console.tsx`, `src/components/pharmacy/counter/counter-receipt-view.tsx`
- Defect and evidence:
  - [K2] Small wording slips ("1 units", "1 notes", repeated form, greyed Rx label button): "Rack STORE-1 1 units" src/components/pharmacy/counter/counter-cart.tsx:478; "N notes to pass on" src/components/pharmacy/counter/counter-console.tsx:1586; greyed "Print Rx labels" on every line src/components/pharmacy/counter/counter-receipt-view.tsx:638
- Fix (as written):
  - [K2] Pluralise; show the Rx label button only for Rx lines
- Done when: component tests: singular forms; Rx label button only on Rx lines.

## 07.11 Discount sheet opens on "Next item" even when the bill has the item

- Source ids: trade.md S6
- Size: S
- Edits: `src/components/pharmacy/counter/counter-discount.tsx`
- Defect and evidence:
  - [S6] Discount sheet opens on "Next item" even when bill has the item: src/components/pharmacy/counter/counter-discount.tsx:130 (`useState('ITEM')`) and :327
- Fix (as written):
  - [S6] Default to the bill line when the bill already has lines
- Done when: counter-discount test: default scope is the bill line when the bill has lines.

## 07.12 Counter words a shop worker would not understand (search, discount, payment, receipt)

- Source ids: trade.md C15
- Size: S
- Edits: `src/components/pharmacy/counter/counter-search-results.tsx`, `src/components/pharmacy/counter/counter-discount.tsx`, `src/components/pharmacy/counter/counter-tender-panel.tsx`, `src/components/pharmacy/counter/counter-receipt-view.tsx`
- Defect and evidence:
  - [C15] Words a shop worker would not understand: "Capture as unfulfilled demand" counter-search-results.tsx:173,193 ... "Use my own discount right" counter-discount.tsx:512 ... "allowed reference skip" counter-tender-panel.tsx:551 ... "Shared browser receipt preview (not queued)" counter-receipt-view.tsx:697
- Fix (as written):
  - [C15] Replace each string with shop words
- Done when: component tests: the four strings are in shop words.
