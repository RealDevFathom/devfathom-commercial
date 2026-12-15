# DEV-958 visual QA: cash closing choice, Close a cash shift

Captured with `tests/e2e/screens/shift-close.dev958.spec.ts` (config `playwright.dev958-screens.config.ts`) on the
disposable pharmacy seed plus `scripts/seed-ow6-qa.ts`, local PostgreSQL 16, Chromium. Images are written only when
`DEV958_CAPTURE=1` (the config sets it); any other config that matches the spec runs the checks and writes nothing.

Three screens, each checked at 375x812 and 1440x900, light and dark (16 runs, all pass). Eight images are kept
(about 370 KB): 375 wide at device scale 2, 1440 wide at 1.

| File                            | Screen                                                                                        |
| ------------------------------- | --------------------------------------------------------------------------------------------- |
| `onboarding-375-light.png`      | Owner's "How you close cash" card on /pharmacy                                                |
| `onboarding-1440-dark.png`      | Same card, wide, dark                                                                         |
| `onboarding-375-dark-focus.png` | Keyboard focus on the chosen option: coral ring on the card                                   |
| `role-editor-375-dark.png`      | Administrator role card on /organization, with the "Close a cash shift" rule and its sentence |
| `role-editor-1440-light.png`    | Same card, wide, light                                                                        |
| `counter-denied-375-light.png`  | Cashier's open shift without the permission: Close shift off, with the reason in words        |
| `counter-denied-1440-dark.png`  | Same, wide, dark                                                                              |
| `counter-allowed-375-dark.png`  | Same cashier with the permission: Close shift on                                              |

Checked on every run: HTTP 200, one H1, no document horizontal overflow, no console, page or network errors,
every control at least 44px tall, normal text at least 4.5:1 (disabled controls exempt), a visible focus ring
(box-shadow) on the focused option. Measured: smallest control 44px; lowest text contrast 4.66:1 (muted reason text,
light). `report.json` has the figures per run.

Found and fixed: in the role card the rules ran together as one string and broke in the middle of a rule
("ALLOW Close a cash / shift (...)"). Each rule is now kept whole on a line.

Not covered: 768px and 1024px, `prefers-reduced-motion`, loading/empty states of the onboarding card (the card
has no motion of its own).
