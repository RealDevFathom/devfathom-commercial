import Link from 'next/link';
import { buttonVariants } from '@/components/ui/button';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { Stat } from '@/components/ui/stat';
import { StatusPill } from '@/components/ui/status-pill';
import type { WinBackPreview } from '@/lib/pharmacy/winback-preview';

export const PROJECTION_MONTHS = [1, 3, 6, 12] as const;
const monthLabel = (months: number) => (months === 1 ? '1 month' : `${months} months`);

const SEGMENT_LABELS: Record<keyof WinBackPreview['segmentCounts'], string> = {
  CHAMPION: 'Champions',
  LOYAL: 'Loyal',
  PROMISING: 'Promising',
  NEEDS_ATTENTION: 'Needs attention',
  AT_RISK: 'At risk',
};
const KIND_LABELS = {
  REFILL_DUE_UTILITY: 'Refill reminder',
  NON_DRUG_MARKETING: 'Non-drug offer',
} as const;

export function WinBackPreviewView({
  preview,
  branchName,
  money,
  backHref,
  pageHref,
  notice,
  choices,
  choiceHref,
}: {
  preview?: WinBackPreview;
  branchName?: string;
  money: (minor: number | null) => string;
  backHref: string;
  /** Keep the current projection when paging unless a different period is selected. */
  pageHref: (page: number, projectionMonths?: number) => string;
  notice: string;
  choices: { id: string; name: string }[];
  choiceHref: (branchId: string) => string;
}) {
  const amount = (minor: number | null) => (minor === null ? 'Unavailable' : money(minor));
  return (
    <div className="min-w-0 space-y-6">
      <PageHeader
        eyebrow="Reports"
        heading="Win-back preview"
        description="Who would be contacted, and the exact message each would get. Preview only: nothing is sent, queued or saved."
        actions={
          <Link href={backHref} className={buttonVariants({ variant: 'outline', size: 'lg' })}>
            Back to report filters
          </Link>
        }
      />
      {preview ? (
        <>
          <SectionCard title={`Customer segments · ${branchName ?? 'Branch'}`}>
            <p className="mb-4 text-sm text-text-muted">
              {preview.scoredCustomers} customers scored from their completed receipts in the last
              12 months.
            </p>
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
              {(Object.keys(SEGMENT_LABELS) as (keyof typeof SEGMENT_LABELS)[]).map((key) => (
                <Stat key={key} label={SEGMENT_LABELS[key]} value={preview.segmentCounts[key]} />
              ))}
            </div>
          </SectionCard>
          <SectionCard title="Would be contacted">
            <p className="mb-2 text-sm text-text-muted">
              Customers with a churn score of at least {preview.winBackChurnScorePercent} out of
              100. Consent is checked again each time this page loads. A customer who has opted out
              or has not agreed to the message type is not listed.
            </p>
            <p className="mb-4 tabular-nums text-sm">
              {preview.total} in total · {preview.kindCounts.REFILL_DUE_UTILITY} refill reminders ·{' '}
              {preview.kindCounts.NON_DRUG_MARKETING} non-drug offers
            </p>
            <nav aria-label="Projection period" className="mb-2 flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium">Project ahead</span>
              {PROJECTION_MONTHS.map((months) => (
                <Link
                  key={months}
                  href={pageHref(preview.page, months)}
                  prefetch={false}
                  aria-current={preview.projectionMonths === months ? 'true' : undefined}
                  className={buttonVariants({
                    variant: preview.projectionMonths === months ? 'default' : 'outline',
                    size: 'touch',
                  })}
                >
                  {monthLabel(months)}
                </Link>
              ))}
            </nav>
            <p className="mb-4 text-sm text-text-muted">
              Estimated customer lifetime value combines actual spending over the last 12 months
              with projected spending for {monthLabel(preview.projectionMonths)} at each customer’s
              current monthly average. Future income is not guaranteed.
            </p>
            {!preview.offerTemplateAvailable ? (
              <p role="status" className="mb-4 text-sm text-text-muted">
                No approved non-drug WhatsApp template is set up for this branch, so no offers are
                listed.
              </p>
            ) : null}
            {preview.items.length === 0 ? (
              <p>
                No customers would be contacted right now. Customers appear here when they are
                lapsing and have agreed to receive the message.
              </p>
            ) : (
              <>
                <ul
                  className="divide-y divide-border-subtle lg:hidden"
                  aria-label="Customers who would be contacted"
                >
                  {preview.items.map((item) => (
                    <li key={item.customerId} className="space-y-2 py-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="text-sm font-semibold wrap-anywhere">{item.displayName}</h3>
                        <StatusPill
                          status={item.kind}
                          tone={item.includesOffer ? 'info' : 'neutral'}
                          label={KIND_LABELS[item.kind]}
                        />
                      </div>
                      <dl className="space-y-1">
                        {[
                          ['Segment', SEGMENT_LABELS[item.segment]],
                          ['Last purchase', item.lastPurchaseDate ?? '—'],
                          ['Spent, 12 months', amount(item.observedValueMinor)],
                          ['Estimated lifetime value', amount(item.estimatedClvMinor)],
                        ].map(([label, value]) => (
                          <div key={label} className="grid grid-cols-2 gap-3">
                            <dt className="font-mono text-xs uppercase text-text-muted">{label}</dt>
                            <dd className="text-right font-mono text-sm tabular-nums wrap-anywhere">
                              {value}
                            </dd>
                          </div>
                        ))}
                      </dl>
                      <p className="text-sm text-text-body wrap-anywhere">{item.text}</p>
                    </li>
                  ))}
                </ul>
                <div
                  role="region"
                  aria-label="Customers who would be contacted"
                  tabIndex={0}
                  className="hidden overflow-x-auto lg:block focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                >
                  <table className="w-full text-sm">
                    <caption className="sr-only">Customers who would be contacted</caption>
                    <thead className="font-mono text-xs uppercase text-text-muted">
                      <tr>
                        {['Customer', 'Segment', 'Last purchase', 'Message', 'Preview text'].map(
                          (label) => (
                            <th key={label} scope="col" className="p-2 text-left">
                              {label}
                            </th>
                          )
                        )}
                        <th scope="col" className="p-2 text-right">
                          Spent, 12 months
                        </th>
                        <th scope="col" className="p-2 text-right">
                          Estimated lifetime value
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.items.map((item) => (
                        <tr
                          key={item.customerId}
                          className="border-t border-border-subtle align-top hover:bg-surface-sunken"
                        >
                          <th scope="row" className="p-2 text-left font-medium">
                            {item.displayName}
                          </th>
                          <td className="p-2">{SEGMENT_LABELS[item.segment]}</td>
                          <td className="whitespace-nowrap p-2 tabular-nums">
                            {item.lastPurchaseDate ?? '—'}
                          </td>
                          <td className="p-2">
                            <StatusPill
                              status={item.kind}
                              tone={item.includesOffer ? 'info' : 'neutral'}
                              label={KIND_LABELS[item.kind]}
                            />
                          </td>
                          <td className="min-w-64 p-2 text-text-body">{item.text}</td>
                          <td className="whitespace-nowrap p-2 text-right font-mono tabular-nums">
                            {amount(item.observedValueMinor)}
                          </td>
                          <td className="whitespace-nowrap p-2 text-right font-mono tabular-nums">
                            {amount(item.estimatedClvMinor)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
            <nav aria-label="Pages" className="mt-4 flex flex-wrap items-center gap-2">
              <span className="text-sm tabular-nums text-text-muted">
                Page {preview.page} of {preview.pageCount} · {preview.pageSize} per page
              </span>
              {preview.page > 1 ? (
                <Link
                  href={pageHref(preview.page - 1)}
                  prefetch={false}
                  className={buttonVariants({ variant: 'outline', size: 'lg' })}
                >
                  Previous page
                </Link>
              ) : null}
              {preview.page < preview.pageCount ? (
                <Link
                  href={pageHref(preview.page + 1)}
                  prefetch={false}
                  className={buttonVariants({ variant: 'outline', size: 'lg' })}
                >
                  Next page
                </Link>
              ) : null}
            </nav>
          </SectionCard>
        </>
      ) : (
        <SectionCard title="Choose a branch">
          <p>{notice}</p>
          <nav aria-label="Available branches" className="mt-3 flex flex-wrap gap-2">
            {choices.map((item) => (
              <Link
                key={item.id}
                prefetch={false}
                className={buttonVariants({ variant: 'outline', size: 'lg' })}
                href={choiceHref(item.id)}
              >
                {item.name}
              </Link>
            ))}
          </nav>
        </SectionCard>
      )}
    </div>
  );
}
