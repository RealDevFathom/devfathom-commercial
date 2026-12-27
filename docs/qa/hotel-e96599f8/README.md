# Hotel end-to-end QA report

26 December 2026 · Studio · Chromium 156 · [Tested develop revision](https://github.com/RealDevFathom/devfathom-commercial/commit/e96599f803c0fc7bbeef1af58b65fcbaf1301019)

[Visual matrix](matrix.csv) · [Test results](suite-results.csv) · [Evidence index](evidence/README.md)

## 1. Release decision

### Hold broad rollout

Across 20 user stories, the review found 3 release blockers, 15 medium-priority findings and 5 smaller usability issues. Hold a broad release until concurrent edits, confirmed functions and stay dates pass the retests in section 2.

| Priority | Reproduced failure | Business impact |
|---|---|---|
| P1 · H01 | Refresh lets a stale editor overwrite a newer save. | A venue can revert to an old price, or a withdrawn dinner can become included again. |
| P1 · H02 | A confirmed function blocks a space but is absent from the event diary. | Staff cannot manage the booking in the diary or release it from the space. |
| P1 · H03 | Central reservations drops the departure date. | A four-night request reaches the reservation form as one night. |

### What worked

A guest booked a stay and cancelled it through a private link. Staff confirmed a walk-in, took an advance, moved the guest, reversed a charge, refunded part of the deposit and completed an early checkout. The night audit preserved the prior day's results after a later correction. The ledger balanced.

| Check | Result |
|---|---|
| Automated coverage | 1,168 Hotel tests across 57 files and 78 support-session tests across 7 files passed. These include 113 database tests. |
| Public booking | Desktop Chromium and Pixel 7 emulation passed the public booking spec at default timing in an isolated rerun. |
| Browser coverage | 464 combinations across 29 screens. See the visual review for exceptions and the CSV for individual results. |
| Environment | Local production build of develop at e96599f80, run on 26 December 2026 in Asia/Karachi with fictional guests and PKR amounts. |

P1 means a release blocker for the affected workflow. P2 means staff can complete work with a workaround or face a material usability risk. P3 means a smaller usability or wording issue. These priorities are QA judgments.

## 2. Release blockers

### H01 · P1 · A refresh can discard another editor's work

Open the same space in two tabs. In A, edit the teardown time from 15 to 17 minutes. In B, change the hourly price from PKR 1,250.25 to 1,111.11 and save. Use Refresh spaces in A while its editor remains open. The row now displays the new price but the form still contains the old one. Saving A returns 200 and the old price survives reload. Without the refresh, the stale save is rejected with 409.

Repeat with meal plan HALF-A. Change only its name in A, remove Dinner in B, save B, then refresh and save A. Dinner returns. No initial conflict is needed.

**Retest** Keep the revision tied to the values loaded into the editor. After refresh, reject or explicitly reconcile stale saves. Verify both prices and entitlements after reload, including when the user only changed the name.

### H02 · P1 · Confirmed functions disappear from the diary

In Function spaces, use Book time to create a Confirmed function for Orchid A on 7 July 2027 from 18:45 to 20:00. Reload. The entry remains in the space with no release action. Filter Banquets and events to that date. It shows no events. Creating one for the same hall and time returns 409.

**Retest** Route confirmations through the event workflow or provide a linked, manageable booking. Verify existing confirmations can be found, cancelled and rebooked. A normal diary-created event did support cancellation and reuse.

### H03 · P1 · Central search loses three nights

Compare four assigned properties for 6–10 February 2027. Select Start reservation for Harbour Hotel. The link includes both dates. The form keeps 6 February but changes departure to 7 February. This is visible before pricing. The separate onboarding check blocked quoting on this unfinished chain, so no incorrect transaction was completed.

**Retest** Pass both dates into a new reservation, enforce minimum nights and show any adjustment. On an active chain, verify a four-night quote and four reserved nights. Repeat across a month boundary.

### Engineering references

H01 involves the edit forms in function-spaces-panel.tsx and meal-plans-panel.tsx. H02 spans hotel-function-spaces.ts and hotel-events.ts. For H03 follow distribution-panel.tsx through stay-page.tsx into reservation-form.tsx. See the accompanying evidence for screenshots.

## 3. Front desk and accounting

### A walk-in from quote through early checkout

A two-night Standard Queen stay quoted PKR 36,000 plus 3,600 tax. The desk placed a 15-minute hold, confirmed room 103 and recorded a PKR 4,000 advance. An incomplete identifier was rejected. A synthetic identifier was accepted and hidden after saving. Checkout was disabled with PKR 15,800 due after the advance.

Staff extended the stay by one night, moved the guest to 104 and checked out on the arrival date. Both 103 and 104 became vacant and dirty. The invoice charged one night. No unused future night was billed.

| Folio FOL-2026-000009 | PKR | Result |
|---|---|---|
| First night plus 10% tax | 19,800 | 18,000 room and 1,800 tax |
| Two breakfasts and reversal | 0 | 3,300 posted and reversed with a reason |
| Cash advance less cash refund | 3,500 | 4,000 received and 500 returned |
| Bank and external terminal | 16,300 | 10,000 bank and 6,300 terminal |
| Final balance | 0 | Closed at zero. Reprint date issue in H20. |

### Night audit and independent reconciliation

The first preview blocked close for overdue room 202. Staff checked out the settled guest, checked in room 101 and reviewed the remaining no-show. The close advanced 26 December to 27 December. Two of nine sellable units were occupied at close. Three stays were billed, including the early departure.

| Closed-day measure | Application and independent check |
|---|---|
| Room revenue and tax | PKR 61,000 net plus 6,100 tax matched the signed folio entries. |
| Collections and refunds | PKR 20,300 received less 500 refunded matched the tender register. |
| Receivables | PKR 19,150 opening plus 67,100 billed less 19,800 net receipts equalled 66,450 outstanding. |
| Later correction | Reversing a different guest's breakfast on 27 December posted −1,500 net and −150 tax. The stored 26 December snapshot remained identical. |
| Full demo journal | After the correction, 19 entries and 48 lines balanced individually. Debits and credits were each PKR 237,900 across all seeded and tested days. |

## 4. User stories and outcomes

### Guest, operator and staff

Each row records an observed outcome. Partial means at least one material exception or an incomplete step. The issue IDs refer to the reproduction and field notes in this report.

| User story | Outcome | What the test established |
|---|---|---|
| Owner requests access | Pass | Venue submitted with zero rooms and no check-in fields. A simulated 503 kept the form intact. Retry returned 201 and pending approval. |
| Operator provisions a property | Partial | Used platform commands to provision separate test workspaces. An operator enrolled in MFA and checked readiness in the console. The original request was not converted through a live invitation. |
| Manager opens a hotel | Partial | Password change, invalid timezone feedback, tax settings, audit rollover and room type reached 6/6. A mode change can obstruct the next save. See H08. |
| Owner restricts staff | Pass | A manager initially had no property. Assignment allowed Harbour Hotel only. Another branch remained unavailable. Revoking access removed the property. |
| Guest books directly | Pass | Quote, hold, confirmation, reopen, cancellation and reload worked on desktop and mobile. Replaced and revoked links stopped working. A sold suite became unavailable. |
| Desk sells the final room | Partial | Two staff saw one remaining suite. Exactly one hold succeeded. The other received 409 but saw stale availability. See H09. |
| Agent manages a group | Pass | Two Deluxe Twins for two nights totalled PKR 110,000. Promotion was blocked with one left. Cancellation freed capacity, then promotion and cancellation cleared the queue. |
| Central agent compares properties | Fail | Comparison enforced the 31-night limit. The selected departure was dropped on handoff. See H03. |
| Front desk and cashier settle a stay | Partial | The advance, identity check, move, extension, early departure, refund and split settlement passed. The reprint date changed. See H20. |
| Auditor closes the property | Partial | The close and correction matched the records. The printed report omitted sections. See H19. |

## 5. Operational coverage

### Property, service and sales
| User story | Outcome | What the test established |
|---|---|---|
| Manager configures inventory | Partial | A four-bed dorm showed one bed ready independently. Apartment inventory persisted as a unit. Room history and availability labels can mislead staff. See H06. |
| Housekeeper turns a room | Pass | On a 375 px screen, assign, start, finish, mark clean and inspect room 105. Reload preserved the result. Housekeeper access excluded reports and maintenance. |
| Engineer resolves a repair | Pass | Room 106 repair and lost property were recorded. Resolution was required before closure and persisted afterwards. |
| Revenue manager publishes prices | Partial | A dated PKR 13,900 plan published. Meal plans supported outlets, cutoffs, Urdu names and withdrawal. Concurrent edits can reverse a colleague's change. See H01. |
| Banquet team sells a function | Partial | A 121-minute event used three started hours. PKR 3,750.75 plus 450.09 tax equalled 4,200.84. Excess payments and refunds were blocked. Deposit, refund, cancellation, re-quote and a separate paid completion passed. See H02, H07 and H21. |
| Marketing manages messages | Partial | Approval, consent, one personalized render and duplicate suppression worked. Edits can be saved unintentionally, and previews can become stale. See H04 and H05. |
| Staff offers an extra | Partial | Accepted breakfast posted 1,500 plus 150 tax once. Declined transfer posted nothing. Add, edit and retire worked. Some offer settings conflict with eligibility. See H10. |
| Marketing honors consent | Pass | Granting WhatsApp marketing permission queued one eligible guest during quiet hours. Withdrawal returned the count to zero. No external message was sent. |
| Agent records referrals | Partial | A 12.5% agency and a local channel referral persisted. Repeat references did not duplicate a referral. Validation uses the wrong unit. See H11. |
| Partner checks availability | Pass | A local partner key returned availability for one night, refused zero and 32 nights, and returned 401 after revocation. A separate baseline ledger export balanced across 18 lines. |

The API and ledger-export exercise used a separate copy of the Pro demo. Its smaller opening balance is independent of the closed shift in section 3.

## 6. Other defects and retests

### P2 · Data entry and guest communication

**H04 · Opening a draft writes unsaved edits.** Edit the English WhatsApp booking confirmation without saving. Choose New draft, then Open draft version 1. A save request returns 200 and the draft retains the text after reload. Opening an existing draft should only read it. Confirm before replacing or saving pending edits.

**H05 · Preview and editor disagree.** Preview 10:00 in tab B. Save 12:00 in A and refresh messages in B. The editor now shows 12:00 while the preview still says 10:00. Invalidate previews when the stored revision changes and verify the reviewed text before approval. No incorrect external send was observed.

**H06 · Room state is ambiguous.** Mark room 401A out of order. Its row still says On sale. An open history view also misses a clean-status change after Refresh rooms until closed and reopened. Show operational sellability separately from dated blocks and refresh history. No oversale was observed. One history entry also displayed local Karachi time as UTC, five hours ahead of the recorded instant. Verify timezone handling on the target database.

**H07 · Suggested event time fails.** With 30 minutes for setup and 15 for clearing, hold 16:00–18:00. The suggested 18:15 fails again. The first accepted start was 18:45. Include the next event's setup in suggestions and test both sides of the boundary.

**H08 · A single tab reports an external edit.** Switch Hotel to Resort, wait for the mode save, then edit the city and save property facts. The second request returns 409 and says someone else changed settings. Advance the form revision after its own mode save while preserving unsaved fields and real conflict checks.

**H09 · Sold-out quote stays actionable.** Race two holds for the last unit. The losing tab reports too few units but still displays one available and Hold reservation. Retire the stale quote on conflict and offer a new search or waitlist.

**H10 · Nightly extras appear eligible.** Mark a nightly service available before arrival. The catalog accepts it, but staff cannot select it. Switching only the frequency to One off makes it available at PKR 1,210. Explain or prevent unsupported combinations. Reopening a declined offer should also avoid promising an available action.

### P3 · Clarity and recovery

**H11 · Commission units.** Enter 101.55% in an agency or channel account. Validation refers to basis points and a maximum of 10,000. Display the permitted 0–100% in the user's unit.

**H12 · Draft and history feedback.** Saving a new room clears an unrelated room-type draft. A past unreleased block can leave Release as the only action for a new date range. Keep drafts independent and explain how to resolve historical blocks.

## 7. UI and accessibility

### The Studio visual gate remains open

The matrix covers 29 screens at 375, 768, 1024 and 1440 px in light and dark, with standard and reduced motion. The baseline used rendered screens. Open editors, validation, conflicts, destructive actions and long content were separate exercises. A successful page load alone does not establish usability.

| Test | Result and recommended action |
|---|---|
| Baseline layout | All 464 loads returned 200 with one main landmark and one H1. No document overflow or unexpected browser errors were recorded. Four combinations on Guest messages had internal overflow. |
| H13 · P2 · Guest messages | At 375 px the main pane overflowed by 118 px in every baseline combination. A 118-character link expanded it to 873 px, and to 881 px on a 768 px tablet. Opening a draft can leave its editor 1,777 px below the viewport top. Wrap long strings and move focus to the editor. |
| H14 · P2 · Space editor | At 375 px the 432 px edit form overflowed a 301 px area in both themes. Name, description and teardown were clipped. The same form fit at 768 px. The booking, room status and meal editors fit at both widths. |
| H15 · P2 · Readability | The 10 px Industry code helper on Meal plans measured 2.53 to 1 against white. Standard text needs 4.5 to 1. A platform selector also triggered a 1.42 to 1 signal in desktop dark mode. Review enabled and disabled styling separately. |
| H16 · P2 · Labels | Book time is announced as Book Orchid A. Include the visible words in its accessible name. The availability links show a slash but announce counts using “of”. Check voice control before classifying that automated signal as a failure. |
| H17 · P2 · Keyboard | The skip link, Operations menu and Escape focus return worked. Closing a meal edit with Escape restored focus, but saving it left focus on the page body. New event and Back to diary also lost focus. Move focus to the new heading or original control. |
| H18 · P3 · Feedback | Invalid Urdu email subject tokens marked the valid body as invalid. Reusing a retired extra code advised retiring it again. An invalid 101.55% commission correctly stopped submission but used technical units. Place each error on its source field with a practical recovery action. |

Of 116 axe scans at 375 and 1440 px, 12 raised at least one signal. The room-type table was flagged as potentially inaccessible, but Tab reached its wrapper and two Right Arrow presses scrolled it 80 px in Chromium. Platform navigation and selector flags require manual follow-up. No WCAG conformance claim is made.

## 8. Print and recovery

### H19 · P2 · A4 reports silently lose sections

Open the closed 26 December report and print to A4 in Chromium. The printed page stops after Revenue by department. The browser still shows Banquets and events, Bookings by arrival source and Upcoming confirmed arrivals. The workspace toolbar also prints. Both live and closed reports on the second demo reproduced the cutoff.

**Retest** Use the shared report print layout, allow the full page to paginate and hide workspace controls. Compare all headings and totals in the PDF with the screen. Test a long arrival list and a nonzero event total.

### H20 · P2 · The date on a final invoice changes

At checkout, FOL-2026-000009 showed Final invoice with 26 December. After night audit, reopening the same closed folio and printing showed 27 December. The stay dates still ran through 29 December even though the guest left on the 26th. The amount stayed correct. The invoice also printed the operator's workspace role.

**Retest** Show a stable invoice or checkout date, label any separate reprint date, distinguish actual departure from the original booking and omit workspace navigation. Compare the same folio before and after advancing two business dates.

### H21 · P2 · The event quote retry stays stale

With four lunch boxes on a quote, raise the unit price from PKR 275 to 300 in another tab. Confirmation correctly returns 409. Check availability and quote sends no new request with unchanged inputs. A second confirmation fails again. Changing and restoring quantity obtains a new total of PKR 15,904 while the item still shows 275. The event name and organizer are cleared.

**Retest** Refresh both quote and product data after a conflict. Preserve the organizer and event name. Require review of the new amount before confirmation.

### Small but reproducible issues

**H22 · P3 · Catalog and offer recovery.** After a rejected concurrent edit, Cancel and Edit can reopen an old extra price until Refresh catalog. The add-on menu clipped prices at 1440 px. Re-preparing an already declined offer reported success with no usable new offer. No duplicate charge was found.

**H23 · P3 · Mode guidance.** The Rooms page can insist on a room type for a Venue that cannot sell rooms. Function spaces can request a first space when no form is available. Hide inapplicable instructions or point to the setting that enables them.

## 9. Test boundaries and next steps

### Builds and evidence

The supplied checkout at 04f10c07 was 1,538 commits behind the fetched develop branch. Its 995 passing Hotel tests covered a much smaller configuration surface. It did not contain the complete stay workflow. The findings in sections 1–8 apply to e96599f80. Test results from the two revisions are not added together.

| Earlier observation | Retest on develop |
|---|---|
| Venue intake required a room | Resolved in the tested path. The request carried zero rooms, omitted arrival times and entered review. |
| No audit-rule control | Resolved. An explicit rollover choice and tax configuration reached 6/6. A room type with no physical units was sufficient to activate. That is a setup gate. Selling a stay still requires units and rates. |
| Staff could not select a property | Resolved for the tested manager. Property settings provided assignment, role selection and confirmed revocation. |
| Only one branch gated activation | Resolved in the four-property exercise. The ready primary branch did not mask Harbour Hostel's missing tax, business-day and inventory steps. |

### Test conditions

A local Next.js 16.4.6 production build used PostgreSQL 16 and 458 migrations. Tests used restricted runtime access, a separate database owner and disposable fixtures for Essentials, Pro, Chain and Venue. A separate Pro copy protected the shift calculations from concurrent tests. The platform console review included MFA and property readiness. No live tenant or payment provider was used.

The production build, targeted Hotel lint and tenant-isolation checks passed. Type validation ran separately from the build. The full develop typecheck passed. The first combined test run passed 1,228 tests. One additional database suite rejected the name hotel_checks before collection. Its 18 tests passed on hotel_e2e. The tenant-isolation verifier passed after adding its required base seed. Both booking projects timed out at five seconds under parallel load, passed with a 45-second assertion limit, then passed at the original five seconds on an idle runner. The final run took 17.3 seconds in total.

### Before a pilot

1. Fix H01–H03 and rerun the three scenarios with fresh and existing data. Check that no historical confirmed slot remains unmanageable.
2. Recheck H04–H10 and the mobile and keyboard findings. Track booking load times under realistic concurrency and keep the default assertion limit in CI.
3. Repeat the full close with a reversal. Test Safari, Firefox, assistive technology and real touch devices. Live payment capture, external channel sync, message delivery, regulatory submissions, hardware and production load remain outside this local exercise.
