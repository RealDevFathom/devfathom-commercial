# Dashboard sales views — visual QA (PR 2551)

Captured with `node scripts/capture-dashboard-screens.mjs` (set `CHROMIUM_PATH` if the pinned
Playwright browser is missing). The harness renders the real `AppShell` and pharmacy owner
dashboard JSX and CSS in Chromium with synthetic data only: two made-up branches, a made-up Abuzar
summary for Main Street up to 30 Jun 2026, and no database or Next server. Full-page captures at
device scale 1 to keep the repository small. `report.json` records, per shot, the selected view,
period text, URL, document horizontal overflow and console errors.

| Check                      | Shots                                           | Result                           |
| -------------------------- | ----------------------------------------------- | -------------------------------- |
| 375 / 768 / 1024 / 1440 px | `live-today-*`, `all-time-*`                    | No document overflow             |
| Light and dark             | every width, both views                         | Tokens only, no theme forks      |
| Period other than today    | `live-last-month-1440-light`                    | Positions labelled "as of today" |
| Custom range               | `all-time-custom-range-1024-light`, `-375-dark` | Range form inline                |
| Branch picker in All-time  | `all-time-branch-canal-768-light`               | Canal Road has no import note    |
| No `reports:financial`     | `no-money-access-1024-light`                    | No money, no period controls     |
| Keyboard focus             | `keyboard-focus-1440-light`                     | Visible ring on the switch       |
| Reduced motion             | `reduced-motion-1440-dark`                      | Renders without travel           |
| Console                    | all 23                                          | No errors                        |

Not covered by this harness: a signed-in session against a real database. The reader's queries are
covered by `src/lib/pharmacy/dashboard-trade.db.test.ts` on PostgreSQL 16 as a NOSUPERUSER
NOBYPASSRLS role instead.
