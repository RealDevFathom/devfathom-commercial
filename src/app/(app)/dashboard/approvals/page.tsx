import { approvalReturnExclusions } from '@/lib/pharmacy/dashboard';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { pharmacyReportsRouter } from '@/server/routers/pharmacy-reports';
import { tenantContext } from '../../pharmacy/purchasing/_lib/console';

export default async function DashboardApprovals({
  searchParams,
}: {
  searchParams: Promise<{ branch?: string }>;
}) {
  const ctx = await tenantContext();
  if (!ctx?.session?.user || ctx.session.user.organizationId !== ctx.entitlements.organizationId)
    notFound();
  const { branch } = await searchParams;
  const queues = await pharmacyReportsRouter
    .createCaller(ctx)
    .ownerWatch({ section: 'approvals', branchId: branch });
  const waiting = queues.filter((q) => q.value != null && q.value > 0);
  return (
    <>
      <PageHeader
        heading="Approvals waiting"
        description={
          'Open a queue to review the items waiting for you. ' + approvalReturnExclusions
        }
      />
      <SectionCard title="Your approval queues">
        {waiting.length ? (
          <ul className="divide-y divide-border-subtle">
            {waiting.map((q) => (
              <li key={q.href}>
                <Link
                  className="flex min-h-11 items-center justify-between gap-4 rounded-control hover:bg-surface-sunken focus-visible:outline-ring"
                  href={q.href}
                >
                  <span>{q.label}</span>
                  <b>{q.value}</b>
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <p>No approvals are waiting for you.</p>
        )}
      </SectionCard>
    </>
  );
}
