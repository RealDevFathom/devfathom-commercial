# Pack 05: Prescription and controlled-medicine desk, till-drawer rules and dispensing screens

MIGRATION: no

Items: 11 (M-sized: 3)

Files this pack owns (only this pack may edit them; paths as written in the QA tables, "ACC/" and "FIN/" expanded):

- `back-in-stock.ts`
- `purchase-approval.ts`
- `sales.ts`
- `src/app/(app)/pharmacy/purchasing/orders/page.tsx`
- `src/components/pharmacy/controlled-register-console.tsx`
- `src/components/pharmacy/counter/counter-open-drawer-step.tsx`
- `src/components/pharmacy/counter/counter-rx-panel.tsx`
- `src/components/pharmacy/dispensing/field.tsx`
- `src/components/pharmacy/dispensing/pharmacist-queue-console.tsx`
- `src/components/pharmacy/dispensing/prescriptions-console.tsx`
- `src/components/pharmacy/dispensing/queue-actions.tsx`
- `src/components/pharmacy/dispensing/substitution-console.tsx`
- `src/lib/pharmacy/counter-messages.ts`
- `src/lib/pharmacy/purchasing.ts`
- `src/server/routers/pharmacy-sales.ts`

Rules for the worker: edit only the files above. Evidence below is copied from the QA verification tables (line numbers are on origin/develop b2a01bfc4). A file named in evidence but not listed above is read-only context.

## 05.01 New patient can never give dispensing consent: no button

- Source ids: trade.md B3
- Size: S-M
- Edits: `src/components/pharmacy/counter/counter-rx-panel.tsx`
- Defect and evidence:
  - [B3] New patient can never get dispensing consent; no UI: src/server/routers/pharmacy-prescriptions.ts:392 `recordConsent` exists; `git grep recordConsent` finds no component caller; panel only shows the pill at src/components/pharmacy/counter/counter-rx-panel.tsx:714-717
- Fix (as written):
  - [B3] Add a "Record dispensing consent" button to the patient panel calling `recordConsent({purpose:'DISPENSING', channel, granted:true})`
- Note: The consent statement wording is the "small (legal)" decision: add only the button and the existing call; do not invent consent text.
- Done when: counter-rx-panel test: a "Record dispensing consent" button calls `recordConsent({purpose:'DISPENSING', channel, granted:true})` and the pill updates.

## 05.02 Controlled refusal is one catch-all sentence (missing CNIC, wrong Rx, no address)

- Source ids: trade.md B4
- Size: M
- Edits: `src/server/routers/pharmacy-sales.ts`, `src/lib/pharmacy/counter-messages.ts`, `src/components/pharmacy/counter/counter-rx-panel.tsx`
- Defect and evidence:
  - [B4] Controlled refusal is one catch-all sentence (missing CNIC, wrong PIN, wrong Rx): src/server/routers/pharmacy-sales.ts:3641-3642 (`blocked()` message) returned at 3668, 3670, 3687 and CNIC check at ~3793 (`if (!patient?.cnic?.trim() || !authorization.prescriberName) return blocked()`)
- Fix (as written):
  - [B4] Return a reason code per branch (no CNIC / PIN not accepted / Rx for another medicine / no address) and map to shop words in counter-messages.ts; ask for CNIC on the panel; filter the Rx list to the same medicine
- Note: Leave out the "PIN not accepted" reason (security wording, owner question). Controlled-drug function near PR 2395: change only the message branches.
- Done when: pharmacy-sales test: each branch of the controlled check returns its own reason code; counter-messages maps each to a shop sentence; the Rx list is filtered to the same medicine.

## 05.03 Cashier can open the cash drawer on a branch that cannot sell

- Source ids: branch2.md B2-7
- Size: S
- Edits: `src/server/routers/pharmacy-sales.ts`
- Defect and evidence:
  - [B2-7] Cashier can open the cash drawer on a branch that cannot sell: router `openDrawer` only runs access checks and `refuseUnusableRegisteredCounter`: src/server/routers/pharmacy-sales.ts:2371-2390
- Fix (as written):
  - [B2-7] Call `assertStoredPharmacyMayOperate` (or hide "Open drawer" on a blocked counter) before opening
- Note: Implement in the router `openDrawer`; the settlement library is read-only context (pack 06 owns it).
- Done when: pharmacy-sales router test: `openDrawer` on a branch with no operating licence is refused with the "cannot sell yet, who fixes it" line.

## 05.04 "Who runs this till" lists people who cannot take payments

- Source ids: trade.md S2
- Size: S
- Edits: `src/server/routers/pharmacy-sales.ts`, `src/components/pharmacy/counter/counter-open-drawer-step.tsx`
- Defect and evidence:
  - [S2] "Who runs this till" lists people who cannot take payments: src/server/routers/pharmacy-sales.ts:2638-2655 (`drawerCashiers` returns every active assigned member, no `pharmacy:counter` filter); UI src/components/pharmacy/counter/counter-open-drawer-step.tsx:188
- Fix (as written):
  - [S2] Filter the list to members holding `pharmacy:counter`
- Done when: pharmacy-sales test: `drawerCashiers` returns only members holding `pharmacy:counter`.

## 05.05 Counter message wording: countersign, "connected provider", "deployment"

- Source ids: code-audit.md C-06
- Size: S
- Edits: `src/lib/pharmacy/counter-messages.ts`
- Defect and evidence:
  - [C-06] Counter wording: tender, base units, ledger, countersign, deployment: counter-messages.ts:113 (countersign), :285 and :292 ("connected provider", "deployment")
- Fix (as written):
  - [C-06] Reword about 16 strings: payment, tablets or the medicine's unit, points history, "second pharmacist must approve with their PIN"
- Note: Only the counter-messages.ts strings; the return-panel strings are in pack 07.
- Done when: counter-messages test: the three messages no longer contain "countersign", "connected provider" or "deployment".

## 05.06 Words a shop worker would not understand on the prescription desk and queue

- Source ids: trade.md C15
- Size: S
- Edits: `src/components/pharmacy/dispensing/queue-actions.tsx`, `src/components/pharmacy/dispensing/pharmacist-queue-console.tsx`, `src/components/pharmacy/counter/counter-rx-panel.tsx`
- Defect and evidence:
  - [C15] Words a shop worker would not understand: "Segregation of duties" queue-actions.tsx:68; "Triage in request order" pharmacist-queue-console.tsx:75 ... "Register serial written on the prescription" counter-rx-panel.tsx:1099
- Fix (as written):
  - [C15] Replace each string with shop words
- Note: Queue files are touched by PR 2419 (see excluded B2/C7); rebase risk. Other C15 strings are in packs 06 and 07.
- Done when: component tests for the three strings in shop words.

## 05.07 Prescription panel skips heading levels

- Source ids: code-audit.md C-31
- Size: S
- Edits: `src/components/pharmacy/counter/counter-rx-panel.tsx`
- Defect and evidence:
  - [C-31] Counter panels skip heading levels; loyalty panel repeats its title: counter-rx-panel.tsx:611, :644, :697 (h4 under the panel h2), :1002, :1026, :1117 (h5)
- Fix (as written):
  - [C-31] raise the headings to h3 and h4
- Note: The counter-console half of C-31 is in pack 07.
- Done when: counter-rx-panel test: no h4 directly under the panel h2; headings are h3/h4.

## 05.08 Controlled register and three dispensing screens show only "Failed to fetch", no retry

- Source ids: code-audit.md C-12, code-audit.md C-04
- Size: M
- Edits: `src/components/pharmacy/controlled-register-console.tsx`, `src/components/pharmacy/dispensing/pharmacist-queue-console.tsx`, `src/components/pharmacy/dispensing/substitution-console.tsx`, `src/components/pharmacy/dispensing/prescriptions-console.tsx`
- Defect and evidence:
  - [C-12] Controlled register and 3 dispensing screens show only "Failed to fetch", no retry: controlled-register-console.tsx:180-184 and :191-195; pharmacist-queue-console.tsx:88-90; substitution-console.tsx:52 (prints `workspace.error`); prescriptions-console.tsx:301-303 (`{workspace.error.message}`)
  - [C-04] Refusals shown as code words or barcode jargon: pharmacist-queue-console.tsx:89 (`queue.error.message`)
- Fix (as written):
  - [C-12] Shared error card with fixed sentence plus a Retry button calling `refetch()` on those queries; same for the five listed settings screens
- Note: Paths under components/pharmacy are as cited in the input (locate by file name).
- Done when: each console test: a failed query shows a fixed sentence plus a Retry button calling `refetch()`; raw `error.message` never rendered.

## 05.09 Controlled register buttons and boxes are 36 px (h-9)

- Source ids: v3.md V3-13
- Size: M
- Edits: `src/components/pharmacy/controlled-register-console.tsx`
- Defect and evidence:
  - [V3-13] Buttons and boxes under 44 px: controlled-register-console.tsx:120,168,370,393,410,421,435,450 (`h-9` = 36 px). Other listed screens (orders, refill, reports header, onboarding links) not re-measured: need a running app
- Fix (as written):
  - [V3-13] Replace `h-9` with the shared 44 px control size on those screens
- Done when: controlled-register-console test: no `h-9` on the listed controls; shared 44 px control size used.

## 05.10 "Cannot open this" wording on dispensing screens (field.tsx, prescriptions console)

- Source ids: v3.md V3-02
- Size: S
- Edits: `src/components/pharmacy/dispensing/field.tsx`, `src/components/pharmacy/dispensing/prescriptions-console.tsx`
- Defect and evidence:
  - [V3-02] Ten "cannot open this" screens worded ten ways, useless retry links, no way back: dispensing/field.tsx:59 ("surface itself is closed to your role") ... prescriptions-console.tsx:803
- Fix (as written):
  - [V3-02] One shared "not open to your role" card (what it is, who to ask, one button back to Counter/Dashboard) used by all ten; drop retry link when denied
- Note: Write the wording inline; the shared card component is created in pack 12.
- Done when: component tests: refusal reads "This is not open to your role. Ask the owner." with a button back to the Counter and no retry link.

## 05.11 Internal requirement codes printed (PUR-02, POS-10) and demand-method strings

- Source ids: code-audit.md C-07
- Size: S
- Edits: `src/app/(app)/pharmacy/purchasing/orders/page.tsx`, `src/lib/pharmacy/purchasing.ts`, `purchase-approval.ts`, `sales.ts`, `back-in-stock.ts`
- Defect and evidence:
  - [C-07] Internal requirement codes printed (PUR-02, POS-10): `src/app/(app)/pharmacy/purchasing/orders/page.tsx:1315` (prints `approval.policy`); purchasing.ts:242; purchase-approval.ts:186; sales.ts:2897 and :2900 (`'Explicit POS-10 events...'`, `'observed-events-only'`); back-in-stock.ts:232
- Fix (as written):
  - [C-07] Map the two policy codes to plain text; reword the demand method and confidence strings
- Note: Files other than orders/page.tsx are cited without directory (`sales.ts:2897` is most likely the sales router above); locate by name.
- Done when: tests: orders page shows plain approval text, not `approval.policy`; demand-method and confidence strings are plain sentences.
