# Staging runbook

> Internal draft for CTO review. The infrastructure hold remains in effect. Use existing sanitized evidence only. This source review at `00ae190570cf` does not authorize requests to live endpoints, workflow dispatches or infrastructure changes.

## 1. Establish the scope

Record the environment, observation time and time zone, expected revision and reported symptom. If the environment is unclear, stop and ask the owner to identify it. Keep credentials, customer data and raw logs out of the report.

For an apparently idle service, separate web capacity, scheduled jobs and database state. Use the [staging design](aws-staging.md) to interpret the deployment record. No wake, shutdown or restart is part of this review.

## 2. Interpret existing health results

| Recorded endpoint | What a 200 establishes | What remains unknown |
|---|---|---|
| [`/api/live`](../../src/app/api/live/route.ts) | The process responded. This is the template’s load balancer check. | Database access and schema readiness |
| [`/api/health`](../../src/app/api/health/route.ts) | The database answered `SELECT 1`. | Whether application queries match the schema |
| [`/api/ready`](../../src/app/api/ready/route.ts) | The current role passed two privilege checks, no unfinished and unrolled-back migration row was detected, and a generated client query selecting `organizations.vertical` ran. | Missing migration files, the full schema, role memberships, tenant isolation and business flows |

A readiness query can succeed without returning an organization. An absent response is inconclusive. Record it separately from an HTTP 503 and preserve any short reason code.

## 3. Migrations

Compare the recorded migration image, task result and migration history with the intended revision. A successful role provisioning task does not prove that the web task could authenticate. A healthy database connection does not prove that the web code can query the required columns.

| Evidence | Escalation |
|---|---|
| `runtime_role_privileged` | Stop release review. Ask the database owner to reconcile the runtime role and its grants. |
| `migrations_pending` or `schema_drift` | Ask the release owner for the migration ledger and the exact migration and web image identities. |
| `database_unavailable` or `timeout` | Compare existing service and database timestamps. Escalate missing connectivity evidence without requesting secret values. |
| Repeated task replacements | Compare recorded capacity events, process health and image changes. A Spot interruption is one possible cause. |
| Possible cross-tenant data exposure | Stop immediately and escalate privately as a security incident. Do not reproduce it using customer records. |

## 4. Handoff

Include the observed facts, missing evidence and affected revision. **TODO(confirm)** Identify the authorized owner and obtain a reviewed recovery and rollback plan that accounts for schema compatibility before any intervention.

The hold covers deployment, task overrides, database and DNS changes, seeds, admin scripts, credential changes and workflow runs. Preserve applied migration history. Never substitute a schema push for reviewed migrations. See the [security overview](security-overview.md) and [CTO handover](../handover/README.md).
