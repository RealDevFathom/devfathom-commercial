import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { Prisma } from '@/generated/prisma/client';
import { can, subjectFromSession } from '@/lib/abac';
import { operationalFinanceSource } from '@/lib/module-catalog';
import { hasModule } from '@/lib/entitlements';
import { canReadPharmacyLedger } from '@/lib/pharmacy/finance-access';
import { reachedBranchIds } from '@/lib/pharmacy/finance-branch-reach';
import { projectProfitAndLoss } from '@/lib/pharmacy/accounts/profit-loss';
import { readPaymentsReport, readPurchasingReport } from '@/lib/restaurant/reports';
import { workspaceDateRange, workspaceToday } from '@/lib/timezone';
import { adminProcedure, router, type TRPCContext } from '../trpc';
import { availableReportBranches } from './restaurant-reports';

type Figure = { label: string; amount: string; currency: string };
type Activity = { figures: Figure[]; coverage: string; href: string };
type Scope = { branchId: string; from: string; to: string };

// Cash, sales, invoices and commitments are different measures of overlapping
// activity. Project source figures without copying them to Transaction or
// adding them to the workspace income total.
async function restaurantActivity(
  ctx: TRPCContext,
  scope: Scope,
  sales: boolean,
  purchasing: boolean
): Promise<Activity> {
  const { branchId, from, to } = scope;
  const range = { branchIds: [branchId], from, to };
  const currency = ctx.organization!.currency;
  const figures: Figure[] = [];
  const notes: string[] = [];
  const add = (label: string, amount: string) => figures.push({ label, amount, currency });
  if (sales) {
    const report = await readPaymentsReport(ctx.db, range);
    const { closedDayCount, expectedDayCount } = report.freshness;
    notes.push(`${closedDayCount} of ${expectedDayCount} business days closed.`);
    if (closedDayCount > 0) {
      add('Net sales', report.netSales);
      add('Refunds', report.refundTotal);
      for (const tender of report.tenders)
        add(tender.tenderType.replaceAll('_', ' ') + ' payments', tender.amount);
      add('Expected cash', report.cashExpected);
      if (report.cashCountCoverage.status === 'COMPLETE') {
        add('Counted cash', report.cashCounted);
        add('Cash variance', report.cashVariance);
      } else notes.push('Cash counts are incomplete.');
    }
  }
  if (purchasing) {
    const report = await readPurchasingReport(ctx.db, range);
    add('Goods received', report.receivedSupplierSpend);
    notes.push(`${report.receiptCount} goods receipts.`);
  }
  notes.push('Amounts use the current workspace currency.');
  return {
    figures,
    coverage: notes.join(' '),
    href: '/restaurant/reports?' + new URLSearchParams({ branch: branchId, from, to }),
  };
}

type Movement = {
  currency: string;
  accountCode: string;
  debit: bigint;
  credit: bigint;
  purchases: bigint;
  payments: bigint;
};

export function pharmacyFigures(totals: Movement[]): Figure[] {
  const figures: Figure[] = [];
  const profit = projectProfitAndLoss(totals);
  for (const currency of new Set(totals.map((t) => t.currency))) {
    const add = (label: string, minor: bigint | string) =>
      figures.push({
        label,
        amount: new Prisma.Decimal(minor.toString()).dividedBy(100).toFixed(2),
        currency,
      });
    const pnl = profit.find((p) => p.currency === currency);
    if (pnl) {
      add('Net revenue', pnl.netRevenueMinor);
      add('Posted expenses', pnl.postedExpensesMinor);
      if (pnl.classificationCoverage === 'mapped') add('Posted profit', pnl.netProfitMinor);
    }
    const entries = totals.filter((t) => t.currency === currency);
    const cash = entries.filter((t) => t.accountCode === 'CASH' || t.accountCode === 'BANK');
    add(
      'Net cash and bank movement',
      cash.reduce((sum, t) => sum + t.debit - t.credit, BigInt(0))
    );
    add(
      'Goods received',
      entries.reduce((sum, t) => sum + t.purchases, BigInt(0))
    );
    add(
      'Supplier payments',
      entries.reduce((sum, t) => sum + t.payments, BigInt(0))
    );
  }
  return figures;
}

async function pharmacyActivity(ctx: TRPCContext, scope: Scope): Promise<Activity> {
  const { branchId, from, to } = scope;
  const period = workspaceDateRange(from, to, ctx.organization!.timezone);
  // Sign each journal leg, including reversals. A receipt contributes its
  // accrual leg only. An AP credit set-off is not a supplier cash payment.
  const totals = await ctx.db.$queryRaw<Movement[]>(Prisma.sql`
    SELECT e.currency::text AS currency, l."accountCode"::text AS "accountCode",
      COALESCE(SUM(l."amountMinor") FILTER (WHERE l.side='DEBIT'),0)::bigint AS debit,
      COALESCE(SUM(l."amountMinor") FILTER (WHERE l.side='CREDIT'),0)::bigint AS credit,
      COALESCE(SUM(CASE WHEN l.side='CREDIT' THEN l."amountMinor" ELSE -l."amountMinor" END)
        FILTER (WHERE e."sourceKind"='PHARMACY_GOODS_RECEIPT' AND l."accountCode"='GOODS_RECEIVED_ACCRUAL'),0)::bigint AS purchases,
      COALESCE(SUM(CASE WHEN l.side='DEBIT' THEN l."amountMinor" ELSE -l."amountMinor" END)
        FILTER (WHERE e."sourceKind"='PHARMACY_BOOKKEEPING_TRANSACTION' AND l."accountCode"='ACCOUNTS_PAYABLE'),0)::bigint AS payments
    FROM finance_journal_lines l JOIN finance_journal_entries e
      ON e."organizationId"=l."organizationId" AND e.id=l."entryId"
    WHERE l."organizationId"=${ctx.entitlements.organizationId} AND l."branchId"=${branchId}
      AND e."occurredAt">=${period.from} AND e."occurredAt"<${period.to}
    GROUP BY e.currency,l."accountCode" ORDER BY e.currency::text,l."accountCode"`);
  return {
    figures: pharmacyFigures(totals),
    coverage: totals.length
      ? 'Posted journal entries only. Reversals are included.'
      : 'No journal entries posted for this branch in this period.',
    href:
      '/pharmacy/accounts/balance-sheet?' + new URLSearchParams({ branch: branchId, cutoff: to }),
  };
}

export async function operationalSummary(ctx: TRPCContext, branchId?: string) {
  const { organization, entitlements, session } = ctx;
  const user = session?.user;
  if (
    !organization ||
    !user ||
    user.role !== 'ADMIN' ||
    organization.id !== entitlements.organizationId ||
    user.organizationId !== organization.id ||
    !hasModule(entitlements, 'finance')
  )
    throw new TRPCError({ code: 'FORBIDDEN' });
  const granted = (key: string) => hasModule(entitlements, key);
  const to = workspaceToday(organization.timezone);
  const from = to.slice(0, 7) + '-01';
  let branches: { id: string; name: string }[];
  let read: (scope: Scope) => Promise<Activity>;
  const source = operationalFinanceSource(entitlements);
  if (source === 'restaurant') {
    const options = { db: ctx.db, source: 'TRPC' as const, ip: ctx.requestMeta.ip };
    const subject = subjectFromSession(user);
    const sales =
      granted('restaurant-pos') && (await can(subject, 'reports:financial', undefined, options));
    const purchases =
      granted('restaurant-purchasing') &&
      (await can(subject, 'reports:operational', undefined, options));
    if (!sales && !purchases) return null;
    branches = (await availableReportBranches(ctx)).branches.map(({ id, name }) => ({ id, name }));
    read = (scope) => restaurantActivity(ctx, scope, sales, purchases);
  } else if (source === 'pharmacy' && (await canReadPharmacyLedger(ctx))) {
    const organizationId = organization.id;
    const ids = await reachedBranchIds(ctx.db, { organizationId, actorId: user.id });
    branches = await ctx.db.pharmacyBranch.findMany({
      where: { organizationId, active: true, id: { in: ids } },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
    read = (scope) => pharmacyActivity(ctx, scope);
  } else return null;
  const branch = branchId === undefined ? branches[0] : branches.find((b) => b.id === branchId);
  if (!branch) {
    if (branchId !== undefined)
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Branch is outside your report scope.' });
    return null;
  }
  return { branches, branch, from, to, ...(await read({ branchId: branch.id, from, to })) };
}

export const operationalFinanceRouter = router({
  summary: adminProcedure
    .input(z.object({ branchId: z.string().min(1).max(200).optional() }).strict())
    .query(({ ctx, input }) => operationalSummary(ctx, input.branchId)),
});
