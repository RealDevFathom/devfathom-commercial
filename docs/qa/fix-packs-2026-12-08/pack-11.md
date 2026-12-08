# Pack 11: Licence form, branch readiness and marketing screen wording

MIGRATION: no

Items: 12 (M-sized: 3)

Files this pack owns (only this pack may edit them; paths as written in the QA tables, "ACC/" and "FIN/" expanded):

- `src/app/(app)/pharmacy/marketing/page.tsx`
- `src/app/(app)/pharmacy/regulatory/page.tsx`
- `src/app/api/upload/route.ts`
- `src/components/pharmacy/fbr-tier1-check.tsx`
- `src/components/pharmacy/marketing/voucher-panel.tsx`
- `src/components/pharmacy/onboarding-console.tsx`
- `src/components/pharmacy/regulatory-profile-form.tsx`
- `src/lib/pharmacy/approval-status.ts`
- `src/lib/pharmacy/counter-setup.ts`
- `src/lib/pharmacy/onboarding.ts`

Rules for the worker: edit only the files above. Evidence below is copied from the QA verification tables (line numbers are on origin/develop b2a01bfc4). A file named in evidence but not listed above is read-only context.

## 11.01 "Save this version" with no licence evidence shows no visible error

- Source ids: branch2.md B2-2
- Size: S
- Edits: `src/components/pharmacy/regulatory-profile-form.tsx`
- Defect and evidence:
  - [B2-2] "Save this version" with no licence evidence shows no visible error: Focus targets `[name="${first}"]`: regulatory-profile-form.tsx:241; that name is the hidden input at :731, so focus does nothing and the message at :715 stays off screen
- Fix (as written):
  - [B2-2] In onError, if first is licenceEvidenceFileRef focus/scroll to `#licenceEvidence` (:722)
- Done when: regulatory-profile-form test: submitting without licence evidence focuses and scrolls to `#licenceEvidence` with the message visible.

## 11.02 After a failed upload the older "Upload a scan..." message hides the real reason

- Source ids: branch2.md B2-3
- Size: S
- Edits: `src/components/pharmacy/regulatory-profile-form.tsx`, `src/app/api/upload/route.ts`
- Defect and evidence:
  - [B2-3] After a failed upload the older "Upload a scan..." message hides the real reason: `errors.licenceEvidenceFileRef ?? uploadError`: regulatory-profile-form.tsx:715; the old error is cleared only on success (:293), not at the start of uploadEvidence (:277-278). Wording "Uploads are unavailable." unchanged: src/app/api/upload/route.ts:110
- Fix (as written):
  - [B2-3] In uploadEvidence clear `errors.licenceEvidenceFileRef` on choose; prefer uploadError when set; add a next step to the 503 text
- Done when: form test: the stale error clears on choosing a file; `uploadError` wins; the 503 text names a next step.

## 11.03 Licence form questions an owner cannot answer (copy-only parts)

- Source ids: branch2.md B2-6
- Size: M
- Edits: `src/components/pharmacy/regulatory-profile-form.tsx`
- Defect and evidence:
  - [B2-6] Licence form questions an owner cannot answer (two province boxes, roster, date labels, retention defaults, "Provisional" category): Two province controls: regulatory-profile-form.tsx:154 ("Province this branch operates in") and :528 ("Province", single option :536-546); roster is free text with no upload: :795-812; "Registered from/to": :815, :832; retention defaults 5/6/10 with no source: :878-930 (`defaultValue` 5 at ~:889); "Provisional — awaiting DevFathom rule review" option: :666; "never edited": :467
- Fix (as written):
  - [B2-6] Copy-only: single province line; say roster is a note or add upload; name dates "Pharmacist registration valid from/to" ... hide the provisional category and show the DevFathom-must-confirm line instead
- Note: Citing retention minimums is excluded (legal figures need an owner answer).
- Done when: form test: one province line; roster hint says it is a note; date labels read "Pharmacist registration valid from/to"; provisional category hidden with the DevFathom-must-confirm line.

## 11.04 Regulatory profile: "IN FORCE" beside "cannot operate yet" (top sentence)

- Source ids: v2.md 9
- Size: S
- Edits: `src/components/pharmacy/regulatory-profile-form.tsx`
- Defect and evidence:
  - [9] Regulatory profile: "IN FORCE" next to "cannot operate yet"; no licence category or schedules for Punjab: `src/components/pharmacy/regulatory-profile-form.tsx:456`, `:525`, `:652`, `:747`, `:754` (wording and empty pickers); rule sets still treated provisional unless explicitly `false` (`src/lib/pharmacy/regulatory-profile-form.ts:242`)
- Fix (as written):
  - [9] Show one sentence at the top: "This branch can / cannot sell today, because ...", and say what the owner does
- Note: The reviewed Punjab rule set is data work and excluded.
- Done when: form test: top of the form shows "This branch can / cannot sell today, because ..." and what the owner does.

## 11.05 "Save this version" is a default-size button

- Source ids: v2.md 12
- Size: S
- Edits: `src/components/pharmacy/regulatory-profile-form.tsx`
- Defect and evidence:
  - [12] Buttons and boxes 28-32px, below 44px; field shapes differ: `regulatory-profile-form.tsx:943` "Save this version" default Button
- Fix (as written):
  - [12] Use `size="touch"` and `min-h-11` on those controls (or raise the default for form contexts)
- Done when: form test: the button renders with `size="touch"`.

## 11.06 Regulatory page shows "not available to you" for any failure

- Source ids: v2.md 4
- Size: S
- Edits: `src/app/(app)/pharmacy/regulatory/page.tsx`
- Defect and evidence:
  - [4] Cashier "no access" messages are system language with no next step: `regulatory/page.tsx:31-47` (bare `catch {}` shows "not available to you" for any failure, no link)
- Fix (as written):
  - [4] make the regulatory catch distinguish a permission refusal from a load failure
- Done when: regulatory page test: a thrown load error reads "could not be loaded" with retry; a permission refusal reads "ask the owner".

## 11.07 FBR check card uses compact padding

- Source ids: v2.md 15
- Size: S
- Edits: `src/components/pharmacy/fbr-tier1-check.tsx`
- Defect and evidence:
  - [15] Small layout slips against the Studio contract: `src/components/pharmacy/fbr-tier1-check.tsx:155` `SectionCard compact` = `p-2`
- Fix (as written):
  - [15] Drop `compact` on the FBR card
- Done when: fbr-tier1-check test: SectionCard rendered without `compact`.

## 11.08 Counter tells cashier "ask your owner or manager" for a licence the manager cannot fix

- Source ids: branch2.md B2-4
- Size: S
- Edits: `src/lib/pharmacy/counter-setup.ts`
- Defect and evidence:
  - [B2-4] Counter tells cashier "ask your owner or manager"; manager cannot open the screen, owner cannot finish it: `ASK_OWNER_OR_MANAGER`: src/lib/pharmacy/counter-setup.ts:112 and :168; regulatory screen is admin only: src/server/routers/pharmacy-onboarding.ts:437 (`adminProcedure`); owner for PROFILE_MISSING still sent to the form (counter-setup.ts:65-68) before learning rules are provisional (:69-74)
- Fix (as written):
  - [B2-4] Name "the owner" for regulatory reasons; for PROFILE_MISSING on a province whose rules are provisional say DevFathom must confirm first (check rule state before choosing the link)
- Note: pharmacy-onboarding.ts is read-only context.
- Done when: counter-setup test: regulatory reasons name "the owner"; PROFILE_MISSING on a provisional province says DevFathom must confirm first.

## 11.09 Owner screens disagree about an unlicensed branch (Step 4 and "can sell now")

- Source ids: branch2.md B2-5, branch2.md B2-9
- Size: M
- Edits: `src/lib/pharmacy/onboarding.ts`, `src/lib/pharmacy/approval-status.ts`, `src/components/pharmacy/onboarding-console.tsx`
- Defect and evidence:
  - [B2-5] Owner screens disagree about the unlicensed branch (counter blocks, home says "can sell now" and Step 4 DONE, others silent): "It can sell now": src/lib/pharmacy/approval-status.ts:27; Step 4 uses only the branch with the newest in-force profile: src/lib/pharmacy/onboarding.ts:272-283, :303-305.
  - [B2-9] Saving Johar Town's licence would flip Step 4 back to "not done" for the whole pharmacy: Same selection as B2-5: onboarding.ts:275-283 picks the single branch with the newest effective profile, :303-305 judges only it
- Fix (as written):
  - [B2-5] Step 4: evaluate every active branch and show "n of m branches"; add one shared "this branch cannot sell or send stock yet" banner to branch-picking screens
  - [B2-9] Same fix as B2-5 (judge every active branch, or the branch that currently can operate)
- Note: Create the shared "this branch cannot sell or send stock yet" banner and use it on the onboarding and counter-setup screens only; wiring it into other pages is left for a later wave to avoid file collisions. (The input says the branch-cannot-sell advice today exists only on counter screens.)
- Done when: onboarding tests: Step 4 judges every active branch and shows "n of m branches"; saving one branch's licence cannot flip Step 4 back for the others; approval-status no longer says "It can sell now" for a blocked branch.

## 11.10 Marketing reads like a test bench (sandbox, bounded batch, causal uplift)

- Source ids: v3.md V3-04, v3.md V3-02
- Size: M
- Edits: `src/app/(app)/pharmacy/marketing/page.tsx`, `src/components/pharmacy/marketing/voucher-panel.tsx`
- Defect and evidence:
  - [V3-04] Marketing reads like a test bench (sandbox, bounded batch, causal uplift): marketing/page.tsx:189 ("Local sandbox only"), :193-201 ("Run bounded sandbox batch"), :314 ("Adapter fault"), :372-375 ("causal uplift"), :463, :555 ("Churn score"), :601,:613; voucher-panel.tsx:188-189 ("Rs" not PKR)
  - [V3-02] Ten "cannot open this" screens worded ten ways, useless retry links, no way back: marketing/page.tsx:123-136 ("Reload marketing")
- Fix (as written):
  - [V3-04] Rewrite the copy in plain words; say once that messages are not sent yet; Rs to PKR
  - [V3-02] One shared "not open to your role" card (what it is, who to ask, one button back to Counter/Dashboard) used by all ten; drop retry link when denied
- Note: PR 2405 (WhatsApp rework) is not on the exclusion list; if it removes the sandbox parts, drop those lines. voucher-panel.tsx path as cited (locate by name).
- Done when: marketing page test: no "sandbox", "bounded batch", "Adapter fault", "causal uplift" or "Churn score"; one line says messages are not sent yet; the refusal has no retry link.

## 11.11 Voucher panel prints "Rs" without the shared money format

- Source ids: money.md 8
- Size: S
- Edits: `src/components/pharmacy/marketing/voucher-panel.tsx`
- Defect and evidence:
  - [8] Money is written six different ways (commas, currency, "Rs", "currency not confirmed"): `marketing/voucher-panel.tsx:124`
- Fix (as written):
  - [8] Make one shared money formatter (en-PK, commas, two decimals, "PKR") and use it on every screen above.
- Note: Same file as the V3-04 item above; the same worker owns both.
- Done when: voucher-panel test: amounts render through the shared `formatMinor`.

## 11.12 Marketing page title differs from the menu name

- Source ids: v3.md V3-11
- Size: S
- Edits: `src/app/(app)/pharmacy/marketing/page.tsx`
- Defect and evidence:
  - [V3-11] Names differ between menu, trail and title; Prepaid tiers tab unnamed; "Company workspace" everywhere: "Marketing & growth" vs marketing/page.tsx:95 "Marketing"
- Fix (as written):
  - [V3-11] Align titles to menu names
- Done when: marketing page test: page title equals the menu name "Marketing & growth".
