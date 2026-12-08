# Lead checks in the deep pass (8 December)

## Findings

### Wide tables and two whole pages cannot be scrolled with the keyboard
- Severity: CONFUSES
- Role, screen, size, theme: owner; at 375x812 (both themes) on Finance, Reports, Inventory > Transfers, Imported stock, Accounts > Balance sheet, General journal, Account activity, Account codes, Settings > Download my data, One pharmacist per shift and Camera privacy; at 1440x900 also on Account codes and Camera privacy
- Steps to reproduce:
  1. Sign in as the owner on a phone-width screen (375x812) and open /pharmacy/finance.
  2. Using only the keyboard, press Tab to move through the page and try to reach the right-hand columns of a wide table (for example the amounts).
- What happened: the tables sit in boxes that scroll sideways, but those boxes cannot take keyboard focus, so a person who cannot use touch or a mouse cannot bring the hidden columns into view. On Account codes and Camera privacy the same is true of the page's own scrolling area at every size. An automated accessibility scan (axe, WCAG 2.1 A and AA rules) of all 67 pharmacy addresses at 1440x900 and 375x812, light and dark (268 page scans as owner, 12 as pharmacist), reported this on 11 addresses (46 places) and nothing else for the owner: no contrast failures, no unnamed buttons, no unlabeled fields.
- What should have happened: a scrolling region that holds content must be reachable by keyboard (Studio contract section 9: every actionable control is keyboard reachable; section 6: tables scroll inside their own container).
- Screenshot: none (the scan output lists each place: the scrolling boxes are the elements with class "overflow-x-auto", the shared table container, and the page canvas "#main-content")
- Likely file and line: the shared table wrapper in src/components/ui/table.tsx (data-slot "table-container") and the hand-built "overflow-x-auto" wrappers on those pages; the page canvas in src/components/layout/app-shell.tsx (id "main-content", tabindex -1) (GUESS)
- Reproduced twice: yes (same result in light and dark scans, run separately)

### Pharmacist queue: the list of waiting lines is marked up as a list with no list items
- Severity: COSMETIC
- Role, screen, size, theme: pharmacist; /pharmacy/pharmacist-queue; 1440x900 and 375x812; light and dark
- Steps to reproduce:
  1. Sign in as the pharmacist and open Dispense > Pharmacist queue with at least one line waiting.
  2. Run an accessibility checker, or move through the page with a screen reader.
- What happened: the block that holds the waiting lines says it is a list (role "list") but its children are not list items, so a screen reader announces a list and then cannot count or step through its entries. The automated scan rates this "critical"; it was the only problem it found on the three pharmacist-only screens.
- What should have happened: each waiting line is a list item, or the block is not called a list.
- Screenshot: none
- Likely file and line: src/components/pharmacy/dispensing/pharmacist-queue-console.tsx (the element `div class="grid gap-2" role="list"`) (GUESS for the line)
- Reproduced twice: yes (four scans: two sizes, two themes)

### Counter computers: when this computer cannot save the counter's key, the screen blames the server
- Severity: CONFUSES
- Role, screen, size, theme: owner; Settings > Counter computers (/pharmacy/settings/counters); 1440x900; light
- Steps to reproduce:
  1. Use a browser whose local storage for sites is not working (here: a browser profile whose site database could not be opened; a full disk or a locked-down browser does the same).
  2. Sign in as the owner, open Settings > Counter computers, type a counter name and press "Enrol this computer".
- What happened: the server accepted the enrolment (it answered success twice), the browser then failed to save the counter's key on this computer, and the screen said: "The server did not accept the request. Nothing was changed on this computer. Enrolment did not finish on this computer, so the new counter was revoked." The first sentence is untrue and sends the owner to the wrong place. Each try also leaves one more revoked counter in the list below (four after four tries).
- What should have happened: say that this browser could not store the counter's key (and what to check: private window, storage blocked, disk full), not that the server refused.
- Screenshot: screenshots/lead-counter-enrol-storage-failure-blames-server-1440-light.png
- Likely file and line: src/components/pharmacy/counter-computers.tsx:163-171 (any failure while adopting the key is passed to counterSetupMessage) and src/lib/pharmacy/counter-offline-transport.ts:160-161 (the catch-all sentence) (CONFIRMED by reading the code and by tracing the requests: enrol 200, bind 200, then revoke)
- Reproduced twice: yes (four tries on two runs)

## What worked
- Offline counter on the production build, within one browser session: enrol this computer, "Prepare this counter for offline" (200 receipt numbers reserved), the counter page stored for offline use, and with the network cut the counter opened in offline mode ("Offline: this counter cannot reach the server", price check of 28 batches, "Offline cash selling is off", receipt numbers left 200). Evidence: screenshots/lead-counter-offline-mode-works-1440-light.png. Reopening after the browser was fully closed could not be tried: this container cannot keep a browser profile's site database on disk, which is also why the repository's two offline counter tests fail here.
- Automated accessibility scan (axe, WCAG 2.1 A/AA): 280 page scans, no colour-contrast failures in either theme, no unnamed controls, no unlabeled form fields; only the two problems above.
- Reduced motion: on all 67 addresses, with "reduce motion" set, nothing animates and nothing starts hidden (Studio contract sections 8 and 12).
