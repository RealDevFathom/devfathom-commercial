# University billing and operations

Use the tenant’s University offices with an assigned staff role and scope. The [Pakistan deployment guide](pakistan.md) covers provisioning and provider credentials. The University keeps the student subledger in integer paisa. Enter PKR amounts with up to two decimal places. Banks, payroll providers and the general ledger remain external.

## Term billing

1. Enable academic records and finance. Configure the collection account, approve the intake, and open a term. The finance approver sets one schedule per intake and term. Enter fixed tuition, a per-credit rate and 1–12 ascending due dates in `YYYY-MM-DD` format, separated by commas. Check the rates before saving. A saved schedule is immutable.
2. The bursar previews tuition and posts batches of up to 48 changed installments. Repeat until no changes remain. Each active student with enrolled credits owes fixed tuition plus the credit charge. Waitlisted subjects do not count. Installments split evenly, with leftover paisa assigned to the earliest ones. Each has its own challan.
3. Run the assessment again after registration changes and at the add/drop deadline. It posts only the difference. Dropping every subject removes the assessed tuition. Review blocked scholarship, refund and transfer cases individually. Use a later pending page only if an entire page needs review. Assessments run on staff request.
4. Post scholarships or sponsorships against the unpaid installment using the award reference. An approver can apply an add/drop credit to another tuition challan for the same student using `ADD_DROP` and the approval reference. Download the student statement to check assessments, awards, payments, refunds and balances.

## Bank statements and monthly close

The bursar selects one provider and previews a UTF-8 CSV with the following exact header. Use 1–200 data rows, positive decimal PKR amounts and one physical line per payment. Preserve leading zeros and quote fields containing commas.

```csv
transactionId,reference,amount,valueDate
000719,CHALLAN-00023,10000.25,2026-02-15
000720,CHALLAN-00024,4500.00,2026-02-15
```

In **Import statement lines**, preview the file first. Each row uses the balance left by earlier rows in the file. Check the provider and transaction ID together when selecting a receipt. Editing the provider or file requires a fresh preview. If a balance or decision changes before posting, review the new preview and retry. Preview writes nothing. Investigate conflicting transactions and closed months before importing. Keep the provider and transaction identifier stable on retries. Identical repeats are safe. A duplicate identifier within a file, a changed payment under an existing identifier or a new line in a closed month rejects the batch.

Use the **Bank** queue to match unknown references or overpayments to the correct challan, or record a confirmed bank return. Confirm settlement separately with the amount, date and bank reference. Review **Receivables** for overdue balances and credits and **Refund** for pending approvals or disbursements. Reconcile each **Ledger** entry to its external journal and amount. An approver can close an elapsed month after settling bank exceptions and acknowledging every ledger posting.

## Campus, staffing and grants

- Enable finance before allocating paid housing, transport or dining. Check residents into an available bed and issue route passes with their stop. Release the allocation at checkout or cancellation. Reprocess the hostel waitlist after re-enabling finance. Use a unique redemption reference per meal.
- Catalogue each library copy by barcode. An active hold blocks renewal and reserves the next checkout for the named student. Record the return before lending again.
- Assign teaching against a current appointment covering the term and all scheduled meeting minutes. Release the gross payroll CSV through independent approval. Save the CSV when signing. If you leave the page, the original signer can use **Download signed payroll** for the same month while still authorized and only if the payroll still matches the signed file. This does not create another handoff. A different officer confirms the provider receipt and exact gross total for the month.
- For grant-funded purchases, check category, funding period and remaining budget. Approval reserves the amount. Record goods receipt, match the supplier invoice, then record settlement with an independent officer. Reconcile the grant CSV and sponsor deliverables before closeout.

## Local import rehearsal

Use a disposable local PostgreSQL 16 instance, installed dependencies and a generated Prisma client. Set `TEST_DATABASE_URL` to the restricted runtime login and `TEST_MIGRATION_DATABASE_URL` to a separate role that can create databases, prepare extensions and deploy migrations. Both URLs must point to the same existing loopback database ending in `_test`, without query parameters. Keep credentials in the local shell.

```sh
node --conditions=react-server --import tsx scripts/rehearse-university-import.ts --run --students=50
node --conditions=react-server --import tsx scripts/rehearse-university-import.ts --run
```

Each run creates a fresh database, deploys migrations, syncs the catalog and approves a synthetic intake. The default run splits 25,000 active students into 500 batches. The restricted role stages, validates, signs, finalizes and retries each batch in its own transaction with separate registrar and finance identities. The final counts cover students, links, enrollments, grades, transcripts, opening challans and debit and credit controls. The script reports batch timings and removes its private database on success or failure. No tenant data or external provider connection is required.
