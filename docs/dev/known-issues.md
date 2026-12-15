# Known issues and checks before release

> December 15 source review at `37c360d24`. Confirm environment-specific settings and permissions with the owner.

## Before extending an area

- Compare [open pull requests](https://github.com/RealDevFathom/devfathom-commercial/pulls) and merged work with the target commit. Check the linked issue before treating a historical defect as open.
- Record the exact commit, checks that ran and skipped cases. GitHub protections and worker availability need a live check by the repository owner. See [testing and CI](testing-and-ci.md).
- Confirm [clinical permissions](auth-and-permissions.md) independently of sidebar visibility. Reading a prescription alone cannot authorize a clinical decision.
- `platformAIUsage.currentMonth` uses a public procedure wrapper. Its server reader authenticates the platform operator. Verify access and signed-out behavior when changing it.
- Provider configuration, camera hardware acceptance and production readiness each need separate evidence. Check the [hardware matrix](../pharmacy/hardware-acceptance-matrix.md).
- The pharmacy FBR adapter supports only a sandbox. Do not offer live invoice filing.
- Hotel expansion and production releases need owner approval.

> **DRAFT – pending legal review.** A pharmacist or legal reviewer must confirm the guidance on DRAP rules and controlled medicines.
