# Security overview

> Internal draft for CTO review. This summary describes selected controls in source snapshot `00ae190570cf`. The infrastructure hold remains in effect. A source review cannot establish the deployed configuration or certify isolation.

## 1. Tenant isolation

The [database helpers](../../src/lib/tenancy/scoped-db.ts) distinguish two transaction scopes.

- `withTenantDb` validates the organization identifier and sets transaction-local organization and user context with the platform flag off.
- `withPlatformDb` clears the organization setting and enables the platform flag. The caller must have authority for the cross-organization action.

PostgreSQL row-level security policies use this context on protected tables. Table coverage depends on the applied migrations and the database role. Check branch restrictions separately, for example the [restaurant branch scope](../../src/server/restaurant-branch-scope.ts). An organization match alone cannot establish access to every branch.

## 2. Roles

### Tenant users

Evaluate the requested action, module entitlement, effective permissions and resource scope together. The [permission policies](../../src/lib/abac/policies.ts) and [procedure checks](../../src/server/trpc.ts) are useful starting points. A visible screen or job title alone cannot establish permission.

### Platform staff

Platform identities have separate access controls. For a reported [support session](../../src/lib/tenancy/support-session.ts), distinguish the operator from the eligible agency or business administrator they acted as. Review the reason, time window and recorded events for start, launch and explicit termination or revocation. Automatic expiry may have no separate end event.

The in-app administrator notification reports that access has started. The flow does not request prior tenant approval. The [support restrictions](../../src/lib/tenancy/support-session-rule.ts) cover changes to identities, privileges, credentials and device enrollment. They also restrict connected mailbox access and whole-business exports. Other actions may change data.

## 3. Pharmacy separation of duties

The default policies for `pharmacy:dispense`, `pharmacy:safety` and `pharmacy:catalogue-review` grant no access. For example, dispensing requires an explicit grant. A tenant administrator title or wildcard allow alone is insufficient. Review the effective permission and relevant workflow checks for the particular decision. A support operator cannot make a pharmacist’s prescription-line decision.

## 4. Platform and infrastructure

The [AWS staging design](aws-staging.md) distinguishes the web task from the privileged migration task. A successful provisioning record and a successful web connection answer different questions. The [staging runbook](runbook.md#2-interpret-existing-health-results) explains the limits of each health result.

## 5. Secrets handling

Use [variable names](environment-variables.md) and sanitized symptoms in review notes. Do not include secret values, fragments, connection strings, customer data, account identifiers or unredacted screenshots. If a disclosure is suspected, stop sharing the material and escalate privately to the security owner. Credential changes require separate authorization.

## 6. Change review

The [staging workflow](../../.github/workflows/deploy-staging.yml) defines manually triggered release checks only. The [develop workflow](../../.github/workflows/deploy-develop.yml) includes deployment code. It can follow a successful [QA](../../.github/workflows/qa.yml) push run on develop or a manual dispatch on that branch. It checks the current commit and required jobs before deployment. Source definitions cannot establish which workflows ran or which environment protections are active.

The [documentation review rules](../dev/branching.md#docs-prs) require CTO approval and a secrets check. Approval of a guide does not authorize any deployment or live investigation.

## 7. Open items

**TODO(confirm)** The owner must confirm applicable support consent requirements, current deployment controls, runtime privileges and the incident escalation channel. Preserve any unresolved items with the reviewed revision.
