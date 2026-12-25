# DevFathom documentation

This is the starting point for all DevFathom documentation. Find the row that describes you and start with the link next to it.

## Start here

| You are…                                     | Start with                                  | Then read                                                                                        |
| -------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| A pharmacy owner or manager                  | [Product overview](product/overview.md)     | [Pharmacy guide](product/pharmacy-guide.md)                                                      |
| A pharmacist or counter staff member         | [Pharmacy guide](product/pharmacy-guide.md) | [Glossary](product/glossary.md)                                                                  |
| In sales, or running a pilot with a customer | [Product overview](product/overview.md)     | [Pharmacy guide](product/pharmacy-guide.md)                                                      |
| New to the words we use                      | [Glossary](product/glossary.md)             |                                                                                                  |
| An engineer or coding agent                  | [Developer handbook](dev/README.md)         | [Local setup](LOCAL_SETUP.md), then [auth and permissions](dev/auth-and-permissions.md)          |

## What is in this folder today

- **[product/overview.md](product/overview.md)**: what DevFathom is and what it does, in plain words.
- **[product/pharmacy-guide.md](product/pharmacy-guide.md)**: a feature-by-feature guide for pharmacy owners and counter staff, including who is allowed to do what.
- **[product/glossary.md](product/glossary.md)**: short meanings of the words you will see in the app and in these guides.
- **[dev/README.md](dev/README.md)**: the developer handbook (architecture, repo map, setup, data model, auth and permissions, branching, migrations and seeds, testing and CI, known issues).
- Compare the [business guide](features/devfathom-all-features-plain.md) with its [technical edition](features/devfathom-all-features.md), and the [SuperAdmin guide](features/devfathom-superadmin-features-plain.md) with its [technical edition](features/devfathom-superadmin-features.md). Check the snapshot date before relying on feature status.
- The [CTO handover](handover/README.md) covers infrastructure, access, running costs and security.

## Guides awaiting review

These drafts are for internal review. Each guide needs a recorded CTO decision on its exact text before publication.

- [Agency guide](product/agency-guide.md) and [agency glossary](product/agency-glossary.md) for owners and staff.
- [AWS staging](ops/aws-staging.md), [environment variables](ops/environment-variables.md), [staging triage](ops/runbook.md) and [security overview](ops/security-overview.md) for read-only review. The infrastructure hold remains in effect.

See [Hotel operations](dev/hotel-operations.md) and the [Harbour Light demo](demo-hotel.md) for internal hospitality review. Confirm release status before making customer commitments.

## Older documents

Some older files in this folder describe earlier setups. Deployments go to AWS; see [AWS deployment](deploy/aws.md). Older files are kept for reference only. Do not follow them for new work.

## Rules for people writing these docs

- **Never put usernames, passwords or other login details in any doc.**
- Use the status vocabulary from the [living status ledger](status-ledger.md) (for example,
  **IMPLEMENTED**, **IN PROGRESS**, **PARTIAL**, **PLANNED**, **BLOCKED** and **FUTURE**) when making
  feature-status claims. "Complete" in an older document is not enough evidence; if another document
  disagrees, the current status ledger wins until the documents are reconciled.
- Take screenshots only from the demo pharmacy and the demo admin account on the test system, never from a real customer's account.
- If you are not sure something is true, write `TODO(confirm)` next to it rather than guessing.
- Content about DRAP rules and the controlled-drugs register stays marked **DRAFT – pending legal review** until a pharmacist or legal reviewer has checked it.
- TODO(confirm): which languages the customer guides should also be written in (for example Urdu or Roman Urdu).

## Existing technical and product references

These documents already existed before this guide set and are still useful:

- [Technical overview](technical-overview.md) (**outdated**: describes the retired Azure setup; see [dev/architecture.md](dev/architecture.md)) and [Local setup](LOCAL_SETUP.md)
- [Admin platform handbook](admin-platform/README.md), including [tenancy/RLS](admin-platform/architecture-tenancy.md), [identity and access](admin-platform/identity-access.md), [data model](admin-platform/data-model.md), [entitlements](admin-platform/entitlements.md), [runbooks](admin-platform/runbooks.md) and the [security threat model](admin-platform/security-threat-model.md)
- Restaurant owners, managers and cashiers can start with the [restaurant guide](product/restaurant-guide.md) and [restaurant glossary](product/restaurant-glossary.md).
- [Product and commercial pack](product-pack.md), [pitch-deck source](pitch-deck.md) and the [living status ledger](status-ledger.md)
- Module PRDs: [POS & terminal](product/modules/pos-terminal.md), [Kitchen Display System](product/modules/kds.md)
- [Documentation QA](qa.md)
- [AWS deployment](deploy/aws.md)
