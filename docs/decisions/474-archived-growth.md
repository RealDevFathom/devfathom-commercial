# Disposition of the archived WhatsApp growth work

[Issue 474](https://github.com/RealDevFathom/devfathom-commercial/issues/474) inventories 22 commits ending at `archive/fix/wa-drug-guard-2` (`fbd641ae`). Keep the consent and messaging safeguards as requirements for the current pharmacy implementation. Retire the old integration scaffolding and temporary build notes. Restoring the archive wholesale would introduce a parallel messaging path.

[PR 705](https://github.com/RealDevFathom/devfathom-commercial/pull/705) already brought consent preservation before tenant purge into develop. At the review baseline (`cf3ac38f`), `src/lib/pharmacy/whatsapp/consent-archive.ts` fingerprints identifiers, records the consent state and change timestamp, and expires records. The current inbound handler applies consent by purpose. The compliance linter checks both templates and their variable values. These are the relevant implementation points for future reviews.

## Commit decisions

Keep records a behavior worth preserving. Drop retires the archived change. The decisions below follow the issue inventory from newest to oldest and do not authorize a cherry-pick.

| Archived commit | Decision | Reason                                                                                                                                           |
| --------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `fbd641ae`      | Keep     | The archived opt-out timestamp establishes when consent changed, a field retained by the purge implementation in PR 705.                         |
| `70ead252`      | Keep     | Re-subscription must record a fresh customer choice before promotional sending resumes.                                                          |
| `45fe0397`      | Drop     | Removing a temporary blocker after a successful typecheck has no bearing on the current tree.                                                    |
| `413aac0a`      | Drop     | Two interrupted typechecks describe the archive's build environment.                                                                             |
| `e874424d`      | Keep     | Generic medicine promotions and names split across words are relevant cases for the current compliance linter.                                   |
| `41780113`      | Keep     | Recognizing normalized local-language STOP phrases lets customers withdraw consent in the language they use.                                     |
| `8b214ebd`      | Keep     | The MS Contin regression provides a concrete multiword medicine name for compliance coverage.                                                    |
| `b443a72e`      | Drop     | The note records two historical test attempts with no lasting product decision.                                                                  |
| `97796aa6`      | Keep     | Minimization and bounded retention limit the personal evidence that survives tenant erasure.                                                     |
| `6179201d`      | Keep     | Checking normalized outbound text covers visually equivalent characters in medicine names.                                                       |
| `8705cb0a`      | Drop     | Deleting an old memory-related blocker adds no behavior to preserve.                                                                             |
| `fd1ba60c`      | Drop     | Memory failures on the archived host cannot establish the present typecheck result.                                                              |
| `266d904c`      | Keep     | Capturing consent evidence before erasure preserves the record when the underlying customer row disappears, as implemented in PR 705.            |
| `84570408`      | Keep     | A send-time check can stop a campaign whose final copy fails the medicine-content rules.                                                         |
| `3b94e397`      | Keep     | Idempotent STOP handling preserves the original withdrawal when a provider retries delivery.                                                     |
| `4323264a`      | Keep     | Showing a newly issued webhook secret once limits repeat disclosure through the settings screen.                                                 |
| `1437a6f0`      | Keep     | Binding inbound events to the configured channel protects tenant consent updates.                                                                |
| `82462102`      | Keep     | Organization-specific webhook authentication prevents one tenant's credentials from authorizing another tenant's events.                         |
| `22fe4f94`      | Drop     | A pickup notification belongs in the current pharmacy template flow, so the archived queue-specific template need not be restored.               |
| `f8e0f3f3`      | Keep     | Rechecking quiet hours when draining the queue covers delays between scheduling and dispatch.                                                    |
| `7718ff30`      | Drop     | The pharmacy webhook and consent handlers already provide an integration point, making restoration of the old queue and webhook stack redundant. |
| `7b81f39e`      | Drop     | The gated tick skeleton served as scaffolding for the retired queue.                                                                             |

## Where the retained safeguards run

- The shared keyword parser in `src/lib/pharmacy/whatsapp/messages.ts` recognizes the archived Urdu and Roman Urdu opt-outs, including separated letters and combining marks. It keeps the current whole-message rule shared with SMS. A bare affirmative cannot re-subscribe someone. The inbound handler records a fresh START for utility messages only, deduplicates provider retries and revokes promotional permission across channels on STOP.
- The current Meta webhook verifies the raw signature, host tenant and configured sender. Its credentials come from deployment configuration and are never displayed in a settings screen. There is no archived secret-issuance screen to restore.
- The v2 compliance linter uses the vocabulary from `fbd641ae:src/lib/growth/prohibited-drugs.json` alongside tenant names. The regression cases cover split names, visual substitutions and generic medicine promotions. The current policy still blocks medicine names in utility variables. The archived product exemptions do not apply.
- Approval, capture and sandbox dispatch check the copy. The dispatch check runs once per campaign before any reservation and again on a retry. Each new reservation checks current consent and quiet hours. No live campaign sender was added.
- The purge worker archives keyed fingerprints, the utility opt-in state and its change date, then deletes expired records on later runs. See `src/lib/pharmacy/whatsapp/consent-archive.test.ts` and `src/lib/platform/jobs.ts`.
