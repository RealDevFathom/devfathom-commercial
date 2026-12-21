import { canOpenPharmacyFinance } from '@/lib/pharmacy/finance-access';
import { reachedBranchFilter } from '@/lib/pharmacy/finance-branch-reach';
import type { Metadata } from 'next';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { resolveTenantActor } from '@/lib/tenancy/tenant-actor';
import { pharmacyFinanceRouter } from '@/server/routers/pharmacy-finance';
import { createTRPCContext } from '@/server/trpc';
import { pharmacyCalendarDayOffset } from '@/lib/pharmacy/business-day';
import { BalanceSheetReport } from './balance-sheet-report';

export const metadata: Metadata = { title: 'Pharmacy balance sheet' };

async function tenantContext() {
  const actor = await resolveTenantActor();
  if (!actor) return null;
  return createTRPCContext({
    session: actor.session,
    organization: actor.organization,
    support: actor.support,
  });
}

export default async function PharmacyBalanceSheetPage({
  searchParams,
}: {
  searchParams: Promise<{ branch?: string | string[]; cutoff?: string | string[] }>;
}) {
  const query = await searchParams;
  const ctx = await tenantContext();
  if (!ctx?.session?.user || !(await canOpenPharmacyFinance(ctx))) {
    return (
      <div className="min-w-0 space-y-6">
        <PageHeader
          eyebrow="Pharmacy accounts"
          heading="Balance sheet"
          description="Classified posted balances and explicit accounting-equation gaps."
        />
        <SectionCard title="Permission required">
          <p className="text-sm text-text-muted">
            Finance and financial-report access are required.
          </p>
        </SectionCard>
      </div>
    );
  }

  const reaches = await reachedBranchFilter(ctx.db, {
    organizationId: ctx.entitlements.organizationId,
    actorId: ctx.session!.user.id,
  });
  const activeBranches = await ctx.db.pharmacyBranch.findMany({
    where: { organizationId: ctx.entitlements.organizationId, active: true },
    orderBy: { name: 'asc' },
    select: { id: true, name: true },
  });
  const branches = activeBranches.filter((branch) => reaches(branch.id));
  const unassigned = activeBranches.length > 0 && branches.length === 0;
  // Only an omitted branch may use the default. An explicit invalid scope must
  // never return another branch's financial balances.
  const branch =
    query.branch === undefined ? branches[0] : branches.find(({ id }) => id === query.branch);
  if (!branch) {
    return (
      <div className="min-w-0 space-y-6">
        <PageHeader
          eyebrow="Pharmacy accounts"
          heading="Balance sheet"
          description="Classified posted balances and explicit accounting-equation gaps."
        />
        <SectionCard
          title={
            unassigned
              ? 'No branch assigned to you'
              : query.branch === undefined
                ? 'No active branch'
                : 'Branch unavailable'
          }
        >
          <p role="alert" className="text-sm text-text-muted">
            {unassigned
              ? 'You are not assigned to any branch yet. Ask the owner to assign you to one in Settings > Branches.'
              : query.branch === undefined
                ? 'An active in-tenant pharmacy branch is required.'
                : 'The requested branch is not an active branch in your tenant. No financial rows are shown.'}
          </p>
        </SectionCard>
      </div>
    );
  }

  const timeZone = ctx.organization?.timezone;
  // The report reads balances before the start of the picked day, so the default is tomorrow:
  // that is the end of today on the shop's clock and keeps today's postings in.
  const defaultCutoff = pharmacyCalendarDayOffset(timeZone, 1);
  const requestedCutoff = typeof query.cutoff === 'string' ? query.cutoff : '';
  const parsedCutoff = new Date(`${requestedCutoff}T00:00:00.000Z`);
  const cutoff =
    /^\d{4}-\d{2}-\d{2}$/.test(requestedCutoff) &&
    !Number.isNaN(parsedCutoff.getTime()) &&
    parsedCutoff.toISOString().slice(0, 10) === requestedCutoff
      ? requestedCutoff
      : defaultCutoff;
  return (
    <div className="min-w-0 space-y-6">
      <PageHeader
        eyebrow="Pharmacy accounts"
        heading="Balance sheet"
        description={`${branch.name}. Classified posted balances and explicit accounting-equation gaps.`}
      />
      <BalanceSheetReport
        caller={pharmacyFinanceRouter.createCaller(ctx)}
        branchId={branch.id}
        branches={branches.map(({ id, name }) => ({ id, name }))}
        cutoff={cutoff}
        timeZone={timeZone}
      />
    </div>
  );
}
