# Branching and releases

> December 15 source review at `37c360d24`. Confirm environment-specific settings and permissions with the owner.

## The flow

```
feature branch ──PR──▶ develop ──PR──▶ staging ──PR──▶ main
 (fix/…, improve/…,     integration     pre-release      production
  docs/…, codex/…)      (PR-only)       (PR-only)        (PR-only)
```

| Branch                                             | Purpose                                                                              | Who moves it                                                                                                        |
| -------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `develop`                                          | Integration branch for normal code and documentation changes                         | Reviewed PRs only                                                                                                   |
| `staging`                                          | What runs on staging. Promoted from `develop`.                                       | Reviewed PR, with Saad's go-ahead                                                                                   |
| `main`                                             | Release branch                                                                       | Reviewed promotion from `staging` requires Saad’s explicit approval. Confirm the production procedure with the CTO. |
| `fix/<topic>` / `improve/<topic>` / `feat/<topic>` | Code changes                                                                         | You                                                                                                                 |
| `docs/<topic>`                                     | Documentation-only changes                                                           | You                                                                                                                 |
| `codex/…`, `cloud/…`, `inky/…`                     | Branches opened by agents (the most common prefixes on open PRs today)               | Agents                                                                                                              |
| `integration/<name>`                               | Long-running integration branches (for example `integration/consolidation-20261019`) | Leads                                                                                                               |
| `bots/post-hire-work`                              | Kept. Don't delete it.                                                               | —                                                                                                                   |

## Rules

1. **Never push directly to `develop`, `staging` or `main`.** That includes agents and "tiny" fixes.
2. Branch from an up-to-date `develop`. Keep branches short-lived and delete them after merge.
3. Ask for CTO review on every PR and QA review on code changes. Never merge your own PR. The repository defines four workflows. Confirm enablement and branch rules with the owner before relying on them. Workflow files alone cannot establish the live GitHub settings. If a required check has no producer, escalate to the repository owner. Do not bypass it.
4. **"Merged to develop" isn't "released".** A feature is only on production once `main` has been promoted.
5. The Azure adapters and production promotion workflow were removed in `27b6b0be1` (DEV-755). The remaining `deploy-staging.yml` runs release checks only. See [Testing and CI](testing-and-ci.md) before requesting checks.
6. **Never commit secrets** (`.env*`, tokens, passwords, demo logins). Run `gitleaks` locally before opening a PR.

## Making a PR

```bash
git fetch origin && git switch -c fix/<topic> origin/develop
# …work, commit…
git push -u origin fix/<topic>
gh pr create --base develop
```

Checklist:

- [ ] `bun run typecheck`, `bun run lint`, `bun run format:check`
- [ ] `bun run test`, plus `bun run test:rls` if you touched the schema, queries or migrations
- [ ] Schema changes go through a **migration**, and new tenant tables have an RLS policy and a test ([migrations-and-seeds.md](migrations-and-seeds.md))
- [ ] Pharmacy dispense, safety, catalogue-review or purchasing changes keep the SoD rules ([auth-and-permissions.md §5](auth-and-permissions.md#5-separation-of-duties-sod))
- [ ] No secrets, credentials or logins in code, docs or screenshots
- [ ] Hotel is paused: don't extend it without a go-ahead

To run CI on a PR, add the `ci-ready` label; see [testing-and-ci.md](testing-and-ci.md).

### Docs PRs

- Use a `docs/<topic>` branch with a PR into `develop`. The CTO approves docs PRs.
- Docs-only PRs don't need the full QA gate, but still need a secrets check.
- DRAP and controlled-register content must be labelled **"DRAFT – pending legal review"**.
- Feature lists live in `docs/features/`, and CTO-owned handover docs in `docs/handover/`.
