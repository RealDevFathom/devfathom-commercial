# Handover (CTO-owned)

> These documents are owned and maintained by the CTO. They were written for investors doing technical due diligence and for a new CTO taking over. Repo copies were added 10 Nov 2026 (PKT) and sanitized before commit: identifiers such as account IDs, instance IDs, IP addresses, IAM names, secret names and contact emails were removed. A second pass after the CTO's review (10 Nov 2026) also removed stack, database and server names, the image digest, secret name prefixes and notes on where credentials are kept, and corrected facts against develop `1906b530`. Unverified items stay marked **TO CONFIRM**.
> **Historical inventory.** Infrastructure observations, costs, ownership and policy decisions below date to November 2026. The December 15 review checked source code at `37c360d24` only. Confirm current settings and obtain approval before changing any account or service.
| Document | What it covers |
|---|---|
| [Infrastructure and access](01-infrastructure-and-access.md) | Environments map, AWS regions and stacks, CI/CD and branch protection, other services and who owns them, the secrets inventory (categories only), IAM principals by purpose, and the access checklist for a new CTO |
| [Running costs](02-running-costs.md) | Verified AWS spend (Aug–Nov 2026), non-AWS costs, and an **ESTIMATE** per-pharmacy cost model |
| [Security summary](03-security-summary.md) | Access control, encryption, audit, branch protections, compliance and open verification items. |

The Azure adapters and production promotion workflow were removed in `27b6b0be1` (DEV-755). The remaining `deploy-staging.yml` runs release checks only. See the [current workflow definitions](../dev/testing-and-ci.md).

Developer-facing material is in the [developer handbook](../dev/README.md).

**Never add secret values, passwords, tokens, account IDs or login details to these files.** The CTO hands the credential inventory over in person.
