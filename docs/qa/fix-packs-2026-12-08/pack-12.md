# Pack 12: Menu, top bar, page names and "no access" screens

MIGRATION: no

Items: 9 (M-sized: 4)

Files this pack owns (only this pack may edit them; paths as written in the QA tables, "ACC/" and "FIN/" expanded):

- `src/app/(app)/pharmacy/accounts/page.tsx`
- `src/app/(app)/pharmacy/khata/page.tsx`
- `src/app/(app)/pharmacy/loyalty/page.tsx`
- `src/app/(app)/pharmacy/loyalty/prepaid/page.tsx`
- `src/app/(app)/pharmacy/reports/loading.tsx`
- `src/app/(app)/pharmacy/reports/page.tsx`
- `src/app/(app)/settings/branches/page.tsx`
- `src/app/(app)/team/[id]/member-detail-content.tsx`
- `src/app/(app)/team/team-content.tsx`
- `src/components/layout/sidebar.tsx`
- `src/components/layout/topbar-breadcrumbs.tsx`
- `src/components/layout/topbar.tsx`
- `src/components/pharmacy/cameras/pharmacy-cameras-console.tsx`
- `src/components/pharmacy/no-access-card.tsx (new)`
- `src/lib/abac/pharmacy-sub-roles.ts`
- `src/lib/pharmacy/plain-language.ts`

Rules for the worker: edit only the files above. Evidence below is copied from the QA verification tables (line numbers are on origin/develop b2a01bfc4). A file named in evidence but not listed above is read-only context.

## 12.01 Notifications bell: does not close on Escape or outside click, no focus return, 36 px

- Source ids: perm.md 11, perm.md 20, code-audit.md C-25, code-audit.md C-26
- Size: M
- Edits: `src/components/layout/topbar.tsx`
- Defect and evidence:
  - [11] Notifications panel does not close on Escape or outside click; 36px bell: src/components/layout/topbar.tsx:725 (`h-9 w-9` unless `touchTarget`), :727 (no role, no focus move), :739 (`fixed inset-0` catcher inside the blurred top bar), no Escape handler anywhere in :702-760
  - [20] Small touch targets in shell and dashboard at 375: topbar.tsx:725 (bell `h-9 w-9` default, `touchTarget` opt-in :597-600)
  - [C-25] More menu and Notifications panel do not close on Escape or on tabbing away: topbar.tsx:723-739 (bell panel: no Escape or focus handling, only a click catcher)
  - [C-26] Top bar bell, logo, menu-bar items, breadcrumbs under 44px; shell text under 12px: topbar.tsx:725 (`h-9 w-9` unless `touchTarget`)
- Fix (as written):
  - [11] Rebuild the bell panel on the shared popover/dropdown primitive (Escape, outside press, focus restore) and use 44px
  - [20] Make the bell 44px by default
  - [C-25] Close on Escape anywhere while open, close on focus leaving, return focus to the opener
- Note: The counter More menu half of C-25 is in pack 7; dashboard links of perm:20 in pack 9.
- Done when: topbar test: Escape and outside press close the panel and focus returns to the bell; bell is 44 px by default; the panel is built on the shared popover primitive.

## 12.02 Manager holds "Handle customer orders" but has no menu route to Customer orders

- Source ids: perm.md 15
- Size: S
- Edits: `src/components/layout/sidebar.tsx`
- Defect and evidence:
  - [15] Manager holds Handle customer orders but no menu route to Customer orders: src/components/layout/sidebar.tsx:373-381 (Customer orders only an `activePrefixes` of Counter, gated on `pharmacy:counter`)
- Fix (as written):
  - [15] Add a Customer orders menu entry gated on `pharmacy:orders`
- Done when: sidebar test: a Customer orders entry shows for `pharmacy:orders` holders.

## 12.03 Top bar logo, menu-bar items and breadcrumbs are under 44 px; shell text under 12 px

- Source ids: code-audit.md C-26
- Size: M
- Edits: `src/components/layout/sidebar.tsx`, `src/components/layout/topbar-breadcrumbs.tsx`
- Defect and evidence:
  - [C-26] Top bar bell, logo, menu-bar items, breadcrumbs under 44px; shell text under 12px: sidebar.tsx:1029 (9px "Company workspace"), :1056, :1224 (menu-bar items `h-9`); topbar-breadcrumbs.tsx:125-140
- Fix (as written):
  - [C-26] Set the pharmacy shell to the 44px targets and a 12px minimum text size
- Done when: sidebar and breadcrumbs tests: menu-bar items and breadcrumb links have 44 px targets; no text under 12 px.

## 12.04 Names differ between menu, trail and page title; no title on Prepaid tiers; "Company workspace" on every vertical

- Source ids: v3.md V3-11
- Size: S
- Edits: `src/components/layout/topbar.tsx`, `src/app/(app)/pharmacy/reports/loading.tsx`, `src/app/(app)/pharmacy/loyalty/prepaid/page.tsx`
- Defect and evidence:
  - [V3-11] Names differ between menu, trail and title; Prepaid tiers tab unnamed; "Company workspace" everywhere: sidebar.tsx:412 "Reports & Insights" vs reports/loading.tsx:10 "Reports"; topbar.tsx:109 ("Company workspace"), :224 ("Search company hub"); loyalty/prepaid/page.tsx has no `metadata` export (loyalty/page.tsx:32 has one)
- Fix (as written):
  - [V3-11] add prepaid metadata title; vertical-aware workspace label
- Note: The marketing title is in pack 11.
- Done when: tests: reports loading title equals the menu name; prepaid page exports `metadata`; the top-bar workspace label is vertical-aware.

## 12.05 Breadcrumb and index show raw address words and different names for one screen

- Source ids: v1.md 14, v2.md 13, v3.md V3-10
- Size: S
- Edits: `src/components/layout/topbar-breadcrumbs.tsx`, `src/app/(app)/pharmacy/accounts/page.tsx`, `src/lib/pharmacy/plain-language.ts`
- Defect and evidence:
  - [14] Same screen has up to three names; raw slugs in breadcrumb: `src/components/layout/topbar-breadcrumbs.tsx:36-49`: `liquidity-kpi` was added, but `/pharmacy/accounts/provider-refunds` is still missing (shows "Provider Refunds"), cash-flow still "Classified cash-flow projection" (`:40`) versus page title "Cash flow" (`plain-language.ts:503`), `journal-evidence-export` (`:45`) versus "Download account entries" (`plain-language.ts:535`), `account-activity-bridge` (`:36`) versus "Account activity" (`plain-language.ts:582`), `cheque-maturity` (`:41`) versus "Cheques due" (`plain-language.ts:601`). Index titles `src/app/(app)/pharmacy/accounts/page.tsx:33,63,68,92` and eyebrows ("Pharmacy / accounts" `plain-language.ts:534`
  - [13] Breadcrumb shows raw address words and names differing from the page title: `src/components/layout/topbar-breadcrumbs.tsx:40-52` `routeLabels` has no pharmacy inventory/purchasing/medicines/regulatory sub-pages; fallback `formatSegment` at `:63-69` and `:120-123` gives "Drap-recalls", "Fbr-tier-1"
  - [V3-10] Breadcrumb shows raw web address pieces ("Data-export"): src/components/layout/topbar-breadcrumbs.tsx:62-68 `formatSegment` fallback used at :103-105; routeLabels (lines 36-51) holds no entry for settings/data-export, pharmacist-check, provider-refunds, reports/branch-comparison, repeat-purchasing, supplier-credit-follow-up
- Fix (as written):
  - [14] Make the index, breadcrumb map and `PageHeader` heading read from one shared title table; add the provider-refunds route
  - [13] Add `routeLabels` entries for the 15 sub-routes matching each page title
  - [V3-10] Add the missing routeLabels entries (or have pages register their heading)
- Note: Do not edit the individual accounts pages: the table in plain-language.ts is the source they already read.
- Done when: breadcrumbs test: every pharmacy sub-route has a `routeLabels` entry equal to its page title; accounts index, breadcrumb map and PageHeader read one shared title table; provider-refunds route added.

## 12.06 Ten "cannot open this" screens worded ten ways with useless retry links (shared card)

- Source ids: v3.md V3-02
- Size: M
- Edits: `src/app/(app)/pharmacy/khata/page.tsx`, `src/app/(app)/pharmacy/loyalty/page.tsx`, `src/app/(app)/pharmacy/reports/page.tsx`, `src/components/pharmacy/cameras/pharmacy-cameras-console.tsx`, `src/app/(app)/settings/branches/page.tsx`, `src/components/pharmacy/no-access-card.tsx (new)`
- Defect and evidence:
  - [V3-02] Ten "cannot open this" screens worded ten ways, useless retry links, no way back: khata/page.tsx:145-155 ("package are required", "Reset selection and retry" to same page) ... loyalty/page.tsx:160-190 ... reports/page.tsx:123,154 ... pharmacy-cameras-console.tsx:273 ... settings/branches/page.tsx:33
- Fix (as written):
  - [V3-02] One shared "not open to your role" card (what it is, who to ask, one button back to Counter/Dashboard) used by all ten; drop retry link when denied
- Note: This pack creates the shared component. Parts of V3-02 on other screens are in packs 05 and 11. "Who to ask" default: "the owner".
- Done when: tests per screen: refusal shows the shared card (what it is, who to ask, one button back to Counter/Dashboard) and no retry link.

## 12.07 Manager is offered Reports & Insights but the page refuses

- Source ids: perm.md 3
- Size: S
- Edits: `src/app/(app)/pharmacy/reports/page.tsx`
- Defect and evidence:
  - [3] Manager sees Reports & Insights, dashboard and Role access say managers get reports, page refuses: page lock needs the grant itself: src/app/(app)/pharmacy/reports/page.tsx:113-121 ... server already allows manager by branch: src/server/routers/pharmacy-reports.ts:111-125; wording still promises it: pharmacy-staff-home.tsx:32, pharmacy-sub-roles.ts:570-572
- Fix (as written):
  - [3] Make the page lock use `pharmacyReportAccessDetail` (branches non-empty) instead of `can('reports:operational')`, so the page matches the menu and the router
- Note: The fix is the page lock only (the input also notes the menu already offers the route and the Manager role template deliberately lacks `reports:operational`: do not change either). "Small decision": managers read branch reports (every other surface already says yes).
- Done when: reports page test: a branch-assigned manager passes the page lock via `pharmacyReportAccessDetail` (branches non-empty); a user with no branches is refused.

## 12.08 Role access panel text disagrees with screens

- Source ids: perm.md 16
- Size: S
- Edits: `src/lib/abac/pharmacy-sub-roles.ts`
- Defect and evidence:
  - [16] Role access panel text disagrees with screens (manager reports, owner ticks, cashier khata): Manager reports: see 3 (pharmacy-sub-roles.ts:570-572); cashier khata line pharmacy-sub-roles.ts:68-69 vs owner-only khata/page.tsx:150; owner Admin explanation not present in the panel text
- Fix (as written):
  - [16] Fix 3 first; reword the cashier khata line to "inside a bill only"; add one line saying what Admin adds
- Note: Small decision: confirm khata for cashier is bill-only; default is the wording in the fix.
- Done when: pharmacy-sub-roles test: cashier khata line reads "inside a bill only"; one line says what Admin adds.

## 12.09 Staff profile pages show agency words

- Source ids: perm.md 19
- Size: M
- Edits: `src/app/(app)/team/team-content.tsx`, `src/app/(app)/team/[id]/member-detail-content.tsx`
- Defect and evidence:
  - [19] Staff profile pages show agency words: src/app/(app)/team/team-content.tsx:116 ("across N departments"); team/[id]/member-detail-content.tsx:191 (eyebrow "FIRM"), :328 ("Shared projects"), :1246 ("Performance Notes"). List eyebrow already fixed for pharmacy: team-content.tsx:73
- Fix (as written):
  - [19] Vertical-switch the strings for pharmacy workspaces and hide project/performance blocks
- Note: Kept as a pharmacy-workspace fix. If you read the "agency" scope rule as covering it, drop it.
- Done when: team page tests: for a pharmacy workspace the eyebrow, "Shared projects" and "Performance Notes" blocks are hidden or reworded; other verticals unchanged.
