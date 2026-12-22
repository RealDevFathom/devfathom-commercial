import { isDeepStrictEqual } from 'node:util';
import { batchPhrase, EXPIRY_NOT_RECORDED } from '@/lib/pharmacy/unrecorded-batch';
import { dashboardPeriodInput } from '@/lib/pharmacy/dashboard-period';
import { readDashboardTrade } from '@/lib/pharmacy/dashboard-trade';
import { readDashboardApprovals } from '../pharmacy-dashboard-approvals';
import {
  type WatchRow,
  readCustomerPosition,
  readOpenWork,
  readSupplierPosition,
} from '@/lib/pharmacy/owner-watch';
import { isLiveOrganizationOwner } from '@/lib/pharmacy/owner-data-export';
import { branchReach, GROUP_B_REACH, SWITCHED_PATH_REACH } from '@/lib/pharmacy/branch-admission';
import { canReadPharmacyLedger, canAccessPharmacyFinance } from '@/lib/pharmacy/finance-access';
import { dashboardPeriods, readDailyTrade, readOwnerTrading } from '@/lib/pharmacy/owner-trading';
import { readRepeatPurchasing, validateRepeatFilters } from '@/lib/pharmacy/repeat-purchasing';
import {
  readPharmacyMarketingReport,
  validateMarketingReportFilters,
} from '@/lib/pharmacy/marketing-report';
import { readLostSalesRecovery } from '@/lib/pharmacy/lost-sales-recovery-report';
import { readWinBackPreview } from '@/lib/pharmacy/winback-preview';
import { requestFingerprint } from '@/lib/pharmacy/sales';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import {
  pharmacyReplenishmentReportInput,
  readPharmacyReplenishmentReport,
  validatePharmacyReplenishmentReportInput,
} from '@/lib/pharmacy/replenishment-report';

import { assignedRegisterBranchIds } from '@/lib/pharmacy/controlled-register';
import {
  clearLockout,
  isLockedOut,
  registerFailedAttempt,
} from '@/lib/restaurant/operator-credentials';
import { verifyApprovalSecret } from '@/lib/approval-authenticator';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { hasModule } from '@/lib/entitlements';
import { can, subjectFromSession } from '@/lib/abac';
import {
  emptyPharmacyDailyWorkPack,
  readPharmacyDailyWorkPack,
  validateDailyWorkPackInput,
} from '@/lib/pharmacy/daily-work-pack';
import { PHARMACY_WIDGET_KEYS, pharmacyDashboardDefault } from '@/lib/pharmacy/dashboard';
import {
  PHARMACY_METRIC_CONTRACT,
  MAX_PHARMACY_REPORT_DAYS,
  pharmacyReportCatalog,
  readPharmacyOwnerCommandCentre,
  validatePharmacyReportFilters,
} from '@/lib/pharmacy/reports';
import {
  financeDigestHistory,
  nextDigestDueAt,
  WhatsAppChannel,
} from '@/lib/pharmacy/owner-digest';
import {
  acknowledgePharmacyAnomalySignal,
  readPharmacyAnomalySignals,
  refreshPharmacyAnomalySignals,
  snoozePharmacyAnomalySignal,
} from '@/lib/pharmacy/anomaly-signals-operations';
import { proposeExpiryReturn, readExpiryAdvice } from '@/lib/pharmacy/expiry-advisor-operations';
import {
  acknowledgePackAuthenticationFlag,
  readPackAuthenticationFlags,
} from '@/lib/pharmacy/pack-authentication-operations';
import { readPharmacyBranchComparison } from '@/lib/pharmacy/branch-comparison';
import {
  deleteSeasonalWindow,
  listSeasonalWindows,
  readSaltDemandSpikes,
  saltSpikeInput,
  saveSeasonalWindow,
  seasonalWindowInput,
} from '@/lib/pharmacy/seasonal-calendar-operations';
import {
  DEFAULT_STAFFING_CONFIG,
  readStaffingSuggestions,
  STAFFING_LIMITS,
  StaffingSuggestionError,
} from '@/lib/pharmacy/staffing-suggestions';
import {
  PHARMACY_REPORT_EXPORTS,
  branchComparisonCsv,
  expiryAdviceCsv,
  periodSummaryCsv,
  periodSummaryRows,
  type ReportCsvContext,
} from '@/lib/pharmacy/report-csv';
import { annotateAudit } from '../audit';
import { auditedProtectedProcedure, capabilityProcedure, router, type TRPCContext } from '../trpc';
import { managerBranchIds } from '../pharmacy-manager-branches';
import {
  pharmacyBranchDayEndsField,
  pharmacyBusinessDay,
  pharmacyDayEndField,
  withClientPharmacyDayEnd,
  type PharmacyDayEndChange,
} from '@/lib/pharmacy/business-day';

import {
  PHARMACY_GROWTH_CATEGORIES,
  readPharmacyCategoryGrowthReport,
} from '@/lib/pharmacy/category-growth-report';

import {
  cashRefundScope,
  financeTotalsOnly,
  isCashRefundSignal,
} from '@/lib/pharmacy/reports/finance-totals';
import {
  cashOrRefundChart,
  liveCashOrRefundChart,
  CHARTS,
  REPORT_CHARTS,
  type ChartId,
} from '@/lib/pharmacy/visual-chart';
import { reportPeriod } from '@/lib/pharmacy/visual-report-period';
import { readVisualChart } from '@/lib/pharmacy/visual-report-query';
import { SUPPLIER_CREDIT_CURRENCY } from '@/lib/pharmacy/accounts/ap-payables-drafts';
import {
  comparePurchasingPeriod,
  type PurchasingSnapshot,
} from '@/lib/pharmacy/reports/purchasing-comparison/purchasing-comparison';
import { MAX_PHARMACY_REPORT_BRANCHES } from '@/lib/pharmacy/reports';

const reports = capabilityProcedure('reports:operational');

/**
 * DEV-505 / OW5: who may read the operational reports, and over which branches. The
 * `reports:operational` grant says what a person may read; the branches are the ones they reach
 * (`branchReach`): `'ALL'` only for someone who works at every branch (the owner, or an
 * all-branches holder), otherwise the active branches they are assigned to, even for a holder of
 * the grant. A Manager (`pharmacy:manage`) without the grant reads the same reports for their
 * assigned branches, unless `reports:operational` is explicitly denied. The Manager template does
 * not carry `reports:operational` itself, so this never widens the finance, accounts or digest
 * surfaces that grant reaches.
 */
export async function pharmacyReportAccessDetail(
  ctx: TRPCContext
): Promise<{ granted: boolean; branches: 'ALL' | string[] }> {
  const user = ctx.session?.user;
  if (!user?.id) return { granted: false, branches: [] };
  const granted = await can(subjectFromSession(user), 'reports:operational', undefined, {
    db: ctx.db,
    source: 'TRPC',
    ip: ctx.requestMeta.ip,
  });
  const organizationId = ctx.entitlements?.organizationId;
  if (granted) {
    if (!organizationId || user.organizationId !== organizationId) return { granted, branches: [] };
    const reach = await reportReach(ctx, organizationId);
    return { granted, branches: reach.organisationWide ? 'ALL' : reach.branchIds };
  }
  return { granted, branches: await managerBranchIds(ctx, 'reports:operational') };
}

export async function pharmacyReportAccess(ctx: TRPCContext): Promise<'ALL' | string[]> {
  return (await pharmacyReportAccessDetail(ctx)).branches;
}

/** Operational reports a Manager may also run, narrowed to their branches. */
const branchReports = auditedProtectedProcedure.use(async ({ ctx, next }) => {
  const reportBranches = await pharmacyReportAccess(ctx);
  if (reportBranches !== 'ALL' && !reportBranches.length)
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'You do not have permission for this action.',
    });
  return next({ ctx: { ...ctx, reportBranches } });
});

function reportActor(ctx: TRPCContext) {
  const organizationId = ctx.entitlements.organizationId;
  const user = ctx.session?.user;
  if (
    !organizationId ||
    !user?.id ||
    user.organizationId !== organizationId ||
    ctx.organization?.id !== organizationId
  )
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Organization is outside your report scope.',
    });
  return { organizationId, actorId: user.id };
}

/** `scope` narrowed to the branches this report reader may see. */
async function reportScope(ctx: TRPCContext, reportBranches: 'ALL' | string[]) {
  const available = await scope(ctx);
  if (reportBranches === 'ALL') return available;
  return {
    ...available,
    branches: available.branches.filter((branch) => reportBranches.includes(branch.id)),
  };
}
/**
 * OW4: the branches a person reaches (`branchReach`): every active branch for the owner or an
 * all-branches holder, otherwise their assigned active branches. A role ADMIN or `admin:access`
 * alone reaches none. Used by every report gate that was "owner or administrator".
 */
async function reportReach(ctx: TRPCContext, organizationId: string) {
  return branchReach(
    ctx.db,
    { organizationId, actorId: ctx.session!.user.id },
    undefined,
    SWITCHED_PATH_REACH
  );
}

/** `scope` narrowed to the branches the person reaches, for the owner-level report gates. */
async function ownerScope(ctx: TRPCContext) {
  const available = await scope(ctx);
  const reach = await reportReach(ctx, available.organizationId);
  return {
    ...available,
    branches: available.branches.filter((branch) => reach.branchIds.includes(branch.id)),
    wholeBusiness: reach.organisationWide,
  };
}

async function dashboardScope(
  ctx: TRPCContext,
  reportBranches: 'ALL' | string[],
  financialScope = false
) {
  const available = await scope(ctx);
  const user = ctx.session?.user;
  if (!user?.id || user.organizationId !== available.organizationId)
    return { ...available, branches: [], owner: false, wholeBusiness: false, unassigned: false };
  // Consolidated monetary totals include inactive branches and branchless postings.
  // The converted grant only counts for those totals once the owner has kept it.
  const reach = financialScope
    ? await branchReach(
        ctx.db,
        { organizationId: available.organizationId, actorId: user.id },
        undefined,
        GROUP_B_REACH
      )
    : await reportReach(ctx, available.organizationId);
  // `administrator` is the `admin:access` decision, not reach: an all-branches holder who does
  // not hold administrator access is not an administrator. Reach below only decides the branches.
  const administrator = await can(subjectFromSession(user), 'admin:access', undefined, {
    db: ctx.db,
    source: 'TRPC',
    ip: ctx.requestMeta.ip,
  });
  // OW4: the whole business only for organisation-wide reach (the owner or an all-branches
  // holder). An administrator who is not organisation-wide sees the branches they reach.
  if (reach.organisationWide) {
    const owner = await isLiveOrganizationOwner(ctx.db, available.organizationId, user.id);
    return { ...available, owner, administrator, wholeBusiness: true, unassigned: false };
  }
  if (administrator) {
    const branches = available.branches.filter((branch) => reach.branchIds.includes(branch.id));
    return {
      ...available,
      branches,
      owner: false,
      administrator: true,
      wholeBusiness: false,
      unassigned: branches.length === 0,
    };
  }
  const assigned = new Set(reach.branchIds);
  const branches = available.branches.filter(
    (branch) =>
      assigned.has(branch.id) && (reportBranches === 'ALL' || reportBranches.includes(branch.id))
  );
  return {
    ...available,
    branches,
    owner: false,
    wholeBusiness: false,
    unassigned: branches.length === 0,
  };
}

const safety = capabilityProcedure('pharmacy:safety');
// Product decision (#479): clinical dispensing staff may FILE adverse-reaction and
// medication-error reports, but review, readiness, submission and export stay with
// exact `pharmacy:safety` holders. Both actions are exact-grant-only in can().
const PV_FILING_ACTIONS = ['pharmacy:safety', 'pharmacy:dispense'] as const;

async function requirePvFiling(ctx: TRPCContext) {
  const subject = subjectFromSession(ctx.session!.user);
  const env = { db: ctx.db, source: 'TRPC' as const, ip: ctx.requestMeta.ip };
  for (const action of PV_FILING_ACTIONS) {
    if (await can(subject, action, undefined, env)) return;
  }
  throw new TRPCError({
    code: 'FORBIDDEN',
    message: 'You do not have permission for this action.',
  });
}
const widget = z
  .object({
    key: z.enum(PHARMACY_WIDGET_KEYS),
    visible: z.boolean(),
    span: z.enum(['compact', 'wide']),
  })
  .strict();
const preference = z
  .object({ version: z.literal(1), widgets: z.array(widget).length(PHARMACY_WIDGET_KEYS.length) })
  .strict()
  .superRefine((value, ctx) => {
    const keys = value.widgets.map((item) => item.key);
    if (
      new Set(keys).size !== PHARMACY_WIDGET_KEYS.length ||
      PHARMACY_WIDGET_KEYS.some((key) => !keys.includes(key))
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['widgets'],
        message: 'Each pharmacy dashboard widget must appear exactly once.',
      });
    }
  });
const filters = z
  .object({
    branchId: z.string().trim().min(1).max(128).optional(),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    supplierId: z.string().trim().min(1).max(128).optional(),
    ingredientId: z.string().trim().min(1).max(128).optional(),
    batchId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();
const digestSetting = z
  .object({
    branchId: z.string().trim().min(1).max(128),
    enabled: z.boolean(),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  })
  .strict();
const pvKind = z.enum(['ADVERSE_DRUG_REACTION', 'MEDICATION_ERROR', 'PRODUCT_QUALITY_COMPLAINT']);
const pvState = z.enum(['DRAFT', 'UNDER_REVIEW', 'READY', 'SUBMITTED', 'CLOSED']);
const externalState = z.enum(['NOT_SUBMITTED', 'PENDING', 'SUBMITTED', 'FAILED']);
const transitions: Record<z.infer<typeof pvState>, readonly z.infer<typeof pvState>[]> = {
  DRAFT: ['UNDER_REVIEW'],
  UNDER_REVIEW: ['DRAFT', 'READY'],
  READY: ['UNDER_REVIEW', 'SUBMITTED', 'CLOSED'],
  SUBMITTED: ['CLOSED'],
  CLOSED: [],
};
const externalTransitions: Record<
  z.infer<typeof externalState>,
  readonly z.infer<typeof externalState>[]
> = {
  NOT_SUBMITTED: ['PENDING', 'SUBMITTED', 'FAILED'],
  PENDING: ['SUBMITTED', 'FAILED'],
  SUBMITTED: [],
  FAILED: ['PENDING', 'SUBMITTED'],
};

async function requirePvBranch(ctx: TRPCContext, branchId: string) {
  if (!hasModule(ctx.entitlements, 'pharmacy-reports'))
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Pharmacy reports are not licensed.' });
  const organizationId = ctx.entitlements.organizationId;
  const assigned = await assignedRegisterBranchIds(ctx.db, organizationId, ctx.session!.user.id);
  if (!assigned.includes(branchId))
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Branch is outside your pharmacy scope.' });
  const branch = await ctx.db.pharmacyBranch.findFirst({
    where: { id: branchId, organizationId, active: true },
  });
  if (!branch) throw new TRPCError({ code: 'FORBIDDEN', message: 'Branch is outside your scope.' });
  return organizationId;
}
/**
 * #1244: the pharmacovigilance table's FORCE RLS policy admits only rows of the branch bound in
 * `app.current_branch_id`, with no fallback. Bind the already-authorized branch inside the
 * caller's transaction before any report read or write, or every insert fails and every read
 * is empty.
 */
async function bindPvBranch(db: ScopedDb, branchId: string) {
  await db.$executeRaw`SELECT set_config('app.current_branch_id', ${branchId}, true)`;
}
const anomalyDecision = z
  .object({
    branchId: z.string().trim().min(1).max(128),
    signalId: z.string().trim().min(1).max(128),
    reason: z.string().trim().min(3).max(500),
  })
  .strict();
const anomalySnooze = anomalyDecision
  .extend({ snoozedUntil: z.iso.datetime({ offset: true }) })
  .strict();

async function scope(ctx: TRPCContext) {
  if (!hasModule(ctx.entitlements, 'pharmacy-reports'))
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Pharmacy reports are not licensed.' });
  const organizationId = ctx.entitlements.organizationId;
  const branches = await ctx.db.pharmacyBranch.findMany({
    where: { organizationId, active: true },
    orderBy: { name: 'asc' },
    // DEV-958A: each branch's day-end history, which bounds its report days. Only the days and
    // hours leave the server: never who made a change, or when.
    select: { id: true, name: true, businessDayEndsAtHistory: true },
  });
  return { branches: branches.map(withClientPharmacyDayEnd), organizationId };
}

/**
 * DEV-958A: each chosen branch's own day-end history, for a report across branches to read
 * every branch on its own business days (their sum). Only branches not on midnight are
 * listed, and none at all when every branch is, so default reads pass what they always did.
 */
function reportDayEnds(
  available: { branches: { id: string; businessDayEndsAtHistory?: unknown }[] },
  branchIds: readonly string[]
): { dayEnds?: Record<string, PharmacyDayEndChange[]> } {
  return pharmacyBranchDayEndsField(
    available.branches
      .filter((branch) => branchIds.includes(branch.id))
      .map((branch) => ({ id: branch.id, dayEnd: branch.businessDayEndsAtHistory }))
  );
}

/** DEV-958A: one chosen branch's own day-end history. */
function branchDayEnd(
  available: { branches: { id: string; businessDayEndsAtHistory?: unknown }[] },
  branchId: string
): unknown {
  return available.branches.find((branch) => branch.id === branchId)?.businessDayEndsAtHistory;
}

async function requireFinancialReports(ctx: TRPCContext) {
  const allowed = await can(subjectFromSession(ctx.session!.user), 'reports:financial', undefined, {
    db: ctx.db,
    source: 'TRPC',
    ip: ctx.requestMeta.ip,
  });
  if (!allowed)
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'You do not have permission for this action.',
    });
}

async function financialReaderBranches(ctx: TRPCContext): Promise<'ALL' | string[]> {
  const org = ctx.entitlements.organizationId;
  const user = ctx.session?.user;
  if (
    !org ||
    ctx.organization?.id !== org ||
    !user?.id ||
    (user.organizationId && user.organizationId !== org)
  )
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Organization is outside your report scope.',
    });
  const reach = await reportReach(ctx, org);
  return reach.organisationWide ? 'ALL' : reach.branchIds;
}

async function financialReportFilters(ctx: TRPCContext, input: z.infer<typeof filters>) {
  await requireFinancialReports(ctx);
  const available = await reportScope(ctx, await financialReaderBranches(ctx));
  const branchIds = input.branchId
    ? [input.branchId]
    : available.branches.map((branch) => branch.id);
  if (
    !branchIds.length ||
    branchIds.some((id) => !available.branches.some((branch) => branch.id === id))
  )
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Branch is outside your report scope.' });
  return { ...input, branchIds, ...reportDayEnds(available, branchIds) };
}

/** The supplier, ingredient and batch filters a reader must apply (DEV-256); unset ones omitted. */
function reportDimensions(input: z.infer<typeof filters>) {
  return {
    ...(input.supplierId ? { supplierId: input.supplierId } : {}),
    ...(input.ingredientId ? { ingredientId: input.ingredientId } : {}),
    ...(input.batchId ? { batchId: input.batchId } : {}),
  };
}

const reportExport = filters.extend({
  report: z.enum(PHARMACY_REPORT_EXPORTS),
  from: z.iso.date(),
  to: z.iso.date(),
});

/** Same currency rule as the Reports screen: the authenticated tenant's own setting only. */
function reportCurrency(ctx: TRPCContext) {
  const organizationCurrency =
    ctx.organization?.id === ctx.entitlements.organizationId ? ctx.organization?.currency : null;
  return organizationCurrency && /^[A-Z]{3}$/.test(organizationCurrency)
    ? organizationCurrency
    : null;
}

async function requireOwnerBranch(ctx: TRPCContext, branchId: string) {
  const available = await ownerScope(ctx);
  if (ctx.session!.user.role !== 'ADMIN')
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Owner access is required.' });
  if (!available.branches.some((branch) => branch.id === branchId))
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Branch is outside your report scope.' });
}

async function requireReportBranch(ctx: TRPCContext, branchId: string) {
  const available = await ownerScope(ctx);
  if (!available.branches.some((branch) => branch.id === branchId))
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Branch is outside your report scope.' });
  return { organizationId: available.organizationId, branchId };
}

function badRequest(error: unknown, fallback: string): never {
  throw new TRPCError({
    code: 'BAD_REQUEST',
    message: error instanceof RangeError ? error.message : fallback,
  });
}

const seasonalBranch = z.object({ branchId: z.string().trim().min(1).max(128) }).strict();

async function visualModules(ctx: TRPCContext, chart?: ChartId) {
  const needs = (charts: readonly ChartId[]) => !chart || charts.includes(chart);
  const counter = hasModule(ctx.entitlements, 'pharmacy-counter');
  const finance = hasModule(ctx.entitlements, 'pharmacy-finance');
  return {
    Purchasing:
      needs(REPORT_CHARTS.Purchasing) &&
      finance &&
      hasModule(ctx.entitlements, 'pharmacy-procurement') &&
      (await canAccessPharmacyFinance(ctx.session!.user, {
        db: ctx.db,
        source: 'TRPC',
        ip: ctx.requestMeta.ip,
      })),
    Stock:
      needs(REPORT_CHARTS.Stock) &&
      finance &&
      hasModule(ctx.entitlements, 'pharmacy-inventory') &&
      (await canReadPharmacyLedger(ctx)),
    'Customers and credit': counter,
    'Cash and shifts': counter,
  };
}

/** The same complete groupings feed the comparison and its three charts. */
async function readPurchasingCharts(db: ScopedDb, snapshot: PurchasingSnapshot) {
  async function read<K extends (typeof REPORT_CHARTS.Purchasing)[number]>(chart: K) {
    const result = await readVisualChart(
      db,
      [snapshot.branch],
      snapshot.timeZone,
      { chart, preset: 'custom', custom: snapshot.period, allRankedFigures: true },
      snapshot.at,
      snapshot.organizationId
    );
    return { snapshot, chart, result };
  }
  const purchaseDay = await read('purchaseDay');
  const purchaseSupplier = await read('purchaseSupplier');
  const supplierReturn = await read('supplierReturn');
  // Dispatched claims have an expected credit basis, not a posted currency.
  const supplierCreditCurrency = SUPPLIER_CREDIT_CURRENCY;
  return {
    ...purchaseDay.result,
    supplierCreditCurrency,
    purchasingComparison: comparePurchasingPeriod(snapshot, {
      purchaseDay,
      purchaseSupplier,
      supplierReturn,
    }),
    purchasingCharts: {
      purchaseSupplier: { ...purchaseSupplier.result, supplierCreditCurrency },
      supplierReturn: { ...supplierReturn.result, supplierCreditCurrency },
    },
  };
}

export const pharmacyReportsRouter = router({
  visualChart: reports
    .input(
      z
        .object({
          chart: z.enum(Object.keys(CHARTS) as [ChartId, ...ChartId[]]),
          preset: z.enum(['today', 'yesterday', 'week', 'month', 'lastMonth', 'year', 'custom']),
          custom: filters.pick({ from: true, to: true }).optional(),
          branchId: z.string().min(1).max(128).optional(),
          previous: z.boolean().optional(),
          allRankedFigures: z.literal(true).optional(),
          bucket: z.string().max(4096).optional(),
          periodAnchor: z.iso.datetime().optional(),
          offset: z.number().int().nonnegative().max(2147483647).optional(),
        })
        .strict()
    )
    .query(async ({ ctx, input }) => {
      const actor = reportActor(ctx);
      // Only the current summary can establish a new anchor. Detail and previous
      // reads retain their existing anchor validation and never feed a comparison.
      const purchasing =
        input.chart === 'purchaseDay' &&
        !input.previous &&
        input.bucket === undefined &&
        input.periodAnchor === undefined;
      const read = async (db: ScopedDb) => {
        const scoped = { ...ctx, db };
        await requireFinancialReports(scoped);
        const reached = await pharmacyReportAccess(scoped);
        const available = await reportScope(scoped, reached);
        const selected = available.branches.filter(
          (branch) => !input.branchId || branch.id === input.branchId
        );
        const access = await visualModules(scoped, input.chart);
        for (const report of Object.keys(access) as (keyof typeof access)[]) {
          if (!access[report] && REPORT_CHARTS[report].some((chart) => chart === input.chart))
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'This report requires additional access.',
            });
        }
        const restricted = cashOrRefundChart(input.chart)
          ? await cashRefundScope(
              db,
              actor,
              selected.map((b) => b.id)
            )
          : undefined;
        const totalOnly =
          restricted !== undefined &&
          (liveCashOrRefundChart(input.chart) || input.chart === 'importedRate');
        const branches = totalOnly ? selected.filter((b) => restricted.includes(b.id)) : selected;
        if (!branches.length)
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Branch is outside your report scope.',
          });
        if (branches.length > MAX_PHARMACY_REPORT_BRANCHES)
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Choose one branch for this report.',
          });
        if (
          totalOnly &&
          ((input.chart !== 'cashDay' &&
            input.chart !== 'returnsDay' &&
            input.chart !== 'importedRate') ||
            input.bucket !== undefined ||
            input.offset !== undefined ||
            input.periodAnchor !== undefined ||
            input.allRankedFigures)
        )
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Only cash variance and refund totals are available.',
          });
        const at = new Date();
        const timeZone = ctx.organization?.timezone ?? '';
        if (purchasing && branches.length === 1) {
          const branch = branches[0]!;
          const today = pharmacyBusinessDay(
            { timeZone, dayEnd: branch.businessDayEndsAtHistory },
            at
          );
          return readPurchasingCharts(db, {
            organizationId: actor.organizationId,
            branch,
            timeZone,
            currency: reportCurrency(ctx),
            period: reportPeriod(input.preset, today, input.custom),
            at,
          });
        }
        return {
          ...(await readVisualChart(
            db,
            branches,
            timeZone,
            input,
            at,
            actor.organizationId,
            restricted === undefined ? undefined : totalOnly ? 'total' : 'imported-sales'
          )),
          supplierCreditCurrency: REPORT_CHARTS.Purchasing.some((chart) => chart === input.chart)
            ? SUPPLIER_CREDIT_CURRENCY
            : null,
          purchasingComparison: null,
          purchasingCharts: null,
        };
      };
      try {
        // HTTP opens its tenant transaction at this level. The per-statement
        // server-rendering facade needs an explicit snapshot including branch scope.
        return purchasing
          ? await ctx.db.$transaction((tx) => read(tx as ScopedDb), {
              isolationLevel: 'RepeatableRead',
            })
          : await read(ctx.db);
      } catch (error) {
        if (error instanceof RangeError)
          throw new TRPCError({ code: 'BAD_REQUEST', message: error.message });
        throw error;
      }
    }),

  categoryGrowth: reports
    .input(
      filters
        .pick({ branchId: true, from: true, to: true })
        .extend({
          configuration: z
            .array(
              z
                .object({
                  category: z.enum(PHARMACY_GROWTH_CATEGORIES),
                  displaySpaceSquareMetres: z.number().positive().nullable(),
                  targetSalesSharePercent: z.number().min(0).max(100).nullable(),
                })
                .strict()
            )
            .max(PHARMACY_GROWTH_CATEGORIES.length),
        })
        .strict()
    )
    .query(async ({ ctx, input }) => {
      const scoped = await financialReportFilters(ctx, input);
      let period: ReturnType<typeof validatePharmacyReportFilters>;
      try {
        period = validatePharmacyReportFilters(scoped);
      } catch (error) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: error instanceof Error ? error.message : 'Invalid category growth report dates.',
        });
      }
      return readPharmacyCategoryGrowthReport(ctx.db, ctx.entitlements.organizationId, {
        branchIds: scoped.branchIds,
        from: input.from,
        // Public report filters are inclusive; the evidence reader uses an exclusive cutoff.
        to: period.to.toISOString().slice(0, 10),
        configuration: input.configuration,
        // The caller's own organisation's days, as the other pharmacy reports read them.
        timeZone: ctx.organization?.timezone,
        ...(scoped.dayEnds ? { dayEnds: scoped.dayEnds } : {}),
      });
    }),
  marketing: reports
    .input(filters.pick({ branchId: true, from: true, to: true }))
    .query(async ({ ctx, input }) => {
      const scoped = await financialReportFilters(ctx, input);
      try {
        validateMarketingReportFilters(scoped);
      } catch (error) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: error instanceof Error ? error.message : 'Invalid marketing report dates.',
        });
      }
      // DEV-943: the selected dates are the caller organisation's own days.
      return readPharmacyMarketingReport(
        ctx.db,
        ctx.entitlements.organizationId,
        scoped,
        ctx.organization?.timezone
      );
    }),
  /**
   * G9d: READ-ONLY win-back preview for one branch. A query: it creates no message, queue row or
   * provider call. Same gate as the other customer reports (operational + financial reports,
   * workspace administrator) and the branch must be one the caller may report on.
   */
  winBackPreview: reports
    .input(
      z
        .object({
          branchId: z.string().trim().min(1).max(128),
          page: z.number().int().min(1).max(100_000).default(1),
          projectionMonths: z
            .number()
            .int()
            .refine((months) => [1, 3, 6, 12].includes(months))
            .optional(),
        })
        .strict()
    )
    .query(async ({ ctx, input }) => {
      await requireFinancialReports(ctx);
      await requireOwnerBranch(ctx, input.branchId);
      // Server-rendered reports use a per-statement facade. Keep the branch setting for
      // refill reads and count and page the same snapshot. HTTP reuses its request transaction.
      return ctx.db.$transaction(
        (tx) =>
          readWinBackPreview(tx as ScopedDb, ctx.entitlements.organizationId, {
            branchId: input.branchId,
            page: input.page,
            ...(input.projectionMonths !== undefined && {
              projectionMonths: input.projectionMonths,
            }),
            timeZone: ctx.organization?.timezone,
          }),
        { isolationLevel: 'RepeatableRead' }
      );
    }),
  /** DEV-79: estimated lost, recovered and net demand value by branch, salt and distributor. */
  lostSalesRecovery: reports
    .input(filters.pick({ branchId: true, from: true, to: true }))
    .query(async ({ ctx, input }) => {
      const scoped = await financialReportFilters(ctx, input);
      try {
        validateMarketingReportFilters(scoped);
      } catch (error) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: error instanceof Error ? error.message : 'Invalid report dates.',
        });
      }
      return readLostSalesRecovery(
        ctx.db,
        ctx.entitlements.organizationId,
        scoped,
        ctx.organization?.timezone
      );
    }),
  createPharmacovigilanceReport: auditedProtectedProcedure
    .input(
      z
        .object({
          branchId: z.string().min(1),
          kind: pvKind,
          occurredAt: z.date(),
          assertedDescription: z.string().trim().min(1).max(10000),
          patientId: z.string().min(1).optional(),
          medicineId: z.string().min(1).optional(),
          inventoryLotId: z.string().min(1).optional(),
          prescriberId: z.string().min(1).optional(),
          // X11b: generated once per attempt; a retry with the same key returns the first report.
          clientRequestKey: z.string().min(8).max(128).optional(),
        })
        .strict()
        .refine((value) => !value.inventoryLotId || value.medicineId, {
          message: 'A lot reference requires its medicine reference.',
          path: ['medicineId'],
        })
    )
    .mutation(async ({ ctx, input }) => {
      await requirePvFiling(ctx);
      const organizationId = await requirePvBranch(ctx, input.branchId);
      return ctx.db.$transaction(async (tx) => {
        const db = tx as ScopedDb;
        await bindPvBranch(db, input.branchId);
        const { clientRequestKey, ...filing } = input;
        const actorId = ctx.session.user.id;
        const hash = clientRequestKey
          ? requestFingerprint({
              ...filing,
              occurredAt: filing.occurredAt.toISOString(),
            })
          : null;
        if (clientRequestKey) {
          await db.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(
            hashtextextended(${[organizationId, input.branchId, actorId, 'pv-report', clientRequestKey].join(':')}, 0))`;
          const previous = await db.pharmacyPharmacovigilanceReport.findFirst({
            where: {
              organizationId,
              branchId: input.branchId,
              createdByUserId: actorId,
              clientRequestKey,
            },
          });
          if (previous) {
            if (previous.clientRequestHash !== hash)
              throw new TRPCError({ code: 'CONFLICT', message: 'IDEMPOTENCY_CONFLICT' });
            return previous;
          }
        }
        if (input.inventoryLotId) {
          const lot = await db.pharmacyInventoryLot.findFirst({
            where: {
              id: input.inventoryLotId,
              branchId: input.branchId,
              organizationId,
              batch: { medicineId: input.medicineId },
            },
            select: { id: true },
          });
          if (!lot)
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Inventory lot does not match this branch and medicine.',
            });
        }
        ctx.audit.detail = {
          category: 'PHARMACY_SAFETY',
          action: 'human_asserted_report_capture',
          skipInput: true,
        };
        return db.pharmacyPharmacovigilanceReport.create({
          data: {
            ...filing,
            organizationId,
            createdByUserId: actorId,
            ...(clientRequestKey ? { clientRequestKey, clientRequestHash: hash } : {}),
          },
        });
      });
    }),
  transitionPharmacovigilanceReport: safety
    .input(
      z
        .object({
          id: z.string().min(1),
          branchId: z.string().min(1),
          state: pvState,
          pin: z
            .string()
            .regex(/^\d{4,8}$/)
            .optional(),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      ctx.audit.detail = { category: 'PHARMACY_SAFETY', action: 'pv_transition', skipInput: true };
      const organizationId = await requirePvBranch(ctx, input.branchId);
      const actorId = ctx.session.user.id;
      return ctx.db.$transaction(async (tx) => {
        const db = tx as ScopedDb;
        await bindPvBranch(db, input.branchId);
        const report = await db.pharmacyPharmacovigilanceReport.findFirst({
          where: { id: input.id, branchId: input.branchId, organizationId },
        });
        if (!report) throw new TRPCError({ code: 'NOT_FOUND', message: 'Report not found.' });
        if (!transitions[report.state].includes(input.state))
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Invalid report lifecycle transition.',
          });
        if (report.externalSubmissionState === 'SUBMITTED' && input.state === 'UNDER_REVIEW')
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'A submitted report cannot return to review.',
          });
        if (input.state === 'READY' && report.createdByUserId === actorId) {
          // Solo is a tenant staffing fact, never inferred from approver availability.
          // Only this path takes the organization lock shared with seat creation.
          await db.$queryRaw`SELECT id FROM organizations WHERE id=${organizationId} FOR UPDATE`;
          const actor = await db.user.findFirst({
            where: { id: actorId, organizationId, status: 'ACTIVE' },
            select: { role: true, organizationRole: { select: { key: true } } },
          });
          const otherStaff = await db.user.count({
            where: { organizationId, id: { not: actorId }, status: { in: ['ACTIVE', 'ON_LEAVE'] } },
          });
          if (
            !actor ||
            (actor.role !== 'ADMIN' &&
              !['owner', 'owner-operator'].includes(actor.organizationRole?.key ?? '')) ||
            otherStaff !== 0
          )
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'A second approver must review this report.',
            });
          ctx.audit.detail.metadata = {
            policy: 'PV:SOLO_OWNER_PIN',
            reportId: report.id,
            actorId,
            reauthenticated: false,
          };
          if (!input.pin) return { blocked: 'Owner PIN reauthentication is required.' };
          await db.$queryRaw`SELECT c.id FROM restaurant_operator_credentials c JOIN restaurant_staff_profiles s ON s.id=c."staffProfileId" AND s."organizationId"=c."organizationId" WHERE c."organizationId"=${organizationId} AND s."userId"=${actorId} AND c.type='PIN' AND c."revokedAt" IS NULL AND c."deviceId" IS NULL FOR UPDATE OF c`;
          const credential = await db.restaurantOperatorCredential.findFirst({
            where: {
              organizationId,
              type: 'PIN',
              revokedAt: null,
              deviceId: null,
              staffProfile: { organizationId, userId: actorId, status: 'ACTIVE' },
            },
          });
          const now = new Date();
          if (!credential || isLockedOut(credential, now))
            return { blocked: 'Owner PIN reauthentication is required.' };
          if (
            !(await verifyApprovalSecret(db, {
              organizationId,
              approverUserId: actorId,
              credentialHash: credential.credentialHash,
              approvalPinMustChange: credential.approvalPinMustChange,
              deviceBound: credential.deviceId != null,
              secret: input.pin,
              action: 'pharmacyReports.transitionPharmacovigilanceReport',
              approverRight: 'OWNER',
              requestedById: actorId,
              now,
            }))
          ) {
            await db.restaurantOperatorCredential.update({
              where: { id: credential.id },
              data: registerFailedAttempt(credential, now),
            });
            // Return rather than throw: the request transaction must commit lockout strikes.
            return { blocked: 'Owner PIN reauthentication is required.' };
          }
          await db.restaurantOperatorCredential.update({
            where: { id: credential.id },
            data: clearLockout(),
          });
          ctx.audit.detail.metadata = {
            ...ctx.audit.detail.metadata,
            reauthenticated: true,
            reauthenticatedAt: now.toISOString(),
          };
          // A solo approval must fail closed if its durable evidence cannot be written.
          await db.auditLog.create({
            data: {
              organizationId,
              actorId,
              actorType: 'USER',
              source: 'TRPC',
              category: 'PHARMACY_SAFETY',
              operation: 'UPDATE',
              action: 'pv_solo_owner_approval',
              targetType: 'PharmacyPharmacovigilanceReport',
              targetId: report.id,
              input: '[skipped]',
              metadata: {
                policy: 'PV:SOLO_OWNER_PIN',
                branchId: input.branchId,
                reauthenticatedAt: now.toISOString(),
              },
            },
          });
        }
        // Compare-and-set (#480): a concurrent lifecycle or submission change wins.
        const [updated] = await db.pharmacyPharmacovigilanceReport.updateManyAndReturn({
          where: {
            id: report.id,
            branchId: input.branchId,
            organizationId,
            state: report.state,
            externalSubmissionState: report.externalSubmissionState,
          },
          data: { state: input.state, reviewedByUserId: actorId },
        });
        if (!updated)
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Report lifecycle changed; refresh and try again.',
          });
        return updated;
      });
    }),
  recordPharmacovigilanceSubmission: safety
    .input(
      z
        .object({
          id: z.string().min(1),
          branchId: z.string().min(1),
          state: externalState,
          externalReference: z.string().trim().min(1).optional(),
          failureReason: z.string().trim().min(1).optional(),
        })
        .strict()
        .superRefine((value, issue) => {
          if (value.state === 'SUBMITTED' && !value.externalReference)
            issue.addIssue({
              code: 'custom',
              path: ['externalReference'],
              message: 'External reference is required.',
            });
          if (value.state === 'FAILED' && !value.failureReason)
            issue.addIssue({
              code: 'custom',
              path: ['failureReason'],
              message: 'Failure reason is required.',
            });
        })
    )
    .mutation(async ({ ctx, input }) => {
      const organizationId = await requirePvBranch(ctx, input.branchId);
      return ctx.db.$transaction(async (tx) => {
        const db = tx as ScopedDb;
        await bindPvBranch(db, input.branchId);
        const report = await db.pharmacyPharmacovigilanceReport.findFirst({
          where: { id: input.id, branchId: input.branchId, organizationId },
        });
        if (!report) throw new TRPCError({ code: 'NOT_FOUND', message: 'Report not found.' });
        if (!['READY', 'SUBMITTED'].includes(report.state))
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Report must be ready before recording a submission.',
          });
        const isIdempotent =
          report.externalSubmissionState === input.state &&
          report.externalReference ===
            (input.state === 'SUBMITTED' ? input.externalReference : null) &&
          report.externalFailureReason === (input.state === 'FAILED' ? input.failureReason : null);
        if (isIdempotent) return report;
        if (!externalTransitions[report.externalSubmissionState].includes(input.state))
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Invalid external submission transition.',
          });
        const [updated] = await db.pharmacyPharmacovigilanceReport.updateManyAndReturn({
          where: {
            id: report.id,
            branchId: input.branchId,
            organizationId,
            state: report.state,
            externalSubmissionState: report.externalSubmissionState,
          },
          data: {
            externalSubmissionState: input.state,
            externalReference: input.state === 'SUBMITTED' ? input.externalReference : null,
            externalFailureReason: input.state === 'FAILED' ? input.failureReason : null,
          },
        });
        if (!updated)
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Submission state changed; refresh and try again.',
          });
        return updated;
      });
    }),
  exportPharmacovigilanceDrap: safety
    .input(
      z
        .object({ branchId: z.string().min(1), from: z.date(), to: z.date() })
        .strict()
        .refine((v) => v.to >= v.from, { message: 'Invalid date range.' })
    )
    .query(async ({ ctx, input }) => {
      const organizationId = await requirePvBranch(ctx, input.branchId);
      ctx.audit.detail = { category: 'PHARMACY_SAFETY', action: 'drap_export', skipInput: true };
      const reports = await ctx.db.$transaction(async (tx) => {
        const db = tx as ScopedDb;
        await bindPvBranch(db, input.branchId);
        return db.pharmacyPharmacovigilanceReport.findMany({
          where: {
            organizationId,
            branchId: input.branchId,
            occurredAt: { gte: input.from, lte: input.to },
          },
          orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
          include: {
            // DEV-832: the safety export names the patient and keeps age context;
            // CNIC, phone and address stay behind the audited patient-record read.
            patient: { select: { id: true, displayName: true, dateOfBirth: true } },
            medicine: true,
            lot: { include: { batch: true } },
            prescriber: { select: { id: true, name: true, registrationNumber: true } },
          },
        });
      });
      return {
        format: 'DRAP_PHARMACOVIGILANCE_V1' as const,
        from: input.from,
        to: input.to,
        reports: reports.map((report) => ({
          ...report,
          reportState: report.state,
          externalSubmissionState: report.externalSubmissionState,
        })),
      };
    }),
  /**
   * DEV-20: every pharmacy dashboard reads this list, so it never refuses a signed-in member
   * of the licensed workspace. The branches listed are the ones the person reaches: every
   * active branch for the owner or an all-branches holder, otherwise only the active branches
   * they are assigned to (possibly none); holding the operational-reports permission does not widen it. A session that
   * does not belong to this organization gets an empty list.
   */
  branches: auditedProtectedProcedure
    .input(
      z
        .object({ dashboard: z.literal(true) })
        .strict()
        .optional()
    )
    .query(async ({ ctx, input }) => {
      if (!hasModule(ctx.entitlements, 'pharmacy-reports'))
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Pharmacy reports are not licensed.' });
      const organizationId = ctx.entitlements.organizationId;
      const user = ctx.session.user;
      if (!organizationId || !user.id || user.organizationId !== organizationId)
        return { branches: [], organizationId };
      // DEV-505: an operational-report holder reads every branch; a Manager only
      // the branches their reports are scoped to.
      const access = await pharmacyReportAccess(ctx);
      if (input?.dashboard) return dashboardScope(ctx, access);
      const reportBranches = access;
      if (reportBranches === 'ALL' || reportBranches.length)
        return reportScope(ctx, reportBranches);
      const assigned = await assignedRegisterBranchIds(ctx.db, organizationId, user.id);
      if (!assigned.length) return { branches: [], organizationId };
      const branches = await ctx.db.pharmacyBranch.findMany({
        where: { organizationId, active: true, id: { in: assigned } },
        orderBy: { name: 'asc' },
        select: { id: true, name: true, businessDayEndsAtHistory: true },
      });
      return { branches: branches.map(withClientPharmacyDayEnd), organizationId };
    }),
  suppliers: branchReports.query(async ({ ctx }) => {
    const { organizationId } = await scope(ctx);
    return ctx.db.pharmacySupplier.findMany({
      where: { organizationId },
      orderBy: { name: 'asc' },
      select: { id: true, name: true },
    });
  }),
  filterOptions: branchReports
    .input(
      z
        .object({
          dimension: z.enum(['ingredient', 'batch']),
          branchId: z.string().trim().min(1).max(128).optional(),
          selectedId: z.string().trim().min(1).max(128).optional(),
          search: z.string().trim().max(100),
        })
        .strict()
    )
    .query(async ({ ctx, input }) => {
      const { organizationId, branches } = await reportScope(ctx, ctx.reportBranches);
      const branchIds = branches
        .filter((b) => !input.branchId || b.id === input.branchId)
        .map((b) => b.id);
      if (!branchIds.length)
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Branch is outside your report scope.' });

      const limit = 20;
      const match = {
        contains: input.search.replace(/[\\%_]/g, (char) => `\\${char}`),
        mode: 'insensitive' as const,
      };
      // A retained selection uses the same scope as search, even outside the first page.
      const read = async (id?: string) => {
        const take = id ? 1 : limit + 1;
        if (input.dimension === 'ingredient') {
          // Ingredients are catalogue-wide. Lost demand can include medicines never stocked.
          const ingredients = await ctx.db.ingredient.findMany({
            where: { organizationId, ...(id ? { id } : input.search ? { name: match } : {}) },
            select: { id: true, name: true },
            orderBy: { name: 'asc' },
            take,
          });
          return ingredients.map(({ id, name }) => ({ id, label: name }));
        }
        // A manufacturing batch may span branches. Include historic lots without requiring
        // stock on hand, an active medicine or an unexpired batch.
        const batches = await ctx.db.pharmacyManufacturingBatch.findMany({
          where: {
            organizationId,
            lots: { some: { organizationId, branchId: { in: branchIds } } },
            ...(id
              ? { id }
              : input.search
                ? {
                    OR: [{ batchNumber: match }, { medicine: { productName: match } }],
                  }
                : {}),
          },
          select: {
            id: true,
            batchNumber: true,
            expiresAt: true,
            medicine: { select: { productName: true } },
          },
          orderBy: [{ medicine: { productName: 'asc' } }, { batchNumber: 'asc' }, { id: 'asc' }],
          take,
        });
        return batches.map(({ id, batchNumber, expiresAt, medicine }) => ({
          id,
          label: [
            medicine.productName,
            batchPhrase(batchNumber),
            expiresAt ? `Expires ${expiresAt.toISOString().slice(0, 10)}` : EXPIRY_NOT_RECORDED,
          ].join(' · '),
        }));
      };
      const matches = await read();
      const options = matches.slice(0, limit);
      if (input.selectedId && !options.some((item) => item.id === input.selectedId)) {
        options.unshift(...(await read(input.selectedId)));
      }
      return { options, more: matches.length > limit, hasMatches: matches.length > 0 };
    }),
  replenishment: branchReports
    .input(pharmacyReplenishmentReportInput)
    .query(async ({ ctx, input }) => {
      // Existing capability middleware denies before report reads; scope enforces licensing.
      const available = await reportScope(ctx, ctx.reportBranches);
      if (!available.branches.some((branch) => branch.id === input.branchId))
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Branch is outside your report scope.' });
      const financial = await can(
        subjectFromSession(ctx.session!.user),
        'reports:financial',
        undefined,
        {
          db: ctx.db,
          source: 'TRPC',
          ip: ctx.requestMeta.ip,
        }
      );
      const readAt = new Date();
      // The caller's own organisation's days; the screen offers the same days. DEV-958A: each
      // ends at the branch's "day ends at" hour.
      const timeZone = ctx.organization?.timezone;
      const dayEnd = branchDayEnd(available, input.branchId);
      try {
        validatePharmacyReplenishmentReportInput(input, readAt, timeZone, dayEnd);
      } catch {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Invalid replenishment report inputs.',
        });
      }
      try {
        return await readPharmacyReplenishmentReport(
          ctx.db,
          {
            ...input,
            organizationId: available.organizationId,
            authorizedBranchIds: available.branches.map((branch) => branch.id),
            financial,
            timeZone,
            ...pharmacyDayEndField(dayEnd),
          },
          readAt
        );
      } catch {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Replenishment evidence is unavailable for this scope or scenario.',
        });
      }
    }),
  seasonalCalendar: reports.input(seasonalBranch).query(async ({ ctx, input }) => {
    const branchScope = await requireReportBranch(ctx, input.branchId);
    return {
      windows: await listSeasonalWindows(ctx.db, branchScope),
      canEdit:
        ctx.session!.user.role === 'ADMIN' &&
        (await can(subjectFromSession(ctx.session!.user), 'reports:financial', undefined, {
          db: ctx.db,
          source: 'TRPC',
          ip: ctx.requestMeta.ip,
        })),
    };
  }),
  // DEV-74: the seasonal calendar is owner-editable per branch; edits are audited by the
  // procedure's mutation audit and recorded with the acting user on the row.
  saveSeasonalWindow: reports.input(seasonalWindowInput).mutation(async ({ ctx, input }) => {
    await requireFinancialReports(ctx);
    await requireOwnerBranch(ctx, input.branchId);
    try {
      return await saveSeasonalWindow(
        ctx.db,
        {
          organizationId: ctx.entitlements.organizationId,
          branchId: input.branchId,
          actorId: ctx.session!.user.id,
        },
        input
      );
    } catch (error) {
      badRequest(error, 'The seasonal window could not be saved.');
    }
  }),
  deleteSeasonalWindow: reports
    .input(seasonalBranch.extend({ id: z.string().trim().min(1).max(128) }).strict())
    .mutation(async ({ ctx, input }) => {
      await requireFinancialReports(ctx);
      await requireOwnerBranch(ctx, input.branchId);
      try {
        await deleteSeasonalWindow(
          ctx.db,
          { organizationId: ctx.entitlements.organizationId, branchId: input.branchId },
          input.id
        );
      } catch (error) {
        badRequest(error, 'The seasonal window could not be removed.');
      }
      return { deleted: true as const };
    }),
  saltSpikes: reports.input(saltSpikeInput).query(async ({ ctx, input }) => {
    const branchScope = await requireReportBranch(ctx, input.branchId);
    try {
      return await readSaltDemandSpikes(ctx.db, branchScope, input);
    } catch (error) {
      badRequest(error, 'Spike detection is unavailable for this period.');
    }
  }),
  dailyWorkPack: branchReports
    .input(
      filters
        .pick({ branchId: true, from: true, to: true })
        .extend({ asOf: z.iso.datetime({ offset: true }) })
        .strict()
    )
    .query(async ({ ctx, input }) => {
      const available = await reportScope(ctx, ctx.reportBranches);
      const branchIds = input.branchId
        ? [input.branchId]
        : available.branches.map((branch) => branch.id);
      if (
        !branchIds.length ||
        branchIds.some((id) => !available.branches.some((branch) => branch.id === id))
      )
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Branch is outside your report scope.' });
      const user = ctx.session.user;
      const options = { db: ctx.db, source: 'TRPC' as const, ip: ctx.requestMeta.ip };
      const subject = subjectFromSession(user);
      const hasFinancialReports = await can(subject, 'reports:financial', undefined, options);
      let admitted = branchIds;
      if (
        user.role !== 'ADMIN' &&
        (hasFinancialReports || (await can(subject, 'finance:read', undefined, options)))
      ) {
        if (
          available.organizationId !== ctx.organization?.id ||
          (user.organizationId && user.organizationId !== available.organizationId)
        )
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Organization is outside your report scope.',
          });
        const assigned = await assignedRegisterBranchIds(ctx.db, available.organizationId, user.id);
        admitted = branchIds.filter((branch) => assigned.includes(branch));
        if (input.branchId && !admitted.length)
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Branch is outside your report scope.',
          });
      }
      const resolved = {
        ...input,
        branchIds: admitted,
        organizationId: available.organizationId,
        actorId: ctx.session!.user.id,
        financial: hasFinancialReports && admitted.length > 0,
        cashRefundTotalsOnly:
          hasFinancialReports &&
          admitted.length > 0 &&
          (await financeTotalsOnly(ctx.db, reportActor(ctx))),
        timeZone: ctx.organization?.timezone,
        ...reportDayEnds(available, admitted),
      };
      const readAt = new Date();
      try {
        validateDailyWorkPackInput(admitted.length ? resolved : { ...resolved, branchIds }, readAt);
      } catch {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Invalid report period or as-of time.',
        });
      }
      if (!admitted.length) return emptyPharmacyDailyWorkPack(resolved, readAt);
      return readPharmacyDailyWorkPack(ctx.db, resolved, readAt);
    }),
  catalog: branchReports.query(async ({ ctx }) => ({
    reports: pharmacyReportCatalog(),
    visualModules: await visualModules(ctx),
    currency:
      ctx.organization?.id === ctx.entitlements.organizationId
        ? (ctx.organization?.currency ?? null)
        : null,
    metrics: PHARMACY_METRIC_CONTRACT,
    permissions: {
      operational: true,
      owner: ctx.session!.user.role === 'ADMIN',
      financial: await can(subjectFromSession(ctx.session!.user), 'reports:financial', undefined, {
        db: ctx.db,
      }),
    },
  })),
  branchComparison: reports
    .input(
      z
        .object({
          from: z.iso.date(),
          to: z.iso.date(),
          dashboard: z.literal(true).optional(),
          branchIds: z.array(z.string().min(1).max(128)).min(1).optional(),
          dashboardDemandPeriod: z.literal(true).optional(),
        })
        .strict()
        .refine((input) => !input.dashboardDemandPeriod || input.dashboard, {
          message: 'Selected demand dates require dashboard scope.',
        })
        .refine((input) => input.from <= input.to, {
          message: 'The report start date must not be after the end date.',
        })
        .refine(
          (input) =>
            (Date.parse(input.to) - Date.parse(input.from)) / 86_400_000 + 1 <=
            MAX_PHARMACY_REPORT_DAYS,
          {
            message: `Interactive pharmacy reports are limited to ${MAX_PHARMACY_REPORT_DAYS} days.`,
          }
        )
    )
    .query(async ({ ctx, input }) => {
      await requireFinancialReports(ctx);
      if (input.dashboard && ctx.session.user.role !== 'ADMIN')
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Owner access is required.' });
      const available = input.dashboard
        ? await dashboardScope(ctx, await pharmacyReportAccess(ctx), true)
        : await reportScope(ctx, await financialReaderBranches(ctx));
      const branches = input.branchIds
        ? available.branches.filter((branch) => input.branchIds!.includes(branch.id))
        : available.branches;
      if (
        (ctx.session.user.role !== 'ADMIN' && !branches.length) ||
        (input.branchIds && branches.length !== new Set(input.branchIds).size)
      )
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Branch is outside your report scope.' });
      // The RSC tenant facade otherwise gives each statement its own transaction, losing
      // the transaction-local branch context before the khata ledger is read.
      return ctx.db.$transaction((tx) =>
        readPharmacyBranchComparison(tx as typeof ctx.db, {
          ...(input.dashboard ? { dashboardAt: new Date() } : {}),
          ...(input.dashboardDemandPeriod ? { dashboardDemandPeriod: true as const } : {}),
          branches,
          from: input.from,
          to: input.to,
          timeZone: ctx.organization?.timezone,
        })
      );
    }),
  // DEV-14: suggestions only. Reads completed receipts for one in-scope branch; writes nothing.
  staffingSuggestions: reports
    .input(
      z
        .object({
          branchId: z.string().trim().min(1).max(128),
          from: z.iso.date(),
          to: z.iso.date(),
          receiptsPerStaffHour: z
            .number()
            .int()
            .min(STAFFING_LIMITS.receiptsPerStaffHour.min)
            .max(STAFFING_LIMITS.receiptsPerStaffHour.max)
            .default(DEFAULT_STAFFING_CONFIG.receiptsPerStaffHour),
          minimumStaff: z
            .number()
            .int()
            .min(STAFFING_LIMITS.minimumStaff.min)
            .max(STAFFING_LIMITS.minimumStaff.max)
            .default(DEFAULT_STAFFING_CONFIG.minimumStaff),
        })
        .strict()
    )
    .query(async ({ ctx, input }) => {
      const available = await ownerScope(ctx);
      if (!available.branches.some((branch) => branch.id === input.branchId))
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Branch is outside your report scope.' });
      try {
        return await readStaffingSuggestions(ctx.db, available.organizationId, {
          branchId: input.branchId,
          from: input.from,
          to: input.to,
          timeZone: ctx.organization?.timezone,
          ...pharmacyDayEndField(branchDayEnd(available, input.branchId)),
          config: {
            receiptsPerStaffHour: input.receiptsPerStaffHour,
            minimumStaff: input.minimumStaff,
          },
        });
      } catch (error) {
        if (error instanceof StaffingSuggestionError)
          throw new TRPCError({ code: 'BAD_REQUEST', message: error.message });
        throw error;
      }
    }),
  /**
   * CSV of a Reports screen table for the current filters. reports:financial is enforced here,
   * not only by the hidden button; every attempt (allowed or denied) is audited.
   */
  exportCsv: reports.input(reportExport).query(async ({ ctx, input }) => {
    annotateAudit(ctx, {
      category: 'PHARMACY',
      operation: 'READ',
      action: 'report_csv_export',
      description: `Pharmacy ${input.report} report CSV export`,
      targetType: 'PharmacyReport',
      targetId: input.report,
      metadata: {
        report: input.report,
        from: input.from,
        to: input.to,
        branchId: input.branchId ?? null,
        ...reportDimensions(input),
      },
    });
    await requireFinancialReports(ctx);
    if (input.from > input.to)
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid report period.' });
    if ((Date.parse(input.to) - Date.parse(input.from)) / 86_400_000 + 1 > MAX_PHARMACY_REPORT_DAYS)
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Interactive pharmacy reports are limited to ${MAX_PHARMACY_REPORT_DAYS} days.`,
      });
    if (input.report !== 'period-summary' && ctx.session!.user.role !== 'ADMIN')
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Owner access is required.' });
    const dimensions = reportDimensions(input);
    if (input.report === 'branch-comparison' && (input.branchId || Object.keys(dimensions).length))
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Branch comparison only accepts dates.',
      });

    // An administrator may have a limited assignment. Apply the same branch reach,
    // business-day history and workspace clock as the interactive readers.
    const reportBranches = await financialReaderBranches(ctx);
    const available = await reportScope(ctx, reportBranches);
    const branchIds = input.branchId ? [input.branchId] : available.branches.map(({ id }) => id);
    if (
      !branchIds.length ||
      (input.branchId && !available.branches.some(({ id }) => id === input.branchId))
    )
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Branch is outside your report scope.' });
    const branchScope = input.branchId
      ? (available.branches.find((branch) => branch.id === input.branchId)?.name ?? input.branchId)
      : 'All available branches';
    const generatedAt = new Date();
    const base = {
      currency: reportCurrency(ctx),
      from: input.from,
      to: input.to,
      generatedAt,
      ...dimensions,
    } satisfies Omit<ReportCsvContext, 'branchScope'>;
    let content: string;
    let rowCount: number;
    if (input.report === 'period-summary') {
      try {
        validatePharmacyReportFilters({ ...dimensions, from: input.from, to: input.to, branchIds });
      } catch (error) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: error instanceof Error ? error.message : 'Invalid report filters.',
        });
      }
      const cashRefunds = await cashRefundScope(ctx.db, reportActor(ctx), branchIds);
      // Reader or SQL failures stay INTERNAL_SERVER_ERROR so the route answers a generic 500.
      const result = await ctx.db.$transaction((tx) =>
        readPharmacyOwnerCommandCentre(
          tx,
          {
            ...dimensions,
            from: input.from,
            to: input.to,
            branchIds,
            timeZone: ctx.organization?.timezone,
            ...reportDayEnds(available, branchIds),
          },
          undefined,
          undefined,
          cashRefunds
        )
      );
      // DEV-505: the safety queue counts the whole business, even on a filtered report.
      const metrics =
        reportBranches === 'ALL' ? result.metrics : { ...result.metrics, safetyQueue: null };
      content = periodSummaryCsv(metrics, {
        ...base,
        branchScope,
        branchSelected: !!input.branchId,
        cashRefundCoverage: result.metricScopes?.cashRefunds?.coverage,
      });
      rowCount = periodSummaryRows(metrics, !!input.branchId).length + 1;
    } else if (input.report === 'branch-comparison') {
      const comparison = await ctx.db.$transaction((tx) =>
        readPharmacyBranchComparison(tx as typeof ctx.db, {
          branches: available.branches,
          timeZone: ctx.organization?.timezone,
          from: input.from,
          to: input.to,
        })
      );
      content = branchComparisonCsv(comparison, { ...base, branchScope });
      rowCount = comparison.rows.length;
    } else {
      const advice = await readExpiryAdvice(ctx.db, {
        organizationId: available.organizationId,
        timeZone: ctx.organization?.timezone,
        branchIds,
        ...dimensions,
      });
      content = expiryAdviceCsv(advice, available.branches, {
        ...base,
        branchScope,
      });
      rowCount = advice.length;
    }
    annotateAudit(ctx, { metadata: { branchIds, rowCount } });
    return {
      filename: `pharmacy-${input.report}-${input.from}-to-${input.to}.csv`,
      contentType: 'text/csv; charset=utf-8',
      content,
    };
  }),
  repeatPurchasing: reports
    .input(
      filters
        .pick({ branchId: true, from: true, to: true })
        .extend({ asOf: z.iso.datetime({ offset: true }) })
        .strict()
    )
    .query(async ({ ctx, input }) => {
      const scoped = { ...(await financialReportFilters(ctx, input)), asOf: input.asOf };
      try {
        validateRepeatFilters(scoped, new Date(), ctx.organization?.timezone);
      } catch (error) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: error instanceof Error ? error.message : 'Invalid cohort window.',
        });
      }
      return readRepeatPurchasing(
        ctx.db,
        ctx.entitlements.organizationId,
        scoped,
        ctx.organization?.timezone
      );
    }),
  ownerWatch: branchReports
    .input(
      z
        .object({
          section: z.enum(['work', 'suppliers', 'customers', 'approvals']),
          branchId: z.string().min(1).max(128).optional(),
        })
        .strict()
    )
    .query(async ({ ctx, input }): Promise<WatchRow[]> => {
      const scope = await dashboardScope(ctx, ctx.reportBranches);
      const selected = input.branchId
        ? scope.branches.filter((b) => b.id === input.branchId)
        : scope.branches;
      if (input.section === 'approvals' && input.branchId && !selected.length)
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Branch is outside your dashboard scope.',
        });
      if (!selected.length) return [];
      const now = new Date(),
        periods = dashboardPeriods(selected, ctx.organization?.timezone, now);
      const user = ctx.session!.user;
      const subject = subjectFromSession(user);
      const env = { db: ctx.db, source: 'TRPC' as const, ip: ctx.requestMeta?.ip ?? null };
      const financial = await can(subject, 'reports:financial', undefined, env);
      const branch = input.branchId;
      const link = (path: string, key = 'branch') =>
        branch ? `${path}?${new URLSearchParams({ [key]: branch })}` : path;
      if (input.section === 'approvals')
        return readDashboardApprovals(
          ctx,
          selected.map((b) => b.id),
          branch
        );
      if (input.section === 'work') {
        const purchasing =
          hasModule(ctx.entitlements, 'pharmacy-procurement') &&
          (await can(subject, 'pharmacy:procurement', undefined, env));
        const access = {
          inventory:
            hasModule(ctx.entitlements, 'pharmacy-inventory') &&
            (await can(subject, 'pharmacy:inventory', undefined, env)),
          counter:
            hasModule(ctx.entitlements, 'pharmacy-counter') &&
            (await can(subject, 'pharmacy:counter', undefined, env)),
          // Purchase decisions load independently with the other approval queues.
          purchasing: false,
          controlled: purchasing && financial && scope.owner,
          includeUnscoped: !branch && scope.owner,
        };
        const rows = await readOpenWork(
          ctx.db,
          { organizationId: scope.organizationId, actorId: user.id },
          periods,
          access,
          now
        );
        return rows.map((row) => ({
          ...row,
          href: link(row.href, row.href === '/pharmacy/counter' ? 'branchId' : 'branch'),
        }));
      }
      if (!financial) return [];
      if (input.section === 'suppliers') {
        if (
          !hasModule(ctx.entitlements, 'pharmacy-finance') ||
          !(await canAccessPharmacyFinance(user, env))
        )
          return [];
        const r = await readSupplierPosition(ctx.db, scope.organizationId, periods, now);
        const href = link('/pharmacy/accounts/ap-aging');
        const balances = r.balances.length
          ? r.balances
          : [
              {
                currency: ctx.organization?.currency ?? undefined,
                total: r.complete ? 0 : null,
                overdue: r.complete ? 0 : null,
              },
            ];
        return [
          ...balances.flatMap((b) => [
            {
              label: 'Owed to suppliers',
              value: b.total,
              currency: b.currency,
              period: 'Outstanding supplier bills today',
              group: 'owed' as const,
              href,
            },
            {
              label: 'Overdue to suppliers',
              value: b.overdue,
              currency: b.currency,
              period: 'Past the bill due date',
              group: 'owed' as const,
              href,
            },
          ]),
          {
            label: 'Supplier bills due this week',
            value: r.due,
            period: 'Today through Sunday',
            href,
            group: 'attention',
          },
        ];
      }
      if (!hasModule(ctx.entitlements, 'pharmacy-counter')) return [];
      const r = await readCustomerPosition(ctx.db, scope.organizationId, periods, user.id, now);
      const href = link('/pharmacy/khata', 'branchId');
      return [
        {
          label: 'Owed by customers',
          value: r?.total ?? null,
          currency: ctx.organization?.currency ?? undefined,
          period: 'Outstanding khata balances now',
          href,
          group: 'owed',
        },
        {
          label: 'Overdue from customers',
          value: r?.overdue ?? null,
          currency: ctx.organization?.currency ?? undefined,
          period: 'Unsettled past-due credit now',
          href,
          group: 'owed',
        },
        {
          label: 'Customer credit overdue',
          value: r?.count ?? null,
          period: 'Accounts overdue now',
          href,
          group: 'attention',
        },
      ];
    }),
  dashboardTrade: branchReports.input(dashboardPeriodInput).query(async ({ ctx, input }) => {
    await requireFinancialReports(ctx);
    const available = await dashboardScope(ctx, ctx.reportBranches, true);
    const branches = available.branches.filter((b) => !input.branchId || b.id === input.branchId);
    if (!branches.length)
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Branch is outside your dashboard scope.',
      });
    const cashRefunds = await cashRefundScope(
      ctx.db,
      reportActor(ctx),
      branches.map((b) => b.id)
    );
    return readDashboardTrade(
      ctx.db,
      available.organizationId,
      dashboardPeriods(branches, ctx.organization?.timezone),
      input,
      ...(cashRefunds === undefined ? [] : [cashRefunds])
    );
  }),
  dailyTrade: branchReports
    .input(
      z
        .object({
          days: z.number().int().min(1).max(30),
          branchId: z.string().min(1).max(128).optional(),
        })
        .strict()
    )
    .query(async ({ ctx, input }) => {
      await requireFinancialReports(ctx);
      const available = await dashboardScope(ctx, ctx.reportBranches, true);
      const branches = available.branches.filter((b) => !input.branchId || b.id === input.branchId);
      if (!branches.length)
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Branch is outside your dashboard scope.',
        });
      const org = await ctx.db.organization.findUniqueOrThrow({
        where: { id: available.organizationId },
        select: { createdAt: true },
      });
      const restricted = await financeTotalsOnly(ctx.db, reportActor(ctx));
      const daily = await readDailyTrade(
        ctx.db,
        available.organizationId,
        dashboardPeriods(branches, ctx.organization?.timezone),
        input.days,
        org.createdAt
      );
      return restricted
        ? daily.map(({ date, salesMinor, marginMinor }) => ({ date, salesMinor, marginMinor }))
        : daily;
    }),
  ownerTrading: branchReports
    .input(
      z
        .object({
          section: z.enum([
            'summary',
            'days',
            'hours',
            'payments',
            'branches',
            'medicines',
            'profits',
            'stock',
            'expiry',
          ]),
          branchId: z.string().min(1).max(128).optional(),
        })
        .strict()
    )
    .query(async ({ ctx, input }) => {
      const financial = await can(
        subjectFromSession(ctx.session!.user),
        'reports:financial',
        undefined,
        { db: ctx.db }
      );
      const available = await dashboardScope(ctx, ctx.reportBranches, financial);
      const branches = input.branchId
        ? available.branches.filter((b) => b.id === input.branchId)
        : available.branches;
      if (input.branchId && !branches.length)
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Branch is outside your dashboard scope.',
        });
      const at = new Date();
      return readOwnerTrading(
        ctx.db,
        available.organizationId,
        dashboardPeriods(branches, ctx.organization?.timezone, at),
        input.section,
        financial,
        financial && available.wholeBusiness && !input.branchId
          ? { timeZone: ctx.organization?.timezone, at }
          : undefined
      );
    }),
  commandCentre: branchReports
    .input(filters.extend({ dashboard: z.literal(true).optional() }))
    .query(async ({ ctx, input }) => {
      const actor = reportActor(ctx);
      const reportBranches = ctx.reportBranches;
      const available = input.dashboard
        ? await dashboardScope(ctx, reportBranches)
        : await reportScope(ctx, reportBranches);
      const branchIds = input.branchId
        ? [input.branchId]
        : available.branches.map((branch) => branch.id);
      if (
        !branchIds.length ||
        branchIds.some((id) => !available.branches.some((branch) => branch.id === id))
      )
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'One or more branches are outside your report scope.',
        });
      try {
        const financial = await can(
          subjectFromSession(ctx.session!.user),
          'reports:financial',
          undefined,
          { db: ctx.db }
        );
        const ledger =
          input.dashboard &&
          financial &&
          ctx.organization?.currency &&
          hasModule(ctx.entitlements, 'pharmacy-finance') &&
          (await canReadPharmacyLedger(ctx))
            ? { organizationId: available.organizationId, currency: ctx.organization.currency }
            : undefined;
        // Khata's branch context is transaction-local; keep it and all report reads together.
        const bounds = {
          ...input,
          branchIds,
          timeZone: ctx.organization?.timezone,
          ...reportDayEnds(available, branchIds),
        };
        const cashRefunds = financial ? await cashRefundScope(ctx.db, actor, branchIds) : undefined;
        const result = await ctx.db.$transaction((tx) =>
          cashRefunds !== undefined
            ? readPharmacyOwnerCommandCentre(
                tx,
                bounds,
                input.dashboard ? new Date() : undefined,
                ledger,
                cashRefunds
              )
            : input.dashboard
              ? readPharmacyOwnerCommandCentre(tx, bounds, new Date(), ledger)
              : readPharmacyOwnerCommandCentre(tx, bounds)
        );
        const metrics = financial
          ? result.metrics
          : {
              ...result.metrics,
              ...(input.dashboard
                ? {
                    expiryValueMinor30: null,
                    expiryValueMinor60: null,
                    expiryValueMinor90: null,
                    expiryValueMinor180: null,
                  }
                : {}),
              salesMinor: null,
              marginMinor: null,
              cashMinor: null,
              cashVarianceMinor: null,
              refundsMinor: null,
              accountsPayableMinor: null,
              accountsReceivableMinor: null,
              khataAgingMinor: null,
            };
        return {
          ...result,
          permissions: { operational: true, financial },
          // DEV-505: the safety queue is counted across the whole organization, so a
          // branch-scoped reader (a Manager) is not shown other branches' activity.
          metrics:
            input.dashboard && (input.branchId || !('owner' in available && available.owner))
              ? { ...metrics, openRecalls: null, safetyQueue: null }
              : reportBranches === 'ALL'
                ? metrics
                : { ...metrics, safetyQueue: null },
        };
      } catch (error) {
        if (input.dashboard) {
          // Driver messages and metadata may contain SQL arguments. Log only the error type and code.
          const code = error instanceof Error && 'code' in error ? error.code : undefined;
          console.error('[pharmacyReports.commandCentre] dashboard read failed', {
            error: error instanceof Error ? error.constructor.name : 'UnknownError',
            code:
              typeof code === 'string' && /^(?:P\d{4}|[0-9A-Z]{5})$/.test(code) ? code : undefined,
          });
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Dashboard figures could not be loaded.',
          });
        }
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: error instanceof Error ? error.message : 'Invalid report filters.',
        });
      }
    }),
  anomalySignals: reports.input(filters).query(async ({ ctx, input }) => {
    const bounded = await financialReportFilters(ctx, input);
    const totalsOnly = await financeTotalsOnly(ctx.db, reportActor(ctx));
    const signals = await readPharmacyAnomalySignals(ctx.db, {
      ...bounded,
      timeZone: ctx.organization?.timezone,
    });
    return totalsOnly ? signals.filter((row) => !isCashRefundSignal(row)) : signals;
  }),
  expiryAdvice: reports.input(filters).query(async ({ ctx, input }) => {
    const bounded = await financialReportFilters(ctx, input);
    return readExpiryAdvice(ctx.db, {
      timeZone: ctx.organization?.timezone,
      organizationId: ctx.entitlements.organizationId,
      branchIds: bounded.branchIds,
      ...reportDimensions(input),
    });
  }),
  proposeExpiryReturn: reports
    .input(
      z
        .object({
          branchId: z.string().trim().min(1).max(128),
          lotId: z.string().trim().min(1).max(128),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      await requireFinancialReports(ctx);
      await requireOwnerBranch(ctx, input.branchId);
      return proposeExpiryReturn(
        ctx.db,
        {
          timeZone: ctx.organization?.timezone,
          organizationId: ctx.entitlements.organizationId,
          branchId: input.branchId,
          actorId: ctx.session!.user.id,
        },
        input.lotId
      );
    }),
  packAuthenticationFlags: reports.input(filters).query(async ({ ctx, input }) => {
    if (ctx.session.user.role !== 'ADMIN')
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Owner access is required.' });
    const resolved = await financialReportFilters(ctx, input);
    return readPackAuthenticationFlags(ctx.db, resolved.branchIds, {
      organizationId: ctx.entitlements.organizationId,
      ...reportDimensions(input),
    });
  }),
  acknowledgePackAuthenticationFlag: reports
    .input(anomalyDecision)
    .mutation(async ({ ctx, input }) => {
      await requireFinancialReports(ctx);
      await requireOwnerBranch(ctx, input.branchId);
      await acknowledgePackAuthenticationFlag(ctx.db, {
        organizationId: ctx.entitlements.organizationId,
        branchId: input.branchId,
        scanId: input.signalId,
        actorId: ctx.session!.user.id,
        reason: input.reason,
      });
      return { acknowledged: true };
    }),
  refreshAnomalies: reports.input(filters).mutation(async ({ ctx, input }) => {
    if (ctx.session.user.role !== 'ADMIN')
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Owner access is required.' });
    const bounded = await financialReportFilters(ctx, input);
    return refreshPharmacyAnomalySignals(
      ctx.db,
      { ...bounded, timeZone: ctx.organization?.timezone },
      ctx.session!.user.id
    );
  }),
  acknowledgeAnomaly: reports.input(anomalyDecision).mutation(async ({ ctx, input }) => {
    await requireFinancialReports(ctx);
    await requireOwnerBranch(ctx, input.branchId);
    const updated = await acknowledgePharmacyAnomalySignal(ctx.db, {
      ...input,
      actorId: ctx.session!.user.id,
    });
    annotateAudit(ctx, { targetType: 'PharmacyAnomalySignal', targetId: updated.id });
    return updated;
  }),
  snoozeAnomaly: reports.input(anomalySnooze).mutation(async ({ ctx, input }) => {
    await requireFinancialReports(ctx);
    await requireOwnerBranch(ctx, input.branchId);
    const updated = await snoozePharmacyAnomalySignal(ctx.db, {
      ...input,
      actorId: ctx.session!.user.id,
      snoozedUntil: new Date(input.snoozedUntil),
    });
    annotateAudit(ctx, { targetType: 'PharmacyAnomalySignal', targetId: updated.id });
    return updated;
  }),
  digestOverview: reports.query(async ({ ctx }) => {
    await requireFinancialReports(ctx);
    const available = await ownerScope(ctx);
    if (ctx.session!.user.role !== 'ADMIN')
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Owner access is required.' });
    const reached = available.branches.map((branch) => branch.id);
    const restricted = await financeTotalsOnly(ctx.db, reportActor(ctx));
    const [settings, history] = await Promise.all([
      ctx.db.pharmacyOwnerDigestSetting.findMany({
        where: { userId: ctx.session!.user.id, branchId: { in: reached } },
        orderBy: { branch: { name: 'asc' } },
        select: {
          branchId: true,
          enabled: true,
          timeMinutes: true,
          nextDueAt: true,
          branch: { select: { name: true } },
        },
      }),
      ctx.db.pharmacyOwnerDigestCapture.findMany({
        where: { userId: ctx.session!.user.id, branchId: { in: reached } },
        orderBy: { capturedAt: 'desc' },
        take: 30,
        select: {
          id: true,
          branchId: true,
          businessDate: true,
          rendered: !restricted,
          metrics: restricted,
          capturedAt: true,
          branch: { select: { name: true } },
        },
      }),
    ]);
    return {
      branches: available.branches,
      settings,
      history: history.map(({ metrics, ...capture }) => ({
        ...capture,
        rendered: restricted ? financeDigestHistory(metrics) : capture.rendered,
      })),
      channels: {
        capture: { enabled: true },
        whatsapp: { enabled: false, configured: new WhatsAppChannel().configured },
      },
    };
  }),
  updateDigestSetting: reports.input(digestSetting).mutation(async ({ ctx, input }) => {
    await requireFinancialReports(ctx);
    const available = await ownerScope(ctx);
    if (ctx.session!.user.role !== 'ADMIN')
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Owner access is required.' });
    if (!available.branches.some((branch) => branch.id === input.branchId))
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Branch is outside your report scope.' });
    const [hours, minutes] = input.time.split(':').map(Number);
    const timeMinutes = hours * 60 + minutes;
    const organization = await ctx.db.organization.findUnique({
      where: { id: available.organizationId },
      select: { timezone: true },
    });
    if (!organization) throw new TRPCError({ code: 'NOT_FOUND', message: 'Workspace not found.' });
    const scope = {
      organizationId: available.organizationId,
      userId: ctx.session.user.id,
      branchId: input.branchId,
    };
    return ctx.db.$transaction(async (tx) => {
      const key = JSON.stringify(['owner-digest', scope]);
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
      const where = { organizationId_userId_branchId: scope };
      const select = { branchId: true, enabled: true, timeMinutes: true, nextDueAt: true } as const;
      const current = await tx.pharmacyOwnerDigestSetting.findUnique({ where, select });
      // The scheduler owns an existing due time. Resubmitting the same schedule
      // must never move a pending delivery to tomorrow.
      if (
        current &&
        current.enabled === input.enabled &&
        current.timeMinutes === timeMinutes &&
        (current.nextDueAt !== null) === input.enabled
      )
        return current;
      const schedule = {
        enabled: input.enabled,
        timeMinutes,
        nextDueAt: input.enabled
          ? nextDigestDueAt(new Date(), organization.timezone, timeMinutes)
          : null,
      };
      return tx.pharmacyOwnerDigestSetting.upsert({
        where,
        update: schedule,
        create: { ...scope, ...schedule },
        select,
      });
    });
  }),
  getPreferences: branchReports.query(async ({ ctx }) => {
    const user = await ctx.db.user.findUnique({
      where: { id: ctx.session!.user.id },
      select: { preferences: true },
    });
    const fallback = pharmacyDashboardDefault(ctx.session!.user.role);
    const raw =
      user?.preferences && typeof user.preferences === 'object' && !Array.isArray(user.preferences)
        ? (user.preferences as Record<string, unknown>).pharmacyDashboard
        : undefined;
    const parsed = preference.safeParse(raw);
    return parsed.success ? parsed.data : fallback;
  }),
  updatePreferences: branchReports.input(preference).mutation(async ({ ctx, input }) => {
    const userId = ctx.session.user.id;
    const organizationId = ctx.entitlements.organizationId;
    return ctx.db.$transaction(async (tx) => {
      // Compare and merge on the locked row so concurrent retries see the saved layout.
      const [user] = await tx.$queryRaw<{ preferences: unknown }[]>`
        SELECT preferences FROM users
        WHERE id=${userId} AND "organizationId"=${organizationId} FOR NO KEY UPDATE`;
      if (!user) throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found.' });
      const base =
        user.preferences && typeof user.preferences === 'object' && !Array.isArray(user.preferences)
          ? (user.preferences as Record<string, unknown>)
          : {};
      if (!isDeepStrictEqual(base.pharmacyDashboard, input)) {
        await tx.user.update({
          where: { id: userId, organizationId },
          data: { preferences: { ...base, pharmacyDashboard: input } },
        });
      }
      return input;
    });
  }),
});
