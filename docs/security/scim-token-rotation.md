# SCIM credential rotation after the audit redactor leak (issue #10)

A human incident owner coordinates each deployment and decides when to proceed.

## Why

Before the issue #10 fix, `organization.scim.token` wrote its result — including the
plaintext bearer token — into `platform_audit_logs.after`. Any SCIM credential
issued while that code was deployed must be treated as disclosed at rest: the
audit table is retained, exported, and backed up on the assumption that it is
safe to keep.

A disclosed SCIM token grants create / update / deactivate on that
organization's users (`/api/scim/v2/Users`, `/api/scim/v2/Groups`). A token
issued with "No expiry" never expires on its own — `src/lib/scim.ts` only
enforces `expiresAt` when it is set — so time does not close this for you.

## Before you start

1. Inventory every live deployment separately. On the operator machine, set
   `INVENTORY_DATABASE_URL` to its dedicated read-only connection and make its
   settings encryption key available through the normal secret manager. Run
   `bunx tsx --tsconfig scripts/tsconfig.json scripts/audit-secret-inventory.ts`.
2. Keep the detailed output on that machine. Match historical SCIM issuance
   audit records to their credential targets and the active credential list.
   A replacement can legitimately appear in the active list. Classify any
   ambiguous match locally before calling the environment clean.
3. Count separately the active credentials linked to disclosures and the settings
   with ciphertext replaced by the redaction marker. Investigate other decryption
   failures separately, including a missing or incorrect environment key.
4. Record only the deployment label, date and aggregate counts. Report a
   potentially identifying nonzero count as “fewer than five”. Keep identifiers,
   secrets, connection strings, screenshots and raw inventory out of incident
   comments and linked artifacts.

## Who

| Role                                               | Does                                                                                |
| -------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Platform operator (`organizations:security:write`) | Issues and revokes credentials in the console                                       |
| Tenant IdP administrator                           | Installs the new bearer token in Okta / Entra / the tenant's provisioning connector |
| Incident owner                                     | Sequences the tenants, confirms completion, closes the record                       |

Before issuing a replacement, agree on a window with the tenant administrator
and record the coordination date. Confirm who can change the connector and
who has tenant administrator access to schedule the cutoff.

## Order

Do this per organization, one at a time, oldest credential first. Never revoke
before the replacement is installed and proven.

1. **Issue** a new credential for the organization (`/platform/organizations/<id>`,
   SCIM section). Set an expiry — do not choose "No expiry". The token is shown
   once, at creation; it is no longer written to the audit ledger.
2. **Hand off** the new token to the tenant IdP administrator over your normal
   secret-sharing channel. Not email, not a ticket comment.
3. **Install and verify.** The administrator swaps the token in the provisioning
   connector and runs one provisioning test. Confirm success in the connector,
   check the replacement record's last-use time, and corroborate the operation
   in the organization's SCIM events feed.
4. **Set the agreed cutoff.** After the tenant administrator confirms the
   successful provisioning run, their authenticated tenant admin tRPC client
   can call `organizationAdmin.scheduleScimRetirement`. Supply the old
   credential's record ID as `id`, the new record ID as `replacementId`, the
   agreed instant as the Date `overlapEndsAt`, and `replacementVerified: true`.
   The credential records are available through `organizationAdmin.overview`.
   Supply record IDs only. Keep the bearer values in the provisioning connector
   and secret-sharing channel. A support session is refused and audited.
5. **Verify the overlap.** Check the returned old credential expiry against the
   agreed cutoff. The server requires an expiring replacement already used for
   SCIM authentication and valid beyond the cutoff. The administrator's
   confirmation supplies the evidence that the integration actually worked.
   If verification fails, resolve the integration problem before scheduling.
6. **Confirm retirement.** The old bearer stops authenticating at the cutoff,
   including when its original record had no expiry. The replacement continues
   under its own expiry. Check the next provisioning run and repeat the read-only
   inventory. Where immediate retirement was agreed after verification, use
   the existing console revoke action at that time.

## The audit rows themselves

The leaked rows stay where they are. Do not delete or rewrite them: this is the
tamper-evident ledger, and editing it to hide an incident is worse than the
incident. Once every credential named by the inventory is revoked, the recorded
token strings are inert. If your retention policy requires purging them anyway,
that is a separate, reviewed change with its own record — not part of this
rotation.

## Damaged platform settings

The same defect wrote `{ "encrypted": "[REDACTED]" }` over sensitive settings.
Those values are **not recoverable** — the ciphertext was destroyed before it
reached the database, and no copy exists. For each confirmed destroyed setting, the owner of that integration must
re-enter the secret through **Platform settings → Configuration registry**, which
stores newly encrypted values. Leave the setting marked sensitive and enter the
original value from its owner. An empty object or redaction placeholder cannot
repair it. Verify through the integration's normal read path and confirm the
setting no longer appears in the read-only inventory. Record the counts
re-entered and verified separately.

## Completion

For each deployment, rerun the read-only inventory after the last cutoff.
Confirm zero active credentials linked to the disclosure and zero outstanding
destroyed settings. Reconcile any unexplained findings before recording a
clean result. Historical audit evidence stays in place.

Record the inventory and final-read dates, aggregate findings, coordination
date, confirmation that installation and proof preceded retirement, the
replacement expiry policy, and aggregate rotation and re-entry results. The
incident owner records any incomplete step and its reason. Once all deployments
are clean, destroy the local inventory output. Close the human incident record
with the incident date, operator, and aggregate affected-tenant count.
