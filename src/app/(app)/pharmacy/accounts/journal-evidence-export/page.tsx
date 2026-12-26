import { SelectField as StudioSelect } from '@/components/ui/select-field';
import { SHOP_SCREEN_COPY as screenCopy } from '@/lib/pharmacy/plain-language';
import { ReportDetails } from '@/components/pharmacy/report-details';
import type { Metadata } from 'next';
import Link from 'next/link';
import { can, subjectFromSession } from '@/lib/abac';
import { hasModule } from '@/lib/entitlements';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { Input } from '@/components/ui/input';
import { Button, buttonVariants } from '@/components/ui/button';
import {
  journalEvidenceCoverage,
  type JournalEvidencePage,
} from '@/lib/pharmacy/accounts/journal-evidence-export';
import { reachedBranchFilter } from '@/lib/pharmacy/finance-branch-reach';
import { resolveTenantActor } from '@/lib/tenancy/tenant-actor';
import { pharmacyReportsRouter } from '@/server/routers/pharmacy-reports';
import { pharmacyFinanceRouter } from '@/server/routers/pharmacy-finance';
import { createTRPCContext, type TRPCContext } from '@/server/trpc';
import { workspaceZoneLabel } from '@/lib/timezone';
import {
  pharmacyBusinessDayRange,
  pharmacyDayEndHourOn,
  pharmacyDayEndLabel,
} from '@/lib/pharmacy/business-day';
import { JournalEvidenceExportButton } from './export-button';

export const metadata: Metadata = {
  title: screenCopy.journalExport.journalEvidenceExportPharmacyAccounts,
};
const ROUTE = '/pharmacy/accounts/journal-evidence-export';
type Query = Partial<Record<'branch' | 'from' | 'to' | 'page', string | string[]>>;

const value = (input: string | string[] | undefined) =>
  typeof input === 'string' ? input : undefined;
const isDate = (input: string | undefined): input is string => {
  if (!input || !/^\d{4}-\d{2}-\d{2}$/.test(input)) return false;
  const date = new Date(`${input}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === input;
};

function State({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <SectionCard title={title}>
      <p role="status" className="text-sm text-text-muted">
        {children}
      </p>
    </SectionCard>
  );
}

export default async function JournalEvidenceExportPage({
  searchParams,
}: {
  searchParams: Promise<Query>;
}) {
  const actor = await resolveTenantActor();
  let ctx: TRPCContext | null = null;
  try {
    if (actor?.session.user) {
      ctx = await createTRPCContext({
        session: actor.session,
        organization: actor.organization,
        support: actor.support,
      });
    }
  } catch {
    return (
      <div className="min-w-0 space-y-6">
        <PageHeader
          eyebrow={screenCopy.journalExport.pharmacyAccounts}
          heading={screenCopy.journalExport.journalEvidenceExport}
          description={screenCopy.journalExport.downloadTheEntriesOnOnePageForThe}
        />
        <State title={screenCopy.journalExport.evidenceCouldNotBeRead}>
          {screenCopy.journalExport.accessCouldNotBeVerifiedNoCsvIs}
        </State>
      </div>
    );
  }
  const authzOptions = ctx ? { db: ctx.db, source: 'TRPC' as const, ip: ctx.requestMeta.ip } : {};
  const subject = ctx?.session?.user ? subjectFromSession(ctx.session.user) : null;
  const allowed =
    ctx &&
    subject &&
    hasModule(ctx.entitlements, 'pharmacy-reports') &&
    (
      await Promise.all(
        (
          [
            subject.role === 'ADMIN' ? 'admin:access' : 'finance:read',
            'reports:operational',
            'reports:financial',
          ] as const
        ).map((action) => can(subject, action, undefined, authzOptions))
      )
    ).every(Boolean);
  if (!allowed || !ctx) {
    return (
      <div className="min-w-0 space-y-6">
        <PageHeader
          eyebrow={screenCopy.journalExport.pharmacyAccounts}
          heading={screenCopy.journalExport.journalEvidenceExport}
          description={screenCopy.journalExport.downloadTheEntriesOnOnePageForThe}
        />
        <State title={screenCopy.journalExport.permissionRequired}>
          {screenCopy.journalExport.ownerFinancialReportPermissionAndPharmacyReportsAccess}
        </State>
      </div>
    );
  }

  let branches: Array<{ id: string; name: string; businessDayEndsAtHistory?: unknown }> = [];
  let readFailed = false;
  try {
    // Only the branches this person reaches, for the picker and for the branch check below.
    const reaches = await reachedBranchFilter(ctx.db, {
      organizationId: ctx.entitlements.organizationId,
      actorId: ctx.session!.user.id,
    });
    ({ branches } = await pharmacyReportsRouter.createCaller(ctx).branches());
    branches = branches.filter((branch) => reaches(branch.id));
  } catch {
    readFailed = true;
  }

  const query = await searchParams;
  const branchId = value(query.branch)?.trim();
  const fromText = value(query.from);
  const toText = value(query.to);
  // Resolve both boundaries on the same authorized branch clock as the journal in Finance.
  const selected = branches.find((branch) => branch.id === branchId);
  const timeZone = ctx.organization?.timezone;
  const clock = { timeZone, dayEnd: selected?.businessDayEndsAtHistory };
  const zone = workspaceZoneLabel(timeZone);
  const pageText = query.page === undefined ? '1' : (value(query.page) ?? '');
  const page = /^\d+$/.test(pageText) ? Number(pageText) : 0;
  const boundary = (day: string | undefined) => {
    if (!selected || !isDate(day)) return null;
    return {
      instant: pharmacyBusinessDayRange(day, day, clock).from,
      hour: pharmacyDayEndHourOn(clock, day),
    };
  };
  const from = boundary(fromText);
  const to = boundary(toText);
  const valid =
    !!branchId &&
    branchId.length <= 128 &&
    !!from &&
    !!to &&
    to.instant > from.instant &&
    // The server limit applies to the converted instants, which a daylight-saving change can stretch.
    to.instant.getTime() - from.instant.getTime() <= 92 * 86_400_000 &&
    Number.isSafeInteger(page) &&
    page >= 1 &&
    page <= 10_000;

  let evidence: JournalEvidencePage | null = null;
  if (valid && !readFailed) {
    try {
      const result = await pharmacyFinanceRouter.createCaller(ctx).financialStatements({
        branchId,
        from: from.instant.toISOString(),
        to: to.instant.toISOString(),
        page,
      });
      // Prisma Int journal amounts are exact; serialize them without currency conversion.
      // Pass only the authorized page DTO to the client, excluding statement aggregates.
      evidence = {
        from: result.from,
        to: result.to,
        page: result.page,
        journalCount: result.journalCount,
        journal: result.journal.map((entry) => ({
          ...entry,
          lines: entry.lines.map((line) => ({ ...line, amountMinor: String(line.amountMinor) })),
        })),
      };
    } catch {
      readFailed = true;
    }
  }

  const coverage = evidence ? journalEvidenceCoverage(evidence) : null;
  const firstShown = coverage ? (coverage.page - 1) * coverage.pageCap + 1 : 0;
  const lastShown = coverage ? firstShown + coverage.rowsOnPage - 1 : 0;
  const hasNextPage = !!coverage && lastShown < coverage.totalEntryCount;
  const pageHref = (target: number) =>
    `${ROUTE}?${new URLSearchParams({
      branch: branchId ?? '',
      from: fromText ?? '',
      to: toText ?? '',
      page: String(target),
    })}`;
  return (
    <div className="min-w-0 space-y-6">
      <PageHeader
        eyebrow={screenCopy.journalExport.pharmacyAccounts}
        heading={screenCopy.journalExport.journalEvidenceExport}
        description={screenCopy.journalExport.downloadTheEntriesOnThisPageOtherEntries}
      />
      <SectionCard title={screenCopy.journalExport.evidenceWindow}>
        <form action={ROUTE} className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <label className="grid gap-2 text-sm">
            {screenCopy.journalExport.branch}
            <StudioSelect
              name="branch"
              defaultValue={selected?.id ?? ''}
              className="min-h-11 w-full rounded-[var(--radius-sm)] border border-border-default bg-surface-raised px-3 text-sm text-text-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              required
              disabled={!branches.length}
            >
              <option value="">{screenCopy.journalExport.chooseABranch}</option>
              {branches.map((branch) => (
                <option key={branch.id} value={branch.id}>
                  {branch.name}
                </option>
              ))}
            </StudioSelect>
          </label>
          <label className="grid gap-2 text-sm">
            {from?.hour === 0
              ? screenCopy.journalExport.fromMidnight
              : `From (${from ? pharmacyDayEndLabel(from.hour) : 'business day'}, `}
            {zone}
            {screenCopy.journalExport.closeZone}
            <Input type="date" name="from" defaultValue={fromText} required className="min-h-11" />
          </label>
          <label className="grid gap-2 text-sm">
            {to?.hour === 0
              ? screenCopy.journalExport.untilMidnight
              : `Until (${to ? pharmacyDayEndLabel(to.hour) : 'business day'}, `}
            {zone}
            {screenCopy.journalExport.closeZoneNotIncluded}
            <Input type="date" name="to" defaultValue={toText} required className="min-h-11" />
          </label>
          <label className="grid gap-2 text-sm">
            {screenCopy.journalExport.page}
            <Input
              type="number"
              min="1"
              max="10000"
              name="page"
              defaultValue={pageText}
              required
              className="min-h-11"
            />
          </label>
          <Button
            type="submit"
            disabled={!branches.length}
            className="min-h-11 sm:col-span-2 lg:col-span-4 lg:justify-self-start"
          >
            {screenCopy.journalExport.readAuthorizedPage}
          </Button>
        </form>
      </SectionCard>
      {!valid && !readFailed ? (
        <State title={screenCopy.journalExport.chooseAValidEvidenceWindow}>
          {screenCopy.journalExport.chooseAnAuthorizedBranchAUtcDateWindow}
        </State>
      ) : null}
      {readFailed ? (
        <State title={screenCopy.journalExport.evidenceCouldNotBeRead}>
          {screenCopy.journalExport.accessMayBeDeniedOrTheReadFailed}
        </State>
      ) : null}
      {evidence && coverage ? (
        <SectionCard title={screenCopy.journalExport.entriesOnThisPage}>
          <div className="space-y-3 text-sm">
            <p role="status" className="font-semibold text-text-strong">
              {coverage.pageCoverage === 'page-complete'
                ? 'Page ready'
                : coverage.rowsOnPage === 0
                  ? `There are no entries on this page. The window has ${coverage.totalEntryCount}.`
                  : `Showing ${firstShown} to ${lastShown} of ${coverage.totalEntryCount}.${
                      hasNextPage ? ` Go to page ${coverage.page + 1} for the rest.` : ''
                    }`}{' '}
              {screenCopy.journalExport.otherActivityMayNotBeIncluded}
            </p>
            {coverage.page > 1 || hasNextPage ? (
              <nav aria-label="Pages" className="flex flex-wrap gap-3">
                {coverage.page > 1 && (
                  <Link
                    className={buttonVariants({ variant: 'secondary', className: 'min-h-11' })}
                    href={pageHref(coverage.page - 1)}
                  >
                    Previous
                  </Link>
                )}
                {hasNextPage && (
                  <Link
                    className={buttonVariants({ variant: 'secondary', className: 'min-h-11' })}
                    href={pageHref(coverage.page + 1)}
                  >
                    Next
                  </Link>
                )}
              </nav>
            ) : null}
            <ReportDetails>
              <p className="text-text-muted">
                {screenCopy.journalExport.page2}
                {coverage.page} · {coverage.rowsOnPage}
                {screenCopy.journalExport.entriesReturnedPageCap} {coverage.pageCap} ·{' '}
                {coverage.totalEntryCount}
                {screenCopy.journalExport.entriesCountedInTheWindow}
              </p>
              <p className="text-text-muted">
                {screenCopy.journalExport.theCsvContainsOnlyThisPageDtoIt}
              </p>
            </ReportDetails>
            <JournalEvidenceExportButton evidence={evidence} />
          </div>
        </SectionCard>
      ) : null}
    </div>
  );
}
