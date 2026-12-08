# Pack 04: Approval authenticator: set-up, recovery codes and lock-out messages

MIGRATION: no

Items: 11 (M-sized: 2)

Files this pack owns (only this pack may edit them; paths as written in the QA tables, "ACC/" and "FIN/" expanded):

- `src/app/(app)/settings/approval-authenticator-section.tsx`
- `src/app/(app)/settings/settings-content.tsx`
- `src/app/approval-authenticator-setup/page.tsx`
- `src/app/approval-authenticator-setup/setup-form.tsx`
- `src/lib/password-reauthentication.ts`
- `src/lib/totp.ts`
- `src/server/routers/approval-authenticator.ts`

Rules for the worker: edit only the files above. Evidence below is copied from the QA verification tables (line numbers are on origin/develop b2a01bfc4). A file named in evidence but not listed above is read-only context.

## 04.01 Five password entries lock the person out with "Too many attempts. Try later." and no time

- Source ids: authcode.md 2
- Size: S-M
- Edits: `src/lib/password-reauthentication.ts`, `src/server/routers/approval-authenticator.ts`
- Defect and evidence:
  - [2] Five password entries in 15 min lock the person out, "Too many attempts. Try later." with no time: src/lib/password-reauthentication.ts:24-25 (counted before the password is checked, 5 per 15 min, never refunded on success); src/server/routers/approval-authenticator.ts:87-89 (message without time)
- Fix (as written):
  - [2] Count only wrong passwords (or refund on success, `refundRateLimit` exists in src/lib/rate-limit.ts); put `retryAfter` into the message; exempt the set-up that follows a recovery code
- Done when: password-reauthentication test: a correct password does not consume the limit (or is refunded); the lock message carries retry time; set-up after a recovery code is exempt.

## 04.02 New approver locked to set-up screen with no name, pharmacy or "no phone" guidance (copy only)

- Source ids: authcode.md 1
- Size: S
- Edits: `src/app/approval-authenticator-setup/page.tsx`
- Defect and evidence:
  - [1] New approver locked to set-up screen; nothing for people with no smartphone; no name or pharmacy shown: src/app/approval-authenticator-setup/page.tsx:41-45 (text says only "Your account opens once the app is set up"; no name, pharmacy or who to ask); src/lib/approval-authenticator-gate.ts:140 (`setupRequired = approver && required && !authenticator`)
- Fix (as written):
  - [1] Add signed-in name, pharmacy name and one line "no phone? ask your owner, who can switch the pharmacy to PINs".
- Note: Deferring the gate is not included (owner question).
- Done when: setup page test: shows signed-in name, pharmacy name and the "no phone? ask your owner" line.

## 04.03 Turning the authenticator rule ON is one tap with no warning (confirmation step)

- Source ids: authcode.md S1
- Size: M
- Edits: `src/app/(app)/settings/approval-authenticator-section.tsx`, `src/server/routers/approval-authenticator.ts`
- Defect and evidence:
  - [S1] Turning authenticator ON is one tap, no warning, locks all approvers: src/app/(app)/settings/approval-authenticator-section.tsx:291-297 (`required` true sends `setRequired.mutate({ required: true })` at once); src/server/routers/approval-authenticator.ts:496-497 and 553-557 (no confirmation, no list of affected people)
- Fix (as written):
  - [S1] Confirmation step listing who will be asked and that they cannot work until done; server-side same list
- Note: Only the confirm step. "Start tomorrow / next sign-in" is an owner question.
- Done when: section test: switching on shows a confirmation listing who will be asked; server returns the same list; no state change without confirm.

## 04.04 Recovery codes lost for good if the tab closes; no way to remake; no Copy/Print

- Source ids: authcode.md 5
- Size: M
- Edits: `src/app/approval-authenticator-setup/setup-form.tsx`, `src/app/(app)/settings/approval-authenticator-section.tsx`, `src/server/routers/approval-authenticator.ts`
- Defect and evidence:
  - [5] Recovery codes lost for good if tab closed; no way to see or remake them; no Copy/Print: src/app/approval-authenticator-setup/setup-form.tsx:169-209 (no Copy/Print/Download; Continue only gated by a tick in page memory); src/app/(app)/settings/approval-authenticator-section.tsx:448-483 (only "Use a recovery code"); no procedure remakes codes (grep for regenerate finds only the platform MFA card)
- Fix (as written):
  - [5] New `regenerateRecoveryCodes` mutation (password or current code) plus a Settings button; Copy and Print buttons on the last step
- Done when: router test: `regenerateRecoveryCodes` needs password or a current code and replaces the old set; setup-form test: Copy and Print buttons on the last step.

## 04.05 Recovery code refused when a space replaces the dash

- Source ids: authcode.md S7
- Size: S
- Edits: `src/lib/totp.ts`, `src/server/routers/approval-authenticator.ts`
- Defect and evidence:
  - [S7] Recovery code refused unless typed exactly: src/lib/totp.ts:125-127 lowercases and strips whitespace, but a space typed in place of the dash gives `a1b2c3d4e5`, which does not match the stored hash of `a1b2c-3d4e5` (generate at totp.ts:116-119); src/server/routers/approval-authenticator.ts:369-371. Each refused try also costs one password entry (finding 2)
- Fix (as written):
  - [S7] In `useRecoveryCode` rebuild the canonical `xxxxx-xxxxx` form from the hex characters typed before hashing (works for old stored hashes, no migration)
- Done when: router/totp test: "a1b2c 3d4e5" and "a1b2c3d4e5" both verify against a stored hash of "a1b2c-3d4e5".

## 04.06 Refresh during set-up silently changes the key

- Source ids: authcode.md 3
- Size: S-M
- Edits: `src/server/routers/approval-authenticator.ts`, `src/app/approval-authenticator-setup/setup-form.tsx`
- Defect and evidence:
  - [3] Refresh during set-up silently changes the key: src/server/routers/approval-authenticator.ts:268-274 (every begin makes a new secret and overwrites the pending one); src/app/approval-authenticator-setup/setup-form.tsx:29 (step held only in memory)
- Fix (as written):
  - [3] Reuse the pending unconfirmed secret for a short time (decrypt and return it) or show "This is a new key, remove the earlier entry"
- Done when: router test: a second `begin` within the window returns the same pending secret (or the page says "This is a new key, remove the earlier entry").

## 04.07 Admin sees "Reset" for their own authenticator, then is refused

- Source ids: authcode.md 6
- Size: S
- Edits: `src/app/(app)/settings/approval-authenticator-section.tsx`, `src/server/routers/approval-authenticator.ts`
- Defect and evidence:
  - [6] Admin sees "Reset" for own authenticator, then is refused: src/app/(app)/settings/approval-authenticator-section.tsx:549-617 (every enrolled member listed, incl. self, Reset always shown); src/server/routers/approval-authenticator.ts:395-414 (`members` has no reset flag); src/lib/approval-authenticator.ts:322 (refusal)
- Fix (as written):
  - [6] Return `canReset` per member from `members` using `approvalAuthenticatorResetDenial`; hide Reset or show "Only the owner can reset yours"
- Done when: router test: `members` returns `canReset` per member; section test hides Reset or shows "Only the owner can reset yours".

## 04.08 After an admin resets someone, no word to either person

- Source ids: authcode.md S2
- Size: S-M
- Edits: `src/server/routers/approval-authenticator.ts`, `src/app/approval-authenticator-setup/page.tsx`, `src/app/(app)/settings/approval-authenticator-section.tsx`
- Defect and evidence:
  - [S2] After an admin resets someone, no word to that person: src/server/routers/approval-authenticator.ts:467-487 (delete only, no notice); setup page text unchanged (page.tsx:41-45); reset box has no pre-warning (section.tsx:588-601)
- Fix (as written):
  - [S2] Warning text before "Confirm reset"; setup page line "An administrator reset your authenticator" (needs a flag or audit lookup)
- Done when: section test: warning text before "Confirm reset"; setup page shows "An administrator reset your authenticator" when the reset flag is set.

## 04.09 Every refused code gets the same message; clock skew and one-use not explained

- Source ids: authcode.md 4
- Size: S
- Edits: `src/server/routers/approval-authenticator.ts`
- Defect and evidence:
  - [4] Every refused code gets the same message; clock skew and one-use not explained: src/server/routers/approval-authenticator.ts:323 ("That code is incorrect. Try again."); setup confirm step spends the code (324-329, lastUsedStep)
- Fix (as written):
  - [4] Add one line: codes change every 30 s, each works once, set phone clock to automatic
- Done when: router test: the refusal message includes "codes change every 30 seconds, each works once, set your phone clock to automatic".

## 04.10 On a phone the QR cannot be scanned; the key has no Copy button

- Source ids: authcode.md 10
- Size: S
- Edits: `src/app/approval-authenticator-setup/setup-form.tsx`
- Defect and evidence:
  - [10] On a phone the QR cannot be scanned; key has no Copy button: src/app/approval-authenticator-setup/setup-form.tsx:129-140 (instructions say "Scan this QR code"; key in one unbroken `break-all` code block; no Copy, no `otpauth://` link)
- Fix (as written):
  - [10] Copy button, key in groups of four, "Open in authenticator app" link using the existing `otpauthUri`
- Done when: setup-form test: Copy button, key shown in groups of four, "Open in authenticator app" link built from the existing `otpauthUri`.

## 04.11 Two "authenticator" cards in Settings look the same

- Source ids: authcode.md 9
- Size: S
- Edits: `src/app/(app)/settings/settings-content.tsx`, `src/app/(app)/settings/approval-authenticator-section.tsx`
- Defect and evidence:
  - [9] Two "authenticator" cards in Settings look the same: src/app/(app)/settings/settings-content.tsx:1190-1195 ("Two-Factor Authentication ... extra sign-in check", no mention of the separate approvals app); src/app/(app)/settings/approval-authenticator-section.tsx:120-125
- Fix (as written):
  - [9] One sentence on each card: "for signing in" vs "for approving refunds and discounts; separate from the other"
- Done when: settings test: each card carries one sentence saying "for signing in" vs "for approving refunds and discounts; separate from the other".
