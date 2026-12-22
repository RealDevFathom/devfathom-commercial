# Harbour Light Hotel demo

Use this fixture in a disposable local PostgreSQL database. It creates a synthetic
Hotel Pro workspace with seven real staff accounts. Its rates, guest names,
consent examples and tax settings are fictional. No external messages are sent.

## Start the demo

1. Migrate an isolated database named `hotel_checks`, `hotel_test` or `hotel_e2e`
   and grant the application role access using the normal [development database
   setup](dev/migrations-and-seeds.md).
2. Set `DATABASE_URL` and `TEST_DATABASE_URL` to the same loopback PostgreSQL URL,
   using a role with neither superuser nor row-level security bypass privileges.
   Keep `NODE_ENV` set to development or test. Use a unique local
   `HOTEL_DEMO_PASSWORD` of 12–72 bytes. Keep it out of source control.
3. Run `bun run demo:seed:hotel` and start the application with the normal local
   authentication settings. With `PLATFORM_BASE_DOMAIN=localhost`, sign in at
   `http://harbour-light-demo.localhost:3000/login`.
4. Use `owner@harbour-light-demo.example.test` with the password above. Replace
   `owner` with `front-office-manager`, `front-desk-agent`, `reservations-agent`,
   `night-auditor`, `housekeeper` or `accounts-ar` to test a narrower role.
   These accounts use the ordinary sign-in flow.

The demo starts on the local date in Karachi. Yesterday's audit is complete.
A second seed checks the same operational records and refreshes the staff
passwords. The seed never deletes posted money, room history or users. To
start again after changing those records, provision a fresh disposable database.

## Try a shift

| Scenario      | Starting point                                                                                                                                                                                        |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Arrival       | Check in `HLH-DEMO-ARRIVAL` in 101. A second arrival in 102 can move to a different available room. Each booking reserves a physical room.                                                            |
| Housekeeping  | Inspect room 104, clean 105, or review the maintenance block on 106.                                                                                                                                  |
| In house      | Review the room and breakfast charges and partial cash payment for 201.                                                                                                                               |
| Departure     | Check out the fully settled guest in 202. Review the historical card settlement in the closed folio.                                                                                                  |
| Guest journey | Approve an English or Urdu template, record the fictional guest’s permission for the matching channel and purpose, and run a journey. Test breakfast and airport transfer offers on a confirmed stay. |
| Campaigns     | Preview eligible in-house guests or recent departures with marketing consent. Render a batch, then inspect each reservation’s sandbox outbox.                                                         |
| Close         | Yesterday’s missed arrival is already marked no-show. Finish due departures before previewing today’s close.                                                                                          |

The outbox uses the property timezone and approved wording. Promotional
messages wait during quiet hours. Review and run again once quiet hours end.
Financial messages require folio access. Any example private links and Wi-Fi
details are placeholders. The sandbox stores no guest access tokens.

## Test the guest booking page

With the seeded local server running and Playwright Chromium installed, run

```sh
HOTEL_DEMO_E2E=1 PLAYWRIGHT_BASE_URL=http://harbour-light-demo.localhost:3000 \
  bunx playwright test tests/e2e/hotel-direct-booking.spec.ts --workers=1
```

The desktop and mobile tests each place a hold, confirm it, reload the private
link and cancel the reservation. Cancelled records remain in the demo. Repeated
runs within ten minutes can reach the guest booking rate limit.
