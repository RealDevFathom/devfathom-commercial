# DevFathom frontend redesign

**Start with one Pharmacy shift.** A cashier opens the drawer, finds the right medicine and selling unit, gets a pharmacist decision when required, then takes payment and hands over a receipt. At every step the person at the screen should know what they are working on, what needs attention and what they can safely do next.

**Status** — Roadmap ready · 13 December 2026 · [develop at 91d7df9a](https://github.com/RealDevFathom/devfathom-commercial/tree/91d7df9a). Design, validation and implementation remain open.

[Pharmacy design brief and test script](pharmacy.md) · [All 175 page entries and their acceptance journeys](coverage.md) · [DevFathom Studio contract](../../design-system/DEVFATHOM-STUDIO.md)

## What needs to change

Users described the experience as chunky, confusing and too dependent on text. In the local demo tenant the problem is visible even before a transaction begins. At 1366 × 768 the Inventory search starts at **909 px** and the first lot at **1,009 px**. Purchasing puts the link to resolve its only setup blocker at **913 px**. The counter offers instructions for starting a bill while the drawer still needs opening.

Treat these as layout observations. We have no measured user completion times or evidence of improvement yet. [Baseline screenshots and reproduction notes](pharmacy.md#evidence) anchor the first comparisons.

| Problem                        | Design move                                                                                                                                        | How to tell it worked                                                                                      |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Too much space before the work | Put branch and status alongside a compact heading. Move setup, exports and advanced options beside the tasks they support.                         | On a laptop, a user can see search and a usable result, or the specific blocking action, before scrolling. |
| Hard to decide what to do      | Give each state one clear next action. Keep the selected patient, bill, branch or order visible through confirmation.                              | A user can identify the current record, the next action and the effect of confirming it.                   |
| Walls of copy                  | Pair familiar icons with short verbs. Use aligned numbers, clear row selection, a labelled timeline for history and a comparison view for changes. | Testers can spot an exception without reading every row. Meaning survives grayscale and screen-reader use. |
| Same page serves too many jobs | Give each role its permitted entry points. Open secondary tasks on demand and restore draft, filters and focus on return.                          | An operator starts normal work without passing through setup or seeing a dead end for another role.        |

## Delivery sequence

The letters below match the [coverage list](coverage.md). Counts assign each page file to one group for tracking. The same dashboard, search, authentication and permissions must work across several groups. Start those checks with Pharmacy.

| Order | Group                          | Entries | Deliverable and exit test                                                                                                                                                                                |
| ----- | ------------------------------ | ------: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01    | P1 · Sell and dispense         |       6 | Role home, opening drawer, medicine search and cart, review and release, payment, receipt, return and close. Demonstrate one connected shift and recovery from an uncertain payment.                     |
| 02    | P2 · Stock and buy             |      19 | Searchable inventory, medicine and pack review, procurement, goods in and supplier handoff. Trace one batch from proposal to a saleable or quarantined location with the same branch.                    |
| 03    | P3 · Set up and operate        |      18 | Owner onboarding, device settings, controls, daily procedures and compliance. Show the first blocker, who can clear it and the evidence that remains.                                                    |
| 04    | P4 · Serve returning customers |       8 | Mobile portal, orders, refills, khata, loyalty and outreach. Follow a request across customer and staff views without exposing another person's information.                                             |
| 05    | P5 · Explain the business      |      26 | Owner dashboard, approvals, reports, finance and accounts. Drill from one exception to a posting and back with branch, date and currency intact.                                                         |
| 06    | S · Shared workspace           |      18 | Apply proven patterns across sign-in and recovery, role-aware home, navigation, search, notifications, settings, organization and audit. Verify every vertical and tenant brand.                         |
| 07    | R · Restaurant                 |      35 | Start with an enrolled till, order, kitchen ticket, fulfilment and payment. Continue through service, back office, staff, guests and reporting. Preserve dedicated terminal layouts and recovery.        |
| 08    | W · Agency and collaboration   |      22 | Connect client, project, board, task and invoice. Then cover team, HR, reviews, email, notes, chat and calls. Test a real-time interruption, keyboard-only board work and restricted records.            |
| 09    | H · Hospitality                |       6 | Make existing property, room, venue, rate and template setup legible. Verify conflicts, the venue-only path and multilingual previews. Reservations and folios remain outside the current product scope. |
| 10    | X · Platform control           |      17 | Start with operator lists and detail. Follow with organization lifecycle, access, commercial decisions, support, deployments and audit. Confirm tenant, action, consequence and exit from support mode.  |

**Why this order.** Start where a wrong selection or duplicate payment matters immediately. Stock and buying reuse the same medicine, unit and branch context. Finish Pharmacy before extending its proven patterns to unrelated workspaces. Exercise tenant activation with P3 and operator approvals with P5, even though broader platform changes come later. A pilot may reveal a shared component problem earlier. Fix it in the smallest safe scope and test every consumer it affects.

## How each group moves to development

1. **Baseline the workflow.** Inspect the matching live screen, its permissions, Studio components and tests. Record current steps, clicks, scrolls, wrong turns, loading behaviour and recovery. Use synthetic fixtures. Identify which issues are observations, which come from staff and which remain hypotheses.
2. **Create high-fidelity designs.** Draw the critical states at desktop and phone sizes with real labels, realistic records, icons, spacing, numbers, focus, errors and dark theme. Show tablet and short-laptop adaptations. Compare two approaches for the highest-risk decision. Publish the frames and explain the selected direction.
3. **Build a clickable prototype.** Use local HTML, CSS and JavaScript with the repository's Studio styles, fonts and shared components. Bundle a portable offline copy with synthetic data, realistic transitions, keyboard shortcuts and reset. No paid design account is required. Keep prototypes outside application routes.
4. **Test and revise.** Walk the journey without hints, test failure and recovery, record issues by severity, and compare with baseline. Present screenshots, prototype, findings and remaining questions together. Resolve unsafe ambiguity and blocked tasks before building that flow. Separate human findings from automated checks and expert review.
5. **Implement the reviewed flow.** Only after the group's design and working prototype have been reviewed, translate the chosen interaction into the existing frontend. Use small pull requests against current `develop` with a named workflow, acceptance tests and rollback notes. Keep permissions, calculations, audit rules and backend contracts intact. Flag any missing capability separately.
6. **Verify and learn.** Run the [release checks](#release-checks), compare production-build screenshots to the frames and attach results. Publish a reviewable PR without merging. After an authorized rollout, compare the same tasks and feedback with baseline and use that evidence to order the next changes.

The first review covers **P1**, with a small Inventory and Purchasing comparison to test whether the same visual hierarchy works beyond the till. Defer production changes until the design and prototype work for that flow is complete. Revisit estimates after the pilot yields actual design, engineering and validation effort.

## Visual direction

Keep the recognizable Studio shell, paper workspace, ink actions, restrained coral focus, Instrument Sans and IBM Plex Mono. Use the existing surface, text, border, focus, state, radius and elevation tokens. Maintain tenant and platform parity, including dark and custom-brand themes.

- **Workspace** — keep the current task menus, grouped mobile drawer, breadcrumbs, keyboard search and skip link. Preserve the Counter and restaurant terminal chrome. Reduce repeated navigation and introductory copy inside pages.
- **Everyday work** — use compact `PageHeader`, one `SectionCard` for a real work area, `SelectField` for branch choices, `Button` for actions and `StatusPill` with visible labels. Keep a 44 px touch target for frequent controls. Use Lucide or Fathom icons consistently beside text.
- **Data** — use `Stat` for comparable figures and aligned tabular numbers with units. Use graphs for trends, timelines for events and side-by-side values for discrepancies. Expose exact numbers and accessible equivalents. Differentiate missing, restricted, stale and zero.
- **Recovery** — show the failed step, what was saved and one way forward. Keep safety and price information in view. Move background explanation into contextual help. Preserve work through validation errors and interrupted connections.
- **Motion** — use `PageTransition` and existing motion conventions for continuity. Make reduced motion immediate. Document any system-level change in the Studio contract with its implementation.

## Who leads each decision

| Responsibility                  | Output                                                                                                                                                                    |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Design lead                     | Own the workflow order, prototype direction, consistent vocabulary and final tradeoffs. Keep one decision log per group.                                                  |
| Parallel design agents          | Explore the cashier, pharmacist, stock and purchasing perspectives with the same fixture and shared components. Later groups use the relevant roles.                      |
| Independent reviewer            | Try to break the proposed flow with long names, wrong branch, stale state, keyboard-only use and missing permissions. Report reproducible findings before implementation. |
| Engineering and QA              | Build the reviewed behaviour in small slices, check unaffected tenants, and supply screenshots, tests, known limits and a rollback path.                                  |
| Practitioners and product owner | Provide real task feedback when available and resolve business or clinical policy questions. Design proposals do not change those rules.                                  |

Keep concurrent work on separate surfaces. The design lead integrates the results into one experience and checks the handoffs. Use separate chats when available and coordinated agents otherwise.

## Measures of success

These are **proposed pilot targets**, subject to calibration against the first baseline. Apply them to each critical task separately. Report raw counts and elapsed times with role and device. Small samples guide design decisions and cannot establish population-wide impact.

| Measure         | Target                                                                                                     | Evidence                                                                                                          |
| --------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| First action    | At least 4 of 5 representative attempts start correctly within 10 seconds, without hints.                  | First click or keystroke, elapsed time and what the person expected.                                              |
| Task completion | At least 4 of 5 attempts complete unaided for each priority task.                                          | Completed, assisted or abandoned, with the point of failure.                                                      |
| Speed           | Aim for a 20% lower median time on stock lookup and routine sale. Preserve expert keyboard paths.          | Matched role, device, data and task. Compare completed attempts and show failures separately.                     |
| Confidence      | Median ease rating at least 6 of 7 after each task.                                                        | Ask what was confusing and what the user thinks happened.                                                         |
| Safety          | Zero observed wrong patient, unit, branch, duplicate charge, leaked data or bypassed approval.             | A single critical failure stops that flow for correction and retest.                                              |
| Readiness       | No regression in time to usable counter search, keyboard response or usability while secondary data loads. | Repeat on the same build profile, fixture and network conditions. Record timings separately from human task time. |

If staff are unavailable, carry out scenario reviews, automated checks and independent walkthroughs. Mark human measures **unmeasured** until sessions actually occur. Collect no real patient details, credentials or private links in demonstrations or evidence.

## Release checks

- [ ] A baseline, design frames, working prototype, review record, selected design and open issues are linked to the workflow. Each entry in the coverage list has a disposition and proof, including redirects and error recovery.
- [ ] Verify 375 × 812, 768 × 1024, 1024 × 768 and 1440 × 900 in light and dark, both normal and reduced motion. Add 1366 × 768 for till and first-screen checks. Capture relevant states and inspect zoom, reflow, long text and logical direction.
- [ ] Check tab order, visible focus, skip link, Escape, focus return, dialog containment, accessible names, headings, screen-reader announcements, text contrast of 4.5 to 1 and essential UI contrast of 3 to 1. Keep overflow inside bounded tables.
- [ ] Exercise loading, empty, no access, disabled, active, validation failure, partial data, confirmation, success and recovery where applicable. Test stale sessions, unavailable modules, different branches, privacy and offline restrictions. Verify no unintended writes, lost drafts or misleading success states.
- [ ] Run relevant component and browser journeys, accessibility scans, typecheck, lint, tests and production build in proportion to the change. Inspect browser logs for hydration, rendering, accessibility and unexpected request errors. Check the [Studio QA matrix](../../design-system/DEVFATHOM-STUDIO.md#12-visual-qa-release-gate).
- [ ] Attach before and after evidence, known limitations, rollback instructions and a link to the unmerged PR. Revert the smallest isolated UI change on regression. Preserve recorded transactions and reconcile uncertain outcomes before any retry.

**Completion** means all ten groups have a reviewed design, tested prototype and verified implementation in reviewable PRs, with route coverage reconciled to the latest branch. Report outstanding human validation, physical-device checks and rollout separately. Merging and deploying require their own authorization.
