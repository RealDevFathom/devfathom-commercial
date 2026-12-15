import Link from 'next/link';

import { formatPlatformMoney } from '@/components/platform/platform-money';
import { PlatformPageHeading } from '@/components/platform/platform-ui';
import { buttonVariants } from '@/components/ui/button';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import {
  decodePaidReviewCursor,
  PAID_REVIEW_BATCH_SIZE,
  readHistoricalPaidReview,
} from '@/lib/platform/historical-paid-review';
import { requirePlatformRead } from '@/lib/platform/page-access';
import { withPlatformDb } from '@/lib/tenancy/scoped-db';

const reviewPath = '/platform/commercial/paid-review';
const linkClass = buttonVariants({ variant: 'outline', size: 'touch' });
const dueDate = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'UTC' });

function ReviewShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-auto max-w-[1600px]">
      <PlatformPageHeading
        eyebrow="Commercial / reconciliation"
        title="Historical Paid invoice review"
        description="Review recorded currency mismatches on invoices marked Paid. This view does not change invoices or add amounts to receivables."
        action={
          <Link href="/platform/commercial" className={linkClass}>
            Back to Commercial
          </Link>
        }
      />
      {children}
    </div>
  );
}

function ReviewNotice({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <ReviewShell>
      <SectionCard className="mt-7" title={title}>
        <p role="alert" className="mb-4 text-sm text-text-body">
          {children}
        </p>
        <Link href={reviewPath} className={linkClass}>
          Start with the latest batch
        </Link>
      </SectionCard>
    </ReviewShell>
  );
}

export default async function PaidReviewPage({
  searchParams,
}: {
  searchParams: Promise<{ before?: string | string[] }>;
}) {
  const identity = await requirePlatformRead('/platform/commercial');
  const { before } = await searchParams;
  let cursor: ReturnType<typeof decodePaidReviewCursor> | undefined;
  try {
    if (typeof before === 'string') cursor = decodePaidReviewCursor(before);
    else if (before !== undefined) throw new Error('Invalid Paid invoice review cursor.');
  } catch {
    return (
      <ReviewNotice title="Invalid review link">
        This link does not identify a valid batch of Paid invoices.
      </ReviewNotice>
    );
  }

  let review: Awaited<ReturnType<typeof readHistoricalPaidReview>>;
  try {
    review = await withPlatformDb((db) => readHistoricalPaidReview(db, identity.role, cursor), {
      isolationLevel: 'RepeatableRead',
    });
  } catch {
    return (
      <ReviewNotice title="Review unavailable">
        The Paid invoice review could not be loaded. Invoice records and receivables were not
        changed.
      </ReviewNotice>
    );
  }

  return (
    <ReviewShell>
      <SectionCard className="mt-7" title="Recorded settlement mismatches">
        <div className="space-y-2 text-sm text-text-body">
          <p>
            This review shows Paid invoices with a successful payment recorded in another currency
            and insufficient successful payments in the invoice currency. It does not convert
            currencies or determine what is collectible.
          </p>
          <p className="text-text-muted">
            {review.auditVisible
              ? 'The Audit ledger can establish that a manual Paid change was recorded, not who approved it.'
              : 'This view does not show Audit ledger evidence. Payment records alone cannot establish who approved a manual Paid change.'}
          </p>
          <p className="text-text-muted">
            Examined {review.examined} Paid {review.examined === 1 ? 'invoice' : 'invoices'} in this
            batch, ordered by due date, newest first. Up to {PAID_REVIEW_BATCH_SIZE} invoices per
            batch.
          </p>
        </div>

        {review.rows.length === 0 ? (
          <p className="mt-5 border-t border-border-subtle pt-4 text-sm text-text-muted">
            No recorded settlement mismatches in this batch.
          </p>
        ) : (
          <div
            role="region"
            aria-label="Recorded settlement mismatches"
            tabIndex={0}
            className="mt-5 overflow-x-auto border border-border-subtle focus-visible:outline focus-visible:outline-ring"
          >
            <table className="w-full text-left text-sm">
              <thead className="bg-surface-sunken font-mono text-xs uppercase tracking-wide text-text-muted">
                <tr>
                  <th scope="col" className="px-4 py-3">
                    Invoice
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Organization
                  </th>
                  <th scope="col" className="px-4 py-3 whitespace-nowrap">
                    Due date
                  </th>
                  <th scope="col" className="px-4 py-3 text-right">
                    Invoice total
                  </th>
                  <th scope="col" className="px-4 py-3 text-right">
                    Recorded in invoice currency
                  </th>
                  {review.auditVisible && (
                    <th scope="col" className="px-4 py-3">
                      Audit evidence
                    </th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">
                {review.rows.map((row) => (
                  <tr key={row.number} className="hover:bg-surface-sunken/60">
                    <th scope="row" className="px-4 py-3 font-medium">
                      {row.number}
                    </th>
                    <td className="px-4 py-3">{row.organization}</td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      <time dateTime={row.dueAt.toISOString().slice(0, 10)}>
                        {dueDate.format(row.dueAt)}
                      </time>
                    </td>
                    <td className="px-4 py-3 text-right font-mono whitespace-nowrap tabular-nums">
                      {formatPlatformMoney(row.total, row.currency)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono whitespace-nowrap tabular-nums">
                      {formatPlatformMoney(row.sameCurrencySettlement, row.currency)}
                    </td>
                    {review.auditVisible && (
                      <td className="px-4 py-3">
                        <StatusPill
                          status={row.auditEvidence}
                          tone={row.auditEvidence === 'manual-paid-recorded' ? 'info' : 'neutral'}
                          label={
                            row.auditEvidence === 'manual-paid-recorded'
                              ? 'Manual Paid recorded'
                              : 'Manual Paid not established'
                          }
                        />
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {(before || review.nextCursor) && (
          <nav aria-label="Paid invoice review batches" className="mt-5 flex flex-wrap gap-2">
            {before && (
              <Link href={reviewPath} className={linkClass}>
                Latest batch
              </Link>
            )}
            {review.nextCursor && (
              <Link href={`${reviewPath}?before=${review.nextCursor}`} className={linkClass}>
                Older Paid invoices
              </Link>
            )}
          </nav>
        )}
      </SectionCard>
    </ReviewShell>
  );
}
