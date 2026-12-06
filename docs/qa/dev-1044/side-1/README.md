# Inventory merge QA

The local synthetic tenant had one available lot, batch FTH-2201, temporarily given a past expiry date. It still contributed to the expired-stock valuation, but its 500 units did not count as available or appear in the sell-order table. It appeared under **Expired — quarantine** with the quarantine action. The date was restored after the run. The screenshots contain synthetic records only.

Each of 375, 768, 1024 and 1440 px was checked in light and dark, with standard and reduced motion. For each viewport and theme, `side-1-*` shows stock valuation and `expired-*` shows the quarantine table. The table can scroll within its own bounds on narrow screens. The document and main canvas did not overflow.

The branch controls were checked with Tab and Escape. The Finance link opened the selected branch at the same recorded cost. The empty branch and quantities-only viewer were also checked. Database tests exercised the quarantine authorization and hold ownership without changing stock from the browser.
