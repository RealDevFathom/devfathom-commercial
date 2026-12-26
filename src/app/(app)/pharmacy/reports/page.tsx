import { operationalReportsHref } from '@/lib/pharmacy/operational-reports-href';
import { SelectField as StudioSelect } from '@/components/ui/select-field';
import { SHOP_SCREEN_COPY as screenCopy } from '@/lib/pharmacy/plain-language';
import type { Metadata } from 'next';
import {
  PHARMACY_COPY as copy,
  cashVarianceLabel,
  formatShopPeriod,
  formatShopTime,
} from '@/lib/pharmacy/plain-language';
import { TRPCError } from '@trpc/server';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Suspense } from 'react';
import { z } from 'zod';

import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { Stat } from '@/components/ui/stat';
import { StatusPill } from '@/components/ui/status-pill';
import { can, subjectFromSession } from '@/lib/abac';
import { isModuleGranted } from '@/lib/module-catalog';
import { formatMinor } from '@/lib/pharmacy/counter-receipt';
import { pharmacyReportKpiFlags } from '@/lib/pharmacy/report-kpi-flags';
import {
  pharmacyBranchDayEndsField,
  pharmacyBranchDaysDiffer,
  pharmacyBusinessDay,
  pharmacyBusinessDayRange,
  sharedPharmacyDayEnd,
} from '@/lib/pharmacy/business-day';
import {
  workspaceInstantFromInput,
  workspaceMinuteInput,
  workspaceTimezone,
  workspaceZoneLabel,
} from '@/lib/timezone';
import {
  pharmacyReportAccessDetail,
  pharmacyReportsRouter,
} from '@/server/routers/pharmacy-reports';
import { NoAccessCard } from '@/components/pharmacy/no-access-card';
import { pharmacySalesRouter } from '@/server/routers/pharmacy-sales';
import { createTRPCContext } from '@/server/trpc';
import { anomalyRateDisplay, formatAnomalyFact } from './anomaly-fact';
import { DailyWorkPack, DailyWorkPackLoading } from './daily-work-pack';
import { ReportDetails } from '@/components/pharmacy/report-details';
import { LostSalesRecovery } from './lost-sales-recovery';
import { CategoryGrowth } from './category-growth';
import { PROJECTION_MONTHS, WinBackPreviewView } from './win-back-preview';
import { MarketingSummary } from './marketing-summary';
import { ObservedDemand } from './observed-demand';
import { plainReportPermission, plainReportSource } from '@/lib/pharmacy/report-labels';
import { StaffingSuggestions } from './staffing-suggestions';
import { expiryAdviceTotals } from '@/lib/pharmacy/report-csv';
import { ReportExportLink } from './report-export-link';
import { ReportCsvButton } from './report-csv-button';
import { VisualReportHeader } from './visual-report-header';
import { VisualReports } from './visual-reports';
import { ReportStockFilters } from './report-stock-filters';
import { ReportPrintButton } from './report-print-button';
import { DEFAULT_STAFFING_CONFIG } from '@/lib/pharmacy/staffing-suggestions';
import { BATCH_NOT_RECORDED } from '@/lib/pharmacy/unrecorded-batch';

export const metadata: Metadata = { title: screenCopy.reports.pharmacyReports };

type SearchParams = Promise<
  Partial<
    Record<
      | 'view'
      | 'branch'
      | 'from'
      | 'to'
      | 'section'
      | 'page'
      | 'projectionMonths'
      | 'supplier'
      | 'ingredient'
      | 'batch'
      | 'digest'
      | 'anomaly'
      | 'advisor'
      | 'authentication'
      | 'staffCapacity'
      | 'staffMinimum',
      string | string[] | undefined
    >
  >
>;
const value = (input: string | string[] | undefined) =>
  typeof input === 'string' ? input : undefined;
const validDate = (input: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input)) return false;
  const parsed = new Date(`${input}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === input;
};
// Module-scoped helper stays on the server; actions capture only the query string.
function reportActionRedirect(
  query: string,
  kind: 'anomaly' | 'advisor',
  state: 'saved' | 'error'
) {
  const copy = new URLSearchParams(query);
  copy.set(kind, state);
  return `/pharmacy/reports?${copy.toString()}`;
}
/** Stock filters belong to operations. Adding them to visual reports would switch views. */
function scopedDrillThrough(path: string, filters: URLSearchParams) {
  const url = new URL(path, 'https://reports.invalid');
  const operations = url.pathname === '/pharmacy/reports/operations';
  const period = ['branch', 'from', 'to'];
  const names = operations
    ? [...period, 'supplier', 'ingredient', 'batch']
    : url.pathname === '/pharmacy/reports'
      ? period
      : ['branch'];
  for (const name of names) {
    const value = filters.get(name);
    if (value || (operations && name === 'branch' && value === ''))
      url.searchParams.set(name, value);
  }
  return `${url.pathname}${url.search}`;
}

const anomalyScopeLabels: Readonly<Record<string, string>> = {
  userId: 'Staff ID',
  medicineId: 'Medicine ID',
  batchId: 'Batch ID',
  supplierId: 'Supplier ID',
  packLevelId: 'Pack level ID',
};

function formatAnomalyScope(
  scope: Record<string, string>,
  branchId: string,
  branchNames: ReadonlyMap<string, string>
) {
  // Only name a branch when the recorded scope agrees with the signal and the reader can see it.
  const branchName = scope.branchId === branchId ? branchNames.get(branchId)?.trim() : undefined;
  const rawUserId = scope.userId;
  const userId = typeof rawUserId === 'string' && rawUserId.trim() ? rawUserId : undefined;
  const parts = [branchName ? `Branch: ${branchName}` : 'Branch unavailable'];
  for (const [key, item] of Object.entries(scope)) {
    if (key === 'branchId') continue;
    if (key === 'userId' && !userId) continue;
    const label = Object.hasOwn(anomalyScopeLabels, key) ? anomalyScopeLabels[key] : key;
    parts.push(`${label}: ${item}`);
  }
  return { text: parts.join(' · '), userId };
}

function ReportNotice({ title, detail }: { title: string; detail: string }) {
  return (
    <SectionCard title={title}>
      <p className="text-sm text-text-muted">{detail}</p>
    </SectionCard>
  );
}

export default async function PharmacyReportsPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const query = await searchParams;
  const ctx = await createTRPCContext();
  // DEV-35: settle the access lock before any report read, so a member without
  // the operational reports permission sees it at once rather than after the
  // branch and catalog loads. The procedures below stay the authority.
  const user = ctx.session?.user;
  // The same answer the menu and the report procedures give: the operational reports permission
  // itself, or a Manager's reports for the branches they are assigned to.
  const reportAccess = user?.id ? await pharmacyReportAccessDetail(ctx) : null;
  const reportsDenied =
    reportAccess !== null && reportAccess.branches !== 'ALL' && reportAccess.branches.length === 0;
  const lockedDetail = !user?.id ? 'Sign in again to access pharmacy reports.' : null;
  if (lockedDetail || reportsDenied) {
    return (
      <div className="min-w-0 space-y-6">
        <PageHeader
          eyebrow={screenCopy.reports.pharmacyOperations}
          heading={screenCopy.reports.reports}
          description={copy.reportsDescription}
        />
        {lockedDetail ? (
          <ReportNotice title={screenCopy.reports.reportsUnavailable} detail={lockedDetail} />
        ) : (
          <NoAccessCard what="Reports" />
        )}
      </div>
    );
  }
  const caller = pharmacyReportsRouter.createCaller(ctx);
  let branchResult: Awaited<ReturnType<typeof caller.branches>>;
  let catalog: Awaited<ReturnType<typeof caller.catalog>>;
  try {
    [branchResult, catalog] = await Promise.all([caller.branches(), caller.catalog()]);
  } catch (error) {
    let detail =
      'Reports could not be loaded. Try again, or contact your workspace administrator if the problem continues.';
    let denied = false;
    if (error instanceof TRPCError) {
      if (error.code === 'UNAUTHORIZED') {
        detail = 'Sign in again to access pharmacy reports.';
      } else if (error.code === 'FORBIDDEN') {
        const moduleName =
          ctx.entitlements.modules.find((module) => module.key === 'pharmacy-reports')?.name ??
          'pharmacy-reports';
        if (error.message === 'You do not have permission for this action.') {
          denied = true;
        } else if (
          !isModuleGranted('pharmacy-reports', ctx.entitlements.enabledModules) &&
          (error.message === 'Pharmacy reports are not licensed.' ||
            error.message === `The ${moduleName} module is not enabled for this organization.`)
        ) {
          detail =
            'The Pharmacy Reports module is not enabled for this workspace. Ask your workspace administrator to enable it.';
        }
      }
    }
    return (
      <div className="min-w-0 space-y-6">
        <PageHeader
          eyebrow={screenCopy.reports.pharmacyOperations}
          heading={screenCopy.reports.reports}
          description={copy.reportsDescription}
        />
        {denied ? (
          <NoAccessCard what="Reports" />
        ) : (
          <ReportNotice title={screenCopy.reports.reportsUnavailable} detail={detail} />
        )}
      </div>
    );
  }
  // Reuse the authenticated tenant context; report rows do not prove historical currency.
  const organizationCurrency =
    ctx.organization?.id === ctx.entitlements.organizationId ? ctx.organization?.currency : null;
  const currency =
    organizationCurrency && /^[A-Z]{3}$/.test(organizationCurrency) ? organizationCurrency : null;
  const money = (minor: number | null) => {
    if (minor == null || !Number.isSafeInteger(minor)) return '—';
    const amount = formatMinor(minor).replace(/\B(?=(\d{3})+\.)/g, ',');
    return currency ? `${currency} ${amount}` : `${amount} (currency unknown)`;
  };
  // The owner's business day: the workspace zone, not UTC (00:00–04:59 PKT is still "today").
  const timeZone = workspaceTimezone(ctx.organization?.timezone);
  const branch =
    value(query.branch) ??
    (query.branch === undefined && branchResult.branches.length === 1
      ? branchResult.branches[0]?.id
      : undefined);
  // DEV-958A: the default dates are the chosen branch's business days (the branches' shared
  // days when none is chosen, else the organisation's calendar days); every report itself
  // reads each branch on its own business days.
  const sharedDayEnd = sharedPharmacyDayEnd(
    branchResult.branches
      .filter((item) => !branch || item.id === branch)
      .map((item) => item.businessDayEndsAtHistory)
  );
  const clock = { timeZone, dayEnd: sharedDayEnd.dayEnd };
  const loadedAt = new Date();
  const today = pharmacyBusinessDay(clock, loadedAt);
  const selectedReport = value(query.section);
  const visual =
    query.view !== 'operations' &&
    (!selectedReport || ['sales', 'returns', 'profit'].includes(selectedReport)) &&
    ![
      'supplier',
      'ingredient',
      'batch',
      'digest',
      'anomaly',
      'advisor',
      'authentication',
      'staffCapacity',
      'staffMinimum',
    ].some((key) => key in query);
  if (visual && !selectedReport && !catalog.permissions.financial) {
    redirect(operationalReportsHref(query));
  }
  if (visual) {
    const initialPeriod =
      query.from || query.to
        ? { from: value(query.from) ?? today, to: value(query.to) ?? today }
        : undefined;
    const invalidBranch =
      Array.isArray(query.branch) ||
      (branch && !branchResult.branches.some((item) => item.id === branch));
    const unavailable =
      !catalog.permissions.financial || !branchResult.branches.length || invalidBranch;
    return (
      <div className="min-w-0 space-y-6">
        {unavailable && <VisualReportHeader href={operationalReportsHref(query)} />}
        {!catalog.permissions.financial ? (
          <ReportNotice
            title="Financial reports unavailable"
            detail="Sales, refund and profit figures require financial report access. You can still open your operational reports."
          />
        ) : !branchResult.branches.length ? (
          <ReportNotice
            title="No branches available"
            detail="Reports appear when an active branch is available to you."
          />
        ) : invalidBranch ? (
          <ReportNotice
            title="Branch unavailable"
            detail="Choose an available branch from Reports."
          />
        ) : (
          <VisualReports
            key={JSON.stringify([branch, initialPeriod, selectedReport])}
            access={{
              ...catalog.visualModules,
              'Imported history': Boolean(
                process.env.PHARMACY_IMPORTED_TRADE_FILE &&
                ctx.organization?.id &&
                process.env.PHARMACY_IMPORTED_TRADE_ORGANIZATION_ID === ctx.organization.id &&
                branchResult.branches.some(
                  (b) => b.id === process.env.PHARMACY_IMPORTED_TRADE_BRANCH_ID
                )
              ),
            }}
            branches={branchResult.branches.map(({ id, name, businessDayEndsAtHistory }) => ({
              id,
              name,
              today: pharmacyBusinessDay({ timeZone, dayEnd: businessDayEndsAtHistory }, loadedAt),
            }))}
            initialBranch={branch}
            initialPeriod={initialPeriod}
            currency={currency}
            today={today}
            initialReport={
              selectedReport === 'profit'
                ? 'Profit'
                : selectedReport === 'returns'
                  ? 'Returns'
                  : 'Sales'
            }
          />
        )}
      </div>
    );
  }
  const fromDate = new Date(`${today}T00:00:00.000Z`);
  fromDate.setUTCDate(fromDate.getUTCDate() - 6);
  const from = value(query.from) ?? fromDate.toISOString().slice(0, 10);
  const to = value(query.to) ?? today;
  const invalidRange = !validDate(from) || !validDate(to) || from > to;
  const section = value(query.section);
  const growthScope = new URLSearchParams({ ...(branch ? { branch } : {}), from, to });
  if (section === 'category-growth') {
    const permitted = catalog.permissions.owner && catalog.permissions.financial;
    const validScope =
      !invalidRange &&
      (Date.parse(to) - Date.parse(from)) / 86_400_000 < 90 &&
      ![query.branch, query.from, query.to].some(Array.isArray);
    // The dashboard selector distinguishes whole-business access from assigned branches.
    const available = permitted && validScope ? await caller.branches({ dashboard: true }) : null;
    const selected = available?.branches.find((item) => item.id === branch);
    const rows = selected
      ? await caller.categoryGrowth({ branchId: selected.id, from, to, configuration: [] })
      : null;
    return (
      <CategoryGrowth
        report={rows?.find((row) => row.branchId === selected?.id)}
        branchName={selected?.name}
        choices={available?.branches ?? []}
        from={from}
        to={to}
        money={money}
        backHref={`/pharmacy/reports?${growthScope}`}
        notice={
          !permitted
            ? 'Category Growth is unavailable with your report permissions.'
            : 'Choose an available branch and a valid period in Reports.'
        }
      />
    );
  }
  if (section === 'win-back-preview') {
    const permitted = catalog.permissions.owner && catalog.permissions.financial;
    const projectionMonths = PROJECTION_MONTHS.find(
      (months) => String(months) === query.projectionMonths
    );
    const invalidProjection =
      query.projectionMonths !== undefined && projectionMonths === undefined;
    const validScope = ![query.branch, query.page].some(Array.isArray);
    const available = permitted && validScope ? await caller.branches({ dashboard: true }) : null;
    const selected = available?.branches.find((item) => item.id === branch);
    const pageNumber = Number(value(query.page) ?? 1);
    const preview =
      selected && !invalidProjection
        ? await caller.winBackPreview({
            branchId: selected.id,
            page:
              Number.isInteger(pageNumber) && pageNumber >= 1 && pageNumber <= 100_000
                ? pageNumber
                : 1,
            ...(projectionMonths !== undefined ? { projectionMonths } : {}),
          })
        : null;
    const scope = (id: string, page = 1, months: number | undefined = projectionMonths) => {
      const params = new URLSearchParams({ branch: id, from, to, section: 'win-back-preview' });
      if (page > 1) params.set('page', String(page));
      if (months !== undefined) params.set('projectionMonths', String(months));
      return `/pharmacy/reports?${params}`;
    };
    return (
      <WinBackPreviewView
        preview={preview ?? undefined}
        branchName={selected?.name}
        choices={available?.branches ?? []}
        money={money}
        backHref={`/pharmacy/reports?${growthScope}`}
        pageHref={(next, months) => scope(selected?.id ?? '', next, months)}
        choiceHref={(id) => scope(id)}
        notice={
          !permitted
            ? 'The win-back preview is unavailable with your report permissions.'
            : invalidProjection && available
              ? 'Invalid projection period. Choose a branch to use the default projection.'
              : 'Choose an available branch to preview.'
        }
      />
    );
  }
  const supplier = value(query.supplier);
  let suppliers: Awaited<ReturnType<typeof caller.suppliers>> | null = null;
  try {
    suppliers = await caller.suppliers();
  } catch {
    // Keep the selected filter when supplier names cannot be loaded.
  }
  const ingredient = value(query.ingredient);
  const batch = value(query.batch);
  let result: Awaited<ReturnType<typeof caller.commandCentre>> | null = null;
  let digest: Awaited<ReturnType<typeof caller.digestOverview>> | null = null;
  let anomalies: Awaited<ReturnType<typeof caller.anomalySignals>> | null = null;
  let expiryAdvice: Awaited<ReturnType<typeof caller.expiryAdvice>> | null = null;
  let expiryAdviceError = false;
  let authenticationFlags: Awaited<ReturnType<typeof caller.packAuthenticationFlags>> = null;
  // Pack scans record no supplier, so the reader returns null instead of unfiltered flags.
  let authenticationNotFilterable = false;
  let reportError = false;
  let marketing: Awaited<ReturnType<typeof caller.marketing>> | null = null;
  let lostSales: Awaited<ReturnType<typeof caller.lostSalesRecovery>> | null = null;
  let demand: Awaited<
    ReturnType<ReturnType<typeof pharmacySalesRouter.createCaller>['demandAggregate']>
  > | null = null;
  let demandError = false;
  const reportFilters = {
    ...(branch ? { branchId: branch } : {}),
    ...(supplier ? { supplierId: supplier } : {}),
    ...(ingredient ? { ingredientId: ingredient } : {}),
    ...(batch ? { batchId: batch } : {}),
    from,
    to,
  };
  if (!invalidRange && branchResult.branches.length > 0) {
    const [
      reportResult,
      digestResult,
      anomalyResult,
      expiryResult,
      authenticationResult,
      marketingResult,
      lostSalesResult,
    ] = await Promise.allSettled([
      caller.commandCentre(reportFilters),
      caller.digestOverview(),
      caller.anomalySignals(reportFilters),
      caller.expiryAdvice(reportFilters),
      caller.packAuthenticationFlags(reportFilters),
      Promise.resolve().then(() =>
        caller.marketing({ ...(branch ? { branchId: branch } : {}), from, to })
      ),
      Promise.resolve().then(() =>
        catalog.permissions.financial
          ? caller.lostSalesRecovery({ ...(branch ? { branchId: branch } : {}), from, to })
          : null
      ),
    ]);
    if (marketingResult.status === 'fulfilled') marketing = marketingResult.value;
    if (lostSalesResult.status === 'fulfilled') lostSales = lostSalesResult.value;
    if (reportResult.status === 'fulfilled') result = reportResult.value;
    else reportError = true;
    if (digestResult.status === 'fulfilled') digest = digestResult.value;
    if (anomalyResult.status === 'fulfilled') anomalies = anomalyResult.value;
    if (expiryResult.status === 'fulfilled') expiryAdvice = expiryResult.value;
    else {
      expiryAdviceError = !(
        expiryResult.reason instanceof TRPCError &&
        ['FORBIDDEN', 'UNAUTHORIZED'].includes(expiryResult.reason.code)
      );
      if (expiryAdviceError) {
        console.error('[pharmacy-reports] Expiry advice failed', expiryResult.reason);
      }
    }
    if (authenticationResult.status === 'fulfilled') {
      authenticationFlags = authenticationResult.value;
      authenticationNotFilterable = authenticationResult.value === null;
    }
  }
  const demandScopeValid =
    !invalidRange &&
    ![query.branch, query.from, query.to].some(Array.isArray) &&
    (Date.parse(to) - Date.parse(from)) / 86_400_000 < 90;
  // DEV-845: observed demand is a manager or owner report. Hide the section for
  // anyone else rather than showing them the procedure's refusal as an error.
  let demandVisible =
    !!user &&
    (await can(subjectFromSession(user), 'pharmacy:manage', undefined, {
      db: ctx.db,
      source: 'TRPC',
      ip: ctx.requestMeta.ip,
    }));
  if (
    demandVisible &&
    demandScopeValid &&
    branch &&
    branchResult.branches.some((item) => item.id === branch)
  ) {
    try {
      // Event timestamps: bound the selected business dates on the workspace clock.
      demand = await pharmacySalesRouter.createCaller(ctx).demandAggregate({
        branchId: branch,
        ...pharmacyBusinessDayRange(from, to, clock),
      });
    } catch (error) {
      // A counter DENY or a branch outside the manager's assignment is a refusal, not a failure.
      if (error instanceof TRPCError && ['FORBIDDEN', 'UNAUTHORIZED'].includes(error.code))
        demandVisible = false;
      else demandError = true;
    }
  }
  // DEV-14: owner-adjustable assumptions; the server validates the bounds again.
  const staffingNumber = (input: string | undefined, fallback: number) =>
    input !== undefined && /^\d{1,3}$/.test(input) ? Number(input) : fallback;
  const receiptsPerStaffHour = staffingNumber(
    value(query.staffCapacity),
    DEFAULT_STAFFING_CONFIG.receiptsPerStaffHour
  );
  const minimumStaff = staffingNumber(
    value(query.staffMinimum),
    DEFAULT_STAFFING_CONFIG.minimumStaff
  );
  let staffing: Awaited<ReturnType<typeof caller.staffingSuggestions>> | null = null;
  let staffingError = false;
  if (demandScopeValid && branch && branchResult.branches.some((item) => item.id === branch)) {
    try {
      staffing = await caller.staffingSuggestions({
        branchId: branch,
        from,
        to,
        receiptsPerStaffHour,
        minimumStaff,
      });
    } catch {
      staffingError = true;
    }
  }
  const branchNames = new Map(branchResult.branches.map(({ id, name }) => [id, name]));
  const digestMessage = value(query.digest);
  const anomalyMessage = value(query.anomaly);
  const advisorMessage = value(query.advisor);
  const authenticationMessage = value(query.authentication);
  const returnQuery = new URLSearchParams(
    Object.entries({ branch, supplier, ingredient, batch, from, to }).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string'
    )
  );
  const followUpQuery = new URLSearchParams(returnQuery);
  for (const filter of ['supplier', 'ingredient', 'batch']) followUpQuery.delete(filter);
  const workPackScopeValid =
    !invalidRange &&
    ![query.branch, query.from, query.to].some(Array.isArray) &&
    branchResult.branches.length > 0 &&
    (!branch || branchResult.branches.some((item) => item.id === branch));
  const returnQueryString = returnQuery.toString();

  async function saveDigestSetting(data: FormData) {
    'use server';
    try {
      const actionCtx = await createTRPCContext();
      const actionCaller = pharmacyReportsRouter.createCaller(actionCtx);
      await actionCaller.updateDigestSetting({
        branchId: String(data.get('branchId') ?? ''),
        enabled: data.get('enabled') === 'true',
        time: String(data.get('time') ?? ''),
      });
    } catch {
      redirect('/pharmacy/reports?digest=error');
    }
    redirect('/pharmacy/reports?digest=saved');
  }
  async function refreshAnomalies() {
    'use server';
    let failed = false;
    try {
      const actionCtx = await createTRPCContext();
      await pharmacyReportsRouter.createCaller(actionCtx).refreshAnomalies(reportFilters);
    } catch {
      failed = true;
    }
    redirect(reportActionRedirect(returnQueryString, 'anomaly', failed ? 'error' : 'saved'));
  }
  async function proposeReturn(data: FormData) {
    'use server';
    let failed = false;
    try {
      const actionCtx = await createTRPCContext();
      await pharmacyReportsRouter.createCaller(actionCtx).proposeExpiryReturn({
        branchId: String(data.get('branchId') ?? ''),
        lotId: String(data.get('lotId') ?? ''),
      });
    } catch {
      failed = true;
    }
    redirect(reportActionRedirect(returnQueryString, 'advisor', failed ? 'error' : 'saved'));
  }
  async function acknowledgeAnomaly(data: FormData) {
    'use server';
    let failed = false;
    try {
      const actionCtx = await createTRPCContext();
      await pharmacyReportsRouter.createCaller(actionCtx).acknowledgeAnomaly({
        branchId: String(data.get('branchId') ?? ''),
        signalId: String(data.get('signalId') ?? ''),
        reason: String(data.get('reason') ?? ''),
      });
    } catch {
      failed = true;
    }
    redirect(reportActionRedirect(returnQueryString, 'anomaly', failed ? 'error' : 'saved'));
  }
  async function snoozeAnomaly(data: FormData) {
    'use server';
    let failed = false;
    try {
      const actionCtx = await createTRPCContext();
      const rawUntil = String(data.get('snoozedUntil') ?? '');
      const zone = actionCtx.organization?.timezone;
      const snoozedUntil = z.iso
        .datetime({ offset: true })
        .parse(workspaceInstantFromInput(rawUntil, zone));
      // Explicit instants pass through unchanged. A local minute skipped by the clock cannot round-trip.
      if (
        snoozedUntil !== rawUntil &&
        workspaceMinuteInput(snoozedUntil, zone) !== rawUntil.slice(0, 16)
      ) {
        throw new Error('Invalid local snooze time.');
      }
      await pharmacyReportsRouter.createCaller(actionCtx).snoozeAnomaly({
        branchId: String(data.get('branchId') ?? ''),
        signalId: String(data.get('signalId') ?? ''),
        reason: String(data.get('reason') ?? ''),
        snoozedUntil,
      });
    } catch {
      failed = true;
    }
    redirect(reportActionRedirect(returnQueryString, 'anomaly', failed ? 'error' : 'saved'));
  }
  async function acknowledgeAuthenticationFlag(data: FormData) {
    'use server';
    let failed = false;
    try {
      const actionCtx = await createTRPCContext();
      await pharmacyReportsRouter.createCaller(actionCtx).acknowledgePackAuthenticationFlag({
        branchId: String(data.get('branchId') ?? ''),
        signalId: String(data.get('scanId') ?? ''),
        reason: String(data.get('reason') ?? ''),
      });
    } catch {
      failed = true;
    }
    const copy = new URLSearchParams(returnQueryString);
    copy.set('authentication', failed ? 'error' : 'saved');
    redirect(`/pharmacy/reports?${copy.toString()}`);
  }
  const canExport = reportAccess?.granted && catalog.permissions.financial;
  const exportFilters = { branch, from, to, supplier, ingredient, batch };
  const expiryTotals = expiryAdvice?.length ? expiryAdviceTotals(expiryAdvice) : null;
  const metrics = result?.metrics;
  // DEV-733: abnormal refund ratio / cash variance get an amber review flag (label + text, not
  // colour alone); a variance with no final close is shown as unavailable, never as 0.00.
  const cashRefunds = result?.metricScopes?.cashRefunds;
  const kpiFlags = cashRefunds?.flags ?? (metrics ? pharmacyReportKpiFlags(metrics) : {});
  const varianceNotComputed =
    cashRefunds?.available !== false &&
    metrics != null &&
    metrics.salesMinor != null &&
    metrics.cashVarianceMinor == null;
  const cards: Array<{
    label: string;
    figure: string | number;
    flag?: { detail: string };
    note?: string;
    coverage?: string;
    short?: boolean;
  }> = metrics
    ? [
        { label: screenCopy.reports.sales, figure: money(metrics.salesMinor) },
        { label: screenCopy.reports.grossMargin, figure: money(metrics.marginMinor) },
        { label: screenCopy.reports.cash, figure: money(metrics.cashMinor) },
        {
          label: screenCopy.reports.cashVariance,
          figure: cashVarianceLabel(metrics.cashVarianceMinor, currency),
          short: metrics.cashVarianceMinor != null && metrics.cashVarianceMinor < 0,
          flag: kpiFlags.cashVarianceMinor,
          coverage: cashRefunds?.coverage,
          note: varianceNotComputed ? copy.owner.noClose : undefined,
        },
        {
          label: screenCopy.reports.refunds,
          figure: money(metrics.refundsMinor),
          flag: kpiFlags.refundsMinor,
          coverage: cashRefunds?.coverage,
        },
        // DEV-729: null means stock signals were never worked out for this scope, not zero.
        {
          label: screenCopy.reports.stockAlerts,
          figure: metrics.openStockSignals ?? 'Not calculated yet',
        },
        {
          label: screenCopy.reports.recommendedOrders,
          figure: metrics.recommendedOrders ?? 'Not calculated yet',
        },
        { label: screenCopy.reports.expiringIn30Days, figure: money(metrics.expiryValueMinor30) },
        { label: screenCopy.reports.expiringIn90Days, figure: money(metrics.expiryValueMinor90) },
      ]
    : [];
  return (
    <div className="min-w-0 space-y-6" data-report-print>
      <PageHeader
        eyebrow={screenCopy.reports.pharmacyOperations}
        heading={screenCopy.reports.reports}
        description={copy.reportsDescription}
        actions={
          // The sub-reports are the page's secondary actions, so they sit in the
          // header's action slot as Studio controls rather than as bare links.
          <nav aria-label={screenCopy.reports.subReports} className="flex flex-wrap gap-2">
            {result ? <ReportPrintButton /> : null}
            <Link
              href={`/pharmacy/reports/replenishment${branch ? `?${new URLSearchParams({ branch })}` : ''}`}
              className={buttonVariants({ variant: 'outline', size: 'lg' })}
            >
              {screenCopy.reports.replenishment}
            </Link>
            <Link
              href={`/pharmacy/reports/repeat-purchasing${branch ? `?${new URLSearchParams({ branch })}` : ''}`}
              className={buttonVariants({ variant: 'outline', size: 'lg' })}
            >
              {screenCopy.reports.repeatPurchasing}
            </Link>
            {catalog.permissions.financial ? (
              <Link
                href={`/pharmacy/reports/supplier-credit-follow-up?${followUpQuery}`}
                prefetch={false}
                className={buttonVariants({ variant: 'outline', size: 'lg' })}
              >
                {screenCopy.reports.supplierCreditFollowUp}
              </Link>
            ) : null}
            {catalog.permissions.owner && catalog.permissions.financial ? (
              <Link
                href={`/pharmacy/reports?${growthScope}&section=category-growth`}
                prefetch={false}
                className={buttonVariants({ variant: 'outline', size: 'lg' })}
              >
                Category Growth
              </Link>
            ) : null}
            {catalog.permissions.owner && catalog.permissions.financial ? (
              <Link
                href={`/pharmacy/reports?${growthScope}&section=win-back-preview`}
                prefetch={false}
                className={buttonVariants({ variant: 'outline', size: 'lg' })}
              >
                Win-back preview
              </Link>
            ) : null}
            {catalog.permissions.financial ? (
              <Link
                href={`/pharmacy/reports/branch-comparison?${new URLSearchParams({ from, to })}`}
                className={buttonVariants({ variant: 'outline', size: 'lg' })}
              >
                {screenCopy.reports.compareBranches}
              </Link>
            ) : null}
          </nav>
        }
      />
      <SectionCard
        eyebrow={screenCopy.reports.reports}
        title={screenCopy.reports.reportFilters}
        titleLevel={2}
      >
        <form data-report-filters className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" method="get">
          <ReportStockFilters
            key={JSON.stringify([branch, ingredient, batch])}
            branches={branchResult.branches.map(({ id, name }) => ({ id, name }))}
            branch={branch}
            ingredient={ingredient}
            batch={batch}
          >
            <div className="text-sm text-text-body">
              <label htmlFor="report-supplier" className="block">
                {screenCopy.reports.supplier}
              </label>
              <StudioSelect
                id="report-supplier"
                className="mt-1 min-h-11 w-full rounded-md border border-input bg-surface-raised px-2.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                defaultValue={supplier ?? ''}
                name="supplier"
                aria-describedby={suppliers === null ? 'supplier-load-error' : undefined}
              >
                <option value="">{screenCopy.reports.allSuppliers}</option>
                {supplier && !suppliers?.some((item) => item.id === supplier) ? (
                  <option value={supplier}>{screenCopy.reports.selectedSupplierUnavailable}</option>
                ) : null}
                {suppliers?.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </StudioSelect>
              {suppliers === null ? (
                <span id="supplier-load-error" className="block text-sm text-text-muted">
                  {screenCopy.reports.supplierNamesCouldNotLoadApplyFiltersAgain}
                </span>
              ) : null}
            </div>
          </ReportStockFilters>
          <label className="text-sm text-text-body">
            {screenCopy.reports.from}
            <Input
              className="mt-1 min-h-11"
              defaultValue={from}
              name="from"
              type="date"
              required
              aria-invalid={invalidRange}
              aria-describedby={invalidRange ? 'report-date-error' : undefined}
            />
          </label>
          <label className="text-sm text-text-body">
            {screenCopy.reports.to}
            <Input
              className="mt-1 min-h-11"
              defaultValue={to}
              name="to"
              type="date"
              required
              aria-invalid={invalidRange}
              aria-describedby={invalidRange ? 'report-date-error' : undefined}
            />
          </label>
          <Button className="min-h-11 self-end" type="submit">
            {screenCopy.reports.applyFilters}
          </Button>
        </form>
        {!invalidRange &&
        pharmacyBranchDaysDiffer(
          from,
          to,
          branchResult.branches
            .filter((item) => !branch || item.id === branch)
            .map((item) => item.id),
          {
            timeZone,
            ...pharmacyBranchDayEndsField(
              branchResult.branches.map((item) => ({
                id: item.id,
                dayEnd: item.businessDayEndsAtHistory,
              }))
            ),
          }
        ) ? (
          <p className="mt-4 text-sm text-text-muted" role="note">
            These branches end their days at different hours: each day here adds up each
            branch&apos;s own business day.
          </p>
        ) : null}
      </SectionCard>
      {result ? (
        <SectionCard
          actions={
            canExport ? (
              <ReportExportLink
                report="period-summary"
                table="selected period summary"
                {...exportFilters}
              />
            ) : (
              <ReportCsvButton
                rows={cards.map((card) => ({
                  label: card.coverage ? `${card.label} · ${card.coverage}` : card.label,
                  figure: String(card.figure),
                }))}
                context={{
                  Branch: branch
                    ? (branchResult.branches.find((item) => item.id === branch)?.name ?? branch)
                    : 'All available branches',
                  From: from,
                  To: to,
                  Supplier: supplier
                    ? (suppliers?.find((item) => item.id === supplier)?.name ?? supplier)
                    : 'All suppliers',
                  'Ingredient ID': ingredient ?? 'All ingredients',
                  'Batch ID': batch ?? 'All batches',
                }}
                filename={`pharmacy-report-${from}-to-${to}${
                  supplier || ingredient || batch ? '-filtered' : ''
                }.csv`}
              />
            )
          }
          eyebrow={screenCopy.reports.ownerCommandCentre}
          title={screenCopy.reports.selectedPeriodAtAGlance}
          titleLevel={2}
        >
          <p className="mb-2 text-sm text-text-muted">
            {formatShopPeriod(from, to)} ·{' '}
            {branch
              ? (branchResult.branches.find((item) => item.id === branch)?.name ??
                copy.selectedBranch)
              : copy.allBranches}
          </p>
          <p className="mb-4 text-sm text-text-muted">{copy.owner.currentStock}</p>
          <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-4">
            {cards.map(({ label, figure, flag, note, coverage, short }) => (
              <Stat
                key={label}
                label={label}
                value={figure}
                className="min-w-0"
                valueClassName={
                  short
                    ? 'break-words text-destructive'
                    : flag
                      ? 'break-words text-warning'
                      : 'break-words'
                }
                data-flagged={flag ? 'true' : undefined}
                sub={
                  <span className="flex flex-col gap-1">
                    {coverage ? <span>{coverage}</span> : null}
                    {flag ? (
                      <>
                        <StatusPill status="Review" tone="warning" />
                        <span className="text-warning">{flag.detail}</span>
                      </>
                    ) : null}
                    {note ? <span>{note}</span> : null}
                  </span>
                }
              />
            ))}
          </div>
          <div className="mt-6">
            <Stat
              label={screenCopy.reports.organizationWideSafetyQueue}
              value={metrics?.safetyQueue ?? '—'}
              sub={screenCopy.reports.allBranchesLatestRecords}
            />
            <details className="text-sm text-text-muted">
              <summary className="min-h-11 cursor-pointer py-3 focus-visible:outline-2 focus-visible:outline-ring">
                {copy.details}
              </summary>
              <p className="mt-2 text-sm text-text-muted">
                {screenCopy.reports.theSelectedBranchDoesNotApplyToThis}
              </p>
            </details>
          </div>
          <details className="mt-4 text-sm text-text-muted">
            <summary className="min-h-11 cursor-pointer py-3 font-medium focus-visible:outline-2 focus-visible:outline-ring">
              {copy.calculation}
            </summary>
            <p className="mb-4 text-sm text-text-muted">
              {screenCopy.reports.reportPeriod}
              {from}
              {screenCopy.reports.to2}
              {to}
              {screenCopy.reports.inclusiveBusinessDatesBranchScope}{' '}
              {branch
                ? (branchResult.branches.find((item) => item.id === branch)?.name ??
                  copy.selectedBranch)
                : 'All available branches'}
              .{' '}
              {currency
                ? `Currency basis: current organization setting (${currency}); historical transaction currency is not verified.`
                : 'Currency unknown: an authoritative currency for this organization is unavailable; historical transaction currency is not verified.'}{' '}
              {screenCopy.reports.amountsUseThePharmacyMinorUnitScaleShown}
              {workspaceZoneLabel(timeZone)}
              {screenCopy.reports.financeAposSMarginComparisonSplitsDaysTheSameWay}
            </p>
          </details>
        </SectionCard>
      ) : null}
      <MarketingSummary
        report={marketing}
        money={money}
        branch={branch}
        financial={catalog.permissions.financial}
      />
      <LostSalesRecovery
        report={lostSales}
        money={money}
        financial={catalog.permissions.financial}
      />
      {demandVisible ? (
        <ObservedDemand
          timeZone={timeZone}
          report={demand}
          failed={demandError}
          selected={!!branch}
          financial={catalog.permissions.financial}
        />
      ) : null}
      <StaffingSuggestions
        timeZone={timeZone}
        report={staffing}
        failed={staffingError}
        selected={!!branch}
        carry={Object.fromEntries(
          Object.entries({ branch, from, to }).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string'
          )
        )}
        receiptsPerStaffHour={receiptsPerStaffHour}
        minimumStaff={minimumStaff}
      />
      {workPackScopeValid ? (
        <Suspense key={returnQuery.toString()} fallback={<DailyWorkPackLoading />}>
          <DailyWorkPack
            read={caller.dailyWorkPack}
            timeZone={timeZone}
            filters={{ ...(branch ? { branchId: branch } : {}), from, to }}
            branches={branchResult.branches}
            refreshFields={Object.fromEntries(returnQuery)}
          />
        </Suspense>
      ) : (
        <ReportNotice
          title={screenCopy.reports.dailyWorkPackUnavailable}
          detail={screenCopy.reports.selectAnAvailableBranchScopeAndAValid}
        />
      )}
      {invalidRange ? (
        <p id="report-date-error" role="alert" className="text-sm text-destructive">
          {screenCopy.reports.enterValidDatesWithFromOnOrBefore}
        </p>
      ) : reportError ? (
        <ReportNotice
          title={screenCopy.reports.reportCouldNotLoad}
          detail={screenCopy.reports.checkTheDateRangeAndBranchScopeThen}
        />
      ) : result ? (
        <>
          <p className="text-sm text-text-muted">
            {screenCopy.reports.updated}
            {formatShopTime(result.freshness.asOf, workspaceTimezone(timeZone))}
          </p>
          <details className="text-sm text-text-muted">
            <summary className="min-h-11 cursor-pointer py-3 focus-visible:outline-2 focus-visible:outline-ring">
              {copy.details}
            </summary>
            <p>{plainReportSource(result.freshness.source) ?? 'pharmacy records'}</p>
          </details>
          {section === 'sales' && metrics ? (
            <SectionCard
              id="sales"
              eyebrow={screenCopy.reports.salesDetail}
              title={screenCopy.reports.salesAndMarginForTheSelectedPeriod}
              titleLevel={2}
            >
              <p className="mb-4 text-sm text-text-muted">
                {screenCopy.reports.reportPeriod}
                {from}
                {screenCopy.reports.to2}
                {to}
                {screenCopy.reports.inclusiveBusinessDatesBranchScope}{' '}
                {branch
                  ? (branchResult.branches.find((item) => item.id === branch)?.name ??
                    copy.selectedBranch)
                  : 'All available branches'}
                {screenCopy.reports.meansUnavailableNotZero}
              </p>
              <div className="grid gap-6 sm:grid-cols-2">
                <Stat label={screenCopy.reports.sales} value={money(metrics.salesMinor)} />
                <Stat label={screenCopy.reports.grossMargin} value={money(metrics.marginMinor)} />
              </div>
              <Link
                className="mt-4 inline-flex text-sm font-medium underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                href={scopedDrillThrough('/pharmacy/reports/operations', returnQuery)}
              >
                {screenCopy.reports.backToOverview}
              </Link>
            </SectionCard>
          ) : null}
          {expiryAdvice ? (
            <SectionCard
              actions={
                expiryTotals && canExport && catalog.permissions.owner ? (
                  <ReportExportLink
                    report="expiry"
                    table="expiry and supplier-return advisor"
                    {...exportFilters}
                  />
                ) : undefined
              }
              eyebrow={screenCopy.reports.advisoryOnly}
              id="expiry-advisor"
              title={screenCopy.reports.expiryAndSupplierReturnAdvisor}
              titleLevel={2}
            >
              <p className="max-w-3xl text-sm leading-6 text-text-muted">
                {screenCopy.reports.rankedByProjectedStockValueLeftAtExpiry}
              </p>
              {advisorMessage === 'saved' ? (
                <p className="mt-3 text-sm text-success" role="status">
                  {screenCopy.reports.draftExpiryClaimCreatedForHumanReview}
                </p>
              ) : advisorMessage === 'error' ? (
                <p className="mt-3 text-sm text-destructive" role="alert">
                  {screenCopy.reports.theDraftCouldNotBeCreatedEligibilityOr}
                </p>
              ) : null}
              {expiryAdvice.length ? (
                <ol className="mt-5 divide-y divide-border-subtle border-y border-border-subtle">
                  {expiryAdvice.map((item) => (
                    <li className="py-5" key={`${item.lotId}:${item.stockLocationId}`}>
                      <article className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-start">
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="font-semibold text-text-strong">{item.medicineName}</h3>
                            <StatusPill
                              status={item.classification.replaceAll('_', ' ')}
                              tone={
                                item.classification === 'SELLABLE'
                                  ? 'success'
                                  : item.classification === 'RETURNABLE'
                                    ? 'warning'
                                    : 'neutral'
                              }
                            />
                            {item.coldChain ? (
                              <StatusPill status="Cold chain" tone="warning" />
                            ) : null}
                          </div>
                          <p className="mt-2 text-sm leading-6 text-text-body">
                            {item.explanation}
                          </p>
                          <dl className="mt-3 flex flex-wrap gap-x-5 gap-y-2 font-mono text-xs text-text-muted tabular-nums">
                            <div>
                              {item.batchNumber === null ? (
                                // DEV-853: the same plain words as every other screen;
                                // the term stays for assistive technology.
                                <>
                                  <dt className="sr-only">{screenCopy.reports.batch}</dt>
                                  <dd className="inline">{BATCH_NOT_RECORDED}</dd>
                                </>
                              ) : (
                                <>
                                  <dt className="inline font-semibold text-text-body">
                                    {screenCopy.reports.batch}
                                  </dt>
                                  <dd className="inline">{item.batchNumber}</dd>
                                </>
                              )}
                            </div>
                            <div>
                              <dt className="inline font-semibold text-text-body">
                                {screenCopy.reports.onHand}
                              </dt>
                              <dd className="inline">
                                {item.onHandUnits}
                                {screenCopy.reports.units}
                              </dd>
                            </div>
                            <div>
                              <dt className="inline font-semibold text-text-body">
                                {screenCopy.reports.valueAtRisk}{' '}
                              </dt>
                              <dd className="inline">{money(item.valueAtRiskMinor)}</dd>
                            </div>
                            <div>
                              <dt className="inline font-semibold text-text-body">
                                {screenCopy.reports.supplier2}
                              </dt>
                              <dd className="inline">{item.supplierName}</dd>
                            </div>
                          </dl>
                        </div>
                        {item.proposalAllowed ? (
                          <form action={proposeReturn}>
                            <input name="branchId" type="hidden" value={item.branchId} />
                            <input name="lotId" type="hidden" value={item.lotId} />
                            <Button className="min-h-11" type="submit" variant="outline">
                              {screenCopy.reports.createDraftProposal}
                            </Button>
                          </form>
                        ) : null}
                      </article>
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="mt-5 text-sm text-text-muted">
                  {screenCopy.reports.noFutureExpiryLotsWithAvailableStockMatch}
                </p>
              )}
              {expiryTotals ? (
                <dl
                  aria-label="Expiry advisor totals"
                  className="mt-4 flex flex-wrap gap-x-5 gap-y-2 text-sm text-text-muted tabular-nums"
                >
                  <div>
                    <dt className="inline font-semibold text-text-body">Total on hand </dt>
                    <dd className="inline">{expiryTotals.onHandUnits} units</dd>
                  </div>
                  <div>
                    <dt className="inline font-semibold text-text-body">Total value at risk </dt>
                    <dd className="inline">{money(expiryTotals.valueAtRiskMinor)}</dd>
                  </div>
                </dl>
              ) : null}
            </SectionCard>
          ) : expiryAdviceError ? (
            <SectionCard
              eyebrow={screenCopy.reports.couldNotLoad}
              id="expiry-advisor"
              title={screenCopy.reports.expiryAndSupplierReturnAdvisor}
              titleLevel={2}
            >
              <p className="text-sm text-text-muted" role="alert">
                {screenCopy.reports.expiryAdviceCouldNotLoadApplyTheFilters}
              </p>
            </SectionCard>
          ) : (
            <SectionCard
              eyebrow={screenCopy.reports.ownerOnly}
              id="expiry-advisor"
              title={screenCopy.reports.expiryAndSupplierReturnAdvisor}
              titleLevel={2}
            >
              <p className="text-sm text-text-muted">
                {screenCopy.reports.financialReportAndOwnerPermissionsAreRequiredTo}
              </p>
            </SectionCard>
          )}
          {anomalies ? (
            <SectionCard
              className="print:[&>:has(~ol)]:break-after-avoid print:[&>:has(~ol)]:break-inside-avoid"
              eyebrow={screenCopy.reports.reviewOnly}
              title={screenCopy.reports.anomalyReviewSignals}
              titleLevel={2}
              actions={
                <form action={refreshAnomalies}>
                  <Button type="submit" variant="outline">
                    {screenCopy.reports.refreshSignals}
                  </Button>
                </form>
              }
            >
              <p className="max-w-3xl text-sm leading-6 text-text-muted">
                {screenCopy.reports.deterministicEventChecksOnlySignalsNeverRankStaff}
              </p>
              {anomalyMessage === 'saved' ? (
                <p className="mt-3 text-sm text-success" role="status">
                  {screenCopy.reports.anomalySignalStateUpdated}
                </p>
              ) : anomalyMessage === 'error' ? (
                <p className="mt-3 text-sm text-destructive" role="alert">
                  {screenCopy.reports.theAnomalyActionCouldNotBeCompletedCheck}
                </p>
              ) : null}
              {anomalies.length ? (
                <ol className="mt-5 divide-y divide-border-subtle border-y border-border-subtle">
                  {anomalies.map((signal) => {
                    const scope = formatAnomalyScope(
                      signal.scope as Record<string, string>,
                      signal.branchId,
                      branchNames
                    );
                    const exactNumbers = signal.exactNumbers as Record<string, number>;
                    const { unavailableRate, explanation } = anomalyRateDisplay(
                      signal.kind,
                      exactNumbers,
                      signal.explanation
                    );
                    const unusable = signal.status === 'STALE';
                    return (
                      <li
                        className="py-5 print:first:break-before-avoid print:first:break-inside-avoid"
                        key={signal.id}
                      >
                        <article>
                          <div className="flex flex-wrap items-start justify-between gap-3">
                            <div className="min-w-0">
                              <h3 className="font-semibold text-text-strong">
                                {signal.kind.replaceAll('_', ' ').toLowerCase()}
                              </h3>
                              <p className="mt-1 wrap-anywhere font-mono text-xs text-text-muted">
                                {screenCopy.reports.scope} {scope.text}
                              </p>
                            </div>
                            <div className="flex flex-wrap gap-2">
                              <StatusPill
                                status={signal.severity}
                                tone={signal.severity === 'URGENT' ? 'danger' : 'warning'}
                              />
                              <StatusPill
                                status={unusable ? 'Unusable · stale' : signal.status}
                                tone={unusable ? 'neutral' : undefined}
                              />
                            </div>
                          </div>
                          <p className="mt-3 max-w-4xl text-sm leading-6 text-text-body">
                            {explanation}
                          </p>
                          <dl className="mt-3 flex flex-wrap gap-x-5 gap-y-2 font-mono text-xs text-text-muted tabular-nums">
                            {Object.entries(exactNumbers).map(([key, item]) => {
                              const fact = formatAnomalyFact(key, item, money, unavailableRate);
                              return (
                                <div key={key} className="min-w-0 break-inside-avoid wrap-anywhere">
                                  <dt className="inline font-semibold text-text-body">
                                    {fact.label}:{' '}
                                  </dt>
                                  <dd className="inline">{fact.value}</dd>
                                </div>
                              );
                            })}
                          </dl>
                          <ReportDetails>
                            <p className="text-xs leading-5 text-text-muted">
                              {screenCopy.reports.window}
                              {formatShopTime(signal.dataWindowStart, workspaceTimezone(timeZone))}–
                              {formatShopTime(signal.dataWindowEnd, workspaceTimezone(timeZone))}
                              {screenCopy.reports.sourceObserved}{' '}
                              {formatShopTime(signal.sourceObservedAt, workspaceTimezone(timeZone))}
                              {screenCopy.reports.policy} {signal.policyVersion}
                            </p>
                          </ReportDetails>
                          <div className="mt-3 flex flex-wrap gap-3 wrap-anywhere text-xs">
                            {scope.userId ? (
                              <span className="font-mono text-text-body">
                                {screenCopy.reports.staffDrillDown}
                                {scope.userId}
                              </span>
                            ) : null}
                            {ctx.session?.user?.role === 'ADMIN' ? (
                              <Link
                                className="font-semibold text-accent-brand underline-offset-4 hover:underline"
                                href={`/audit-logs?${new URLSearchParams(scope.userId ? { actorId: scope.userId } : { search: signal.id })}`}
                              >
                                {screenCopy.reports.openRelatedAuditTrail}
                              </Link>
                            ) : (
                              <span className="text-text-muted">
                                {screenCopy.reports.relatedAuditTrailRequiresAnAdministrator}
                              </span>
                            )}
                          </div>
                          {signal.estimateMethod ? (
                            <dl className="mt-3 grid gap-1 text-xs leading-5 text-text-muted">
                              <div>
                                <dt className="inline font-semibold text-text-body">
                                  {screenCopy.reports.estimateMethod}{' '}
                                </dt>
                                <dd className="inline">{signal.estimateMethod}</dd>
                              </div>
                              <div>
                                <dt className="inline font-semibold text-text-body">
                                  {screenCopy.reports.window2}
                                </dt>
                                <dd className="inline">{signal.estimateWindow}</dd>
                              </div>
                              <div>
                                <dt className="inline font-semibold text-text-body">
                                  {screenCopy.reports.exclusions}{' '}
                                </dt>
                                <dd className="inline">{signal.estimateExclusions}</dd>
                              </div>
                              <div>
                                <dt className="inline font-semibold text-text-body">
                                  {screenCopy.reports.confidence}{' '}
                                </dt>
                                <dd className="inline">{signal.estimateConfidence}</dd>
                              </div>
                            </dl>
                          ) : null}
                          {!unusable ? (
                            <div className="mt-4 grid gap-3 lg:grid-cols-2">
                              <form action={acknowledgeAnomaly} className="flex flex-wrap gap-2">
                                <input name="branchId" type="hidden" value={signal.branchId} />
                                <input name="signalId" type="hidden" value={signal.id} />
                                <label className="min-w-52 flex-1 text-xs text-text-body">
                                  {screenCopy.reports.acknowledgementReason}
                                  <Input
                                    className="mt-1 min-h-11"
                                    maxLength={500}
                                    minLength={3}
                                    name="reason"
                                    required
                                  />
                                </label>
                                <Button
                                  className="min-h-11 self-end"
                                  type="submit"
                                  variant="outline"
                                >
                                  {screenCopy.reports.acknowledge}
                                </Button>
                              </form>
                              <form action={snoozeAnomaly} className="grid gap-2 sm:grid-cols-2">
                                <input name="branchId" type="hidden" value={signal.branchId} />
                                <input name="signalId" type="hidden" value={signal.id} />
                                <label className="text-xs text-text-body">
                                  {screenCopy.reports.snoozeUntil} ({workspaceZoneLabel(timeZone)})
                                  <Input
                                    className="mt-1 min-h-11"
                                    name="snoozedUntil"
                                    required
                                    type="datetime-local"
                                  />
                                </label>
                                <label className="text-xs text-text-body">
                                  {screenCopy.reports.snoozeReason}
                                  <Input
                                    className="mt-1 min-h-11"
                                    maxLength={500}
                                    minLength={3}
                                    name="reason"
                                    required
                                  />
                                </label>
                                <Button
                                  className="min-h-11 sm:col-span-2"
                                  type="submit"
                                  variant="outline"
                                >
                                  {screenCopy.reports.snoozeWithReason}
                                </Button>
                              </form>
                            </div>
                          ) : (
                            <p className="mt-4 text-sm font-medium text-text-muted">
                              {screenCopy.reports.refreshSourceDataBeforeReviewingThisSignal}
                            </p>
                          )}
                        </article>
                      </li>
                    );
                  })}
                </ol>
              ) : (
                <p className="mt-5 text-sm text-text-muted">
                  {screenCopy.reports.noAnomalySignalsMatchTheseFiltersRefreshTo}
                </p>
              )}
            </SectionCard>
          ) : (
            <SectionCard
              eyebrow={screenCopy.reports.ownerOnly}
              title={screenCopy.reports.anomalyReviewSignals}
              titleLevel={2}
            >
              <p className="text-sm text-text-muted">
                {screenCopy.reports.financialReportAndOwnerPermissionsAreRequiredTo2}
              </p>
            </SectionCard>
          )}
          {authenticationFlags ? (
            <SectionCard
              eyebrow={screenCopy.reports.safe05Advisory}
              title={screenCopy.reports.packAuthenticationFlags}
              titleLevel={2}
            >
              <p className="max-w-3xl text-sm leading-6 text-text-muted">
                {screenCopy.reports.receivingAndDispensingScansCompareGtinBatchExpiry}
              </p>
              {authenticationMessage === 'saved' ? (
                <p className="mt-3 text-sm text-success" role="status">
                  {screenCopy.reports.authenticationFlagAcknowledged}
                </p>
              ) : authenticationMessage === 'error' ? (
                <p className="mt-3 text-sm text-destructive" role="alert">
                  {screenCopy.reports.theFlagCouldNotBeAcknowledgedCheckThe}
                </p>
              ) : null}
              {authenticationFlags.length ? (
                <ol className="mt-5 divide-y divide-border-subtle border-y border-border-subtle">
                  {authenticationFlags.map((flag) => (
                    <li className="py-5" key={flag.id}>
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div>
                          <h3 className="font-semibold text-text-strong">
                            {flag.source.toLowerCase()}
                            {screenCopy.reports.scan}
                          </h3>
                          <p className="mt-1 font-mono text-xs text-text-muted">
                            {screenCopy.reports.gtin}
                            {flag.gtin ?? 'not available'}
                            {screenCopy.reports.batch2} {flag.batchNumber ?? 'not available'}
                            {screenCopy.reports.serial} {flag.serial ?? 'not available'}
                          </p>
                        </div>
                        <StatusPill
                          status={flag.status.replaceAll('_', ' ')}
                          tone={flag.status === 'BLOCKED_RECALL' ? 'danger' : 'warning'}
                        />
                      </div>
                      <p className="mt-3 text-sm leading-6 text-text-body">{flag.explanation}</p>
                      {flag.acknowledgedAt ? (
                        <p className="mt-3 text-sm text-text-muted">
                          {screenCopy.reports.acknowledged}
                          {flag.acknowledgementReason}
                        </p>
                      ) : (
                        <form
                          action={acknowledgeAuthenticationFlag}
                          className="mt-4 flex flex-wrap gap-2"
                        >
                          <input name="branchId" type="hidden" value={flag.branchId} />
                          <input name="scanId" type="hidden" value={flag.id} />
                          <label className="min-w-52 flex-1 text-xs text-text-body">
                            {screenCopy.reports.acknowledgementReason}
                            <Input
                              className="mt-1 min-h-11"
                              maxLength={500}
                              minLength={3}
                              name="reason"
                              required
                            />
                          </label>
                          <Button className="min-h-11 self-end" type="submit" variant="outline">
                            {screenCopy.reports.acknowledgeFlag}
                          </Button>
                        </form>
                      )}
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="mt-5 text-sm text-text-muted">
                  {screenCopy.reports.noPackAuthenticationFlagsMatchTheseBranches}
                </p>
              )}
            </SectionCard>
          ) : authenticationNotFilterable ? (
            <ReportNotice
              title={screenCopy.reports.packAuthenticationFlags}
              detail={screenCopy.reports.packScansRecordTheMedicineAndBatchThey}
            />
          ) : null}
          <SectionCard
            eyebrow={screenCopy.reports.reportCatalog}
            title={screenCopy.reports.availableReports}
            titleLevel={2}
          >
            <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
              {catalog.reports.map((report) => (
                <div
                  className="rounded-md border border-border-subtle bg-surface-raised p-4"
                  key={report.key}
                >
                  <h3 className="font-medium text-text-strong">{report.label}</h3>
                  <p className="mt-2 text-sm text-text-muted">
                    {report.metrics.length}
                    {screenCopy.reports.metricContractsFilters}
                    {report.filters.join(', ')}
                  </p>
                  <div className="mt-4 space-y-3">
                    {report.metrics.map((metricKey) => {
                      const contract = catalog.metrics.find((metric) => metric.key === metricKey);
                      if (!contract) return null;
                      return (
                        <article
                          className="rounded-sm border border-border-subtle p-3"
                          key={metricKey}
                        >
                          <h4 className="text-sm font-semibold text-text-strong">
                            {metricKey === 'safetyQueue'
                              ? 'Organization-wide safety queue'
                              : contract.label.replace(/^Today's /, 'Selected-period ')}
                          </h4>
                          <p className="mt-1 text-xs leading-5 text-text-muted">
                            {contract.definition}
                          </p>
                          <dl className="mt-2 grid gap-1 font-mono text-xs text-text-body">
                            <div>
                              <dt className="inline font-semibold">
                                {screenCopy.reports.sourceLabel}
                              </dt>
                              <dd className="inline">
                                {plainReportSource(contract.source) ?? 'Not recorded'}
                              </dd>
                            </div>
                            <div>
                              <dt className="inline font-semibold">{screenCopy.reports.scope2}</dt>
                              <dd className="inline">
                                {metricKey === 'safetyQueue'
                                  ? 'Organization-wide at read time; selected branch does not apply'
                                  : contract.scope}
                              </dd>
                            </div>
                            <div>
                              <dt className="inline font-semibold">{screenCopy.reports.access}</dt>
                              <dd className="inline">
                                {plainReportPermission(contract.permission)}
                              </dd>
                            </div>
                          </dl>
                          {contract.drillThrough ? (
                            <Link
                              className="mt-2 inline-flex text-sm font-medium underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              href={scopedDrillThrough(contract.drillThrough, returnQuery)}
                            >
                              {screenCopy.reports.drillThrough}
                            </Link>
                          ) : (
                            <p className="mt-2 text-xs text-text-muted">
                              {screenCopy.reports.drillThroughUnavailable}
                            </p>
                          )}
                        </article>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </SectionCard>
          {digest ? (
            <>
              <SectionCard
                eyebrow={screenCopy.reports.scheduledDelivery}
                title={screenCopy.reports.dailyOwnerDigest}
                titleLevel={2}
              >
                <p className="text-sm text-text-muted">
                  {screenCopy.reports.optInPerBranchTimesUseYourWorkspace}
                </p>
                <p className="mt-2 text-sm text-text-muted">
                  {screenCopy.reports.eachDigestOpensWithAFiveLineBriefing}
                </p>
                {digestMessage === 'saved' ? (
                  <p className="mt-3 text-sm text-success" role="status">
                    {screenCopy.reports.digestSettingsSaved}
                  </p>
                ) : digestMessage === 'error' ? (
                  <p className="mt-3 text-sm text-destructive" role="alert">
                    {screenCopy.reports.digestSettingsCouldNotBeSavedCheckThe}
                  </p>
                ) : null}
                <div className="mt-5 grid gap-3 md:grid-cols-2">
                  {digest.branches.map((item) => {
                    const setting = digest.settings.find(
                      (candidate) => candidate.branchId === item.id
                    );
                    const timeMinutes = setting?.timeMinutes ?? 480;
                    const time = `${String(Math.floor(timeMinutes / 60)).padStart(2, '0')}:${String(timeMinutes % 60).padStart(2, '0')}`;
                    return (
                      <form
                        action={saveDigestSetting}
                        className="rounded-md border border-border-subtle bg-surface-raised p-4"
                        key={item.id}
                      >
                        <input name="branchId" type="hidden" value={item.id} />
                        <input
                          name="enabled"
                          type="hidden"
                          value={setting?.enabled ? 'false' : 'true'}
                        />
                        <h3 className="font-medium text-text-strong">{item.name}</h3>
                        <label className="mt-3 block text-sm text-text-body">
                          {screenCopy.reports.digestTime}
                          <Input
                            className="mt-1 min-h-11"
                            defaultValue={time}
                            name="time"
                            required
                            type="time"
                          />
                        </label>
                        <div className="mt-3 flex flex-wrap items-center gap-3">
                          <Button type="submit" variant={setting?.enabled ? 'outline' : 'default'}>
                            {setting?.enabled ? 'Turn off digest' : 'Turn on digest'}
                          </Button>
                          <StatusPill status={setting?.enabled ? 'Active' : 'Disabled'} />
                        </div>
                      </form>
                    );
                  })}
                </div>
                <div className="mt-5 rounded-md border border-border-subtle p-4">
                  <div className="flex flex-wrap items-center gap-3">
                    <h3 className="font-medium text-text-strong">{screenCopy.reports.whatsapp}</h3>
                    <StatusPill status="Disabled" />
                  </div>
                  <p className="mt-2 text-sm text-text-muted">
                    {digest.channels.whatsapp.configured
                      ? 'Provider credentials detected, but this P0-lite stub never sends messages.'
                      : 'No provider configuration detected. No messages are sent.'}
                  </p>
                </div>
              </SectionCard>
              <SectionCard
                eyebrow={screenCopy.reports.capturedDelivery}
                title={screenCopy.reports.digestHistory}
                titleLevel={2}
              >
                {digest.history.length ? (
                  <ol className="space-y-3">
                    {digest.history.map((capture) => (
                      <li
                        className="rounded-md border border-border-subtle bg-surface-raised p-4"
                        key={capture.id}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <h3 className="font-medium text-text-strong">
                            {capture.branch.name} · {capture.businessDate}
                          </h3>
                          <StatusPill status="Captured" tone="success" />
                        </div>
                        <pre
                          role="region"
                          aria-label={`Captured digest, ${capture.branch.name} ${capture.businessDate}`}
                          tabIndex={0}
                          className="mt-3 overflow-x-auto whitespace-pre-wrap font-mono text-xs leading-5 text-text-body focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                        >
                          {capture.rendered}
                        </pre>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="text-sm text-text-muted">
                    {screenCopy.reports.noDigestsCapturedYetTurnOnABranch}
                  </p>
                )}
              </SectionCard>
            </>
          ) : (
            <SectionCard
              eyebrow={screenCopy.reports.ownerOnly}
              title={screenCopy.reports.dailyOwnerDigest}
              titleLevel={2}
            >
              <p className="text-sm text-text-muted">
                {screenCopy.reports.digestSettingsAndHistoryRequireOwnerPermissionReports}
              </p>
            </SectionCard>
          )}
        </>
      ) : branchResult.branches.length === 0 ? (
        <ReportNotice
          title={screenCopy.reports.noReportableBranches}
          detail={screenCopy.reports.anActivePharmacyBranchIsRequiredBeforeReports}
        />
      ) : null}
    </div>
  );
}
