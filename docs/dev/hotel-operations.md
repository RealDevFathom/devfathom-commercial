# Hotel operations

This is the implementation and review guide for the hospitality branch. Use the
[Harbour Light demo](../demo-hotel.md) in a disposable database. The [feature inventory](https://docs.google.com/document/d/1uDa5ki5Mg8Wjqvu0jqaeQk_Ia3nyPE-poIqZreG9LfQ/edit)
describes the earlier product baseline. A change in this branch does not establish release status.

## Package and property setup

| Package    | Properties | Sellable units | Users | Default operations                                                                                 |
| ---------- | ---------: | -------------: | ----: | -------------------------------------------------------------------------------------------------- |
| Essentials |          1 |             50 |    15 | Reservations, front desk, housekeeping, folios, payments, close and reports                        |
| Pro        |          3 |            250 |    75 | Essentials plus distribution, guest journeys, marketing, agencies, maintenance and the partner API |
| Chain      |        100 |         10,000 | 2,500 | Pro plus central reservations                                                                      |
| Venue      |          1 |              0 |    25 | Spaces, events, catering, billing, payments, close and reports                                     |

Contract overrides and the operator's active property assignment determine access.
Choose Hotel or Resort for rooms and day use, Hostel for beds and dorm policies,
Apartment for weekly or monthly units, or Venue for functions. A mode sets defaults.
Changing a mode cannot grant modules or raise contract limits.

1. Apply migrations through `20261223101000_hotel_terminal_guest_link_revocation`, regenerate
   Prisma and sync the platform catalog using the normal release process. Back up
   the database before any production rollout. Use the restricted runtime role.
2. In the platform console create a hospitality workspace, select its package and
   provision the property. Confirm the local timezone, audit time and currency.
   Assign each member to the appropriate property role in property settings.
3. Set explicit room and event tax rates as applicable and choose the inclusive
   or exclusive price mode. Specify levies, including an empty list where none
   apply. Enter an explicit rate on each extra, including zero where exempt.
   Configure the platform encryption key before collecting guest identifiers.
4. Create room types, rooms, beds or units, then configure meal plans, services
   and dated prices. Inspect units before check-in. For functions, configure the
   space, capacity, setup and clearing times before accepting a booking.

## Review a shift

| Workflow                                | Expected result                                                                                                                                                                                                                                 |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Availability, reservations and waitlist | Two concurrent requests for the last unit have one winner. Adjacent slots can share a day. A failed group claim releases the whole group. Replaying a promotion creates one booking.                                                            |
| Front desk                              | Confirm a hold, record identity where required, check in, move or extend. A move creates turnover work. The apartment statement omits the identity number.                                                                                      |
| Billing                                 | Check the booked price, post services and reverse a mistake with a reason. Scheduled services use a saved price and tax rate. Per-person charges use registered occupancy. Weekly and monthly periods follow Monday and the first of the month. |
| Payments                                | Apply a deposit to a confirmed stay, settle across tenders and refund against the original payment. Record only funds already received or returned. Use a receipt reference for an external terminal or bank payment.                           |
| Close and reports                       | Resolve overdue departures and day-use stays, review no-shows, then close once. Check the frozen totals, event collections and room performance against the live next day. A later correction belongs to the open day.                          |
| Housekeeping and maintenance            | Complete turnover, inspect a unit, assign a repair, record lost property and close the job with a resolution.                                                                                                                                   |
| Banquets                                | Quote and reserve a space, check capacity and turnover buffers, collect a deposit, reconcile the balance and mark the event complete.                                                                                                           |
| Central reservations                    | Search up to 25 assigned properties for up to 31 nights. The busiest-night count is a guide. The desk checks the actual unit for the whole stay before accepting a booking.                                                                     |

For an overnight guest leaving on the arrival business date, post the first
night and any scheduled services, then settle the folio. Unused future nights
are excluded. Check pending charges again if you add a service after posting.
Active per-stay and per-person services can start on the day of early departure.
Average daily rate uses billed overnight stays, including same-day departures.
Occupancy counts overnight guests still in house at close.

## Distribution and integration boundaries

- Properties start private. Publish a selection of plans in Booking channels.
  Use `/book/{slug}` on the tenant hostname. Guest access uses a revocable
  link with its token in the URL fragment. Keep links out of logs and tickets.
  A cancelled stay still shows its cancellation confirmation until staff revoke
  the link or it expires. Revocation leaves closed stay details unchanged.
- Agency and channel referrals associate one external reference with an existing
  booking. The commission shown after checkout uses corrected net accommodation
  revenue. Channel inventory is a local snapshot. External booking sites do not
  exchange inventory automatically and the system does not remit commissions.
- Approve English or Urdu templates and record permission by purpose and channel.
  Staff run journeys and campaigns on demand. Messages are rendered in a sandbox
  outbox. No WhatsApp, SMS or email provider receives them.
- Partner keys are shown once. Use a bearer key on the tenant host for
  `GET /api/hotel/availability?from=2027-01-17&to=2027-01-19`. The response
  lists room types and daily availability, excluding guest records. Revocation,
  expiry after 90 days or loss of the issuing user's access disables the key.
  The ledger CSV uses UTC posting dates and integer minor units. Hotel reports
  use the property's business date.
- Bank and card capture, live OTA sync, tax submissions, statutory identity
  reporting, document signing and delivery providers require separate production
  integrations and operational approval. Do not enter payment card numbers
  or upload ID scans.

## Rollout checks

Run the hotel unit and PostgreSQL suites, the tenant isolation verifier, the
support-session policy suite and the Studio visual matrix. Rehearse a close with
the demo before enabling a live property. Compare charges, reversals, payments,
refunds and the journal by currency. Investigate mismatches before closing again.
Review blocked closes, failed postings and publication changes in the audit log.
To suspend public access, unpublish rates and revoke partner keys. To pause
operations, disable the relevant module and retain all financial records.
