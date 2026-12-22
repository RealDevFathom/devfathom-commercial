import Link from 'next/link';
import { buttonVariants } from '@/components/ui/button';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import type { readPharmacyCategoryGrowthReport } from '@/lib/pharmacy/category-growth-report';

type BranchReport = Awaited<ReturnType<typeof readPharmacyCategoryGrowthReport>>[number];

export function CategoryGrowth({
  report,
  branchName,
  from,
  to,
  money,
  backHref,
  notice,
  choices,
}: {
  report?: BranchReport;
  branchName?: string;
  from: string;
  to: string;
  money: (minor: number) => string;
  backHref: string;
  notice: string;
  choices: { id: string; name: string }[];
}) {
  return (
    <div className="min-w-0 space-y-6">
      <PageHeader
        eyebrow="Reports"
        heading="Category Growth"
        description="Category sales and their share of all completed receipt sales, after discounts. Returns are not deducted."
        actions={
          <Link href={backHref} className={buttonVariants({ variant: 'outline', size: 'lg' })}>
            Back to report filters
          </Link>
        }
      />
      {report ? (
        <>
          <SectionCard title={branchName}>
            <p className="mb-4 text-sm text-text-muted">
              Business dates {from} to {to}, inclusive
            </p>
            <p className="mb-4 tabular-nums">Total branch sales: {money(report.totalSalesMinor)}</p>
            <dl className="divide-y divide-border-subtle">
              {report.categories.map((row) => (
                <div key={row.category} className="grid gap-1 py-3 sm:grid-cols-2">
                  <dt className="font-medium">{row.label}</dt>
                  <dd className="tabular-nums sm:text-right">
                    {money(row.salesMinor)} · {row.salesSharePercent.toFixed(1)}% of branch sales
                  </dd>
                </div>
              ))}
            </dl>
          </SectionCard>
          <SectionCard title="Shelf productivity and targets">
            <dl className="grid gap-4 sm:grid-cols-2">
              {['Shelf productivity', 'Target gap'].map((label) => (
                <div key={label}>
                  <dt className="font-medium">{label}</dt>
                  <dd className="text-text-muted">Not set up yet</dd>
                </div>
              ))}
            </dl>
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
                href={`/pharmacy/reports?${new URLSearchParams({ branch: item.id, from, to, section: 'category-growth' })}`}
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
