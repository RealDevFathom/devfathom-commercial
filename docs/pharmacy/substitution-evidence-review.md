# Review of historical substitution evidence (DEV-1069)

Earlier versions saved the destination sale line and prescription line alongside the supplied presentation and the pharmacist’s notes. They did not save which review the form was open for when those fields were entered. A legacy record can therefore have valid destination IDs and still describe another conversation. The number of affected real records is unknown.

## Read-only operator procedure

1. Establish the affected deployment interval from release history, ending when the fixed version reached the branch. Use an authorized clinical reviewer and the pharmacy’s existing tenant-scoped, read-only connection with row-level security enforced.
2. Run the [parameterized candidate query](./substitution-evidence-review.sql) inside that read-only transaction. Bind one branch the reviewer may inspect, the inclusive start, and the exclusive end, in UTC. Use bounded date ranges for large branches. The query reads an additional 15 minutes before the start so splitting a date range preserves matches.
3. Inspect candidate IDs inside the authorized clinical workspace. Compare the contemporaneous prescription, bill line, dispensing review and available audit trail. Seek pharmacist confirmation of which conversation took place. Keep clinical notes and customer identifiers inside that workspace. Report aggregate candidate and confirmed counts separately. This review makes no changes to records.

## Interpretation

- **Line mismatch** flags a missing or different review prescription line, a sale line for a different prescription line, or a prescribed presentation inconsistent with the linked prescription. For a controlled sale, the query follows the prescription fill recorded for that exact sale line when the direct prescription reference is absent. A mismatch has other possible causes.
- **Repeated evidence** flags a later record on another line of the same branch when the same pharmacist entered exactly the same supplied presentation, equivalence basis, rule reference and communication within 15 minutes. The database allows one substitution per sale line. Routine wording can match legitimately. Equal timestamps use record ID to break the tie and do not establish capture order.
- The query can miss an unsaved source draft, edited notes, switches between branches, or entries farther apart. Records without a resolvable sale line cannot be attributed to a branch by this query. A clean result cannot establish that all conversations occurred. The old checkbox state cannot be reconstructed from the record.
