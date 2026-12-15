import {
  PHARMACY_FINANCE_READ,
  PHARMACY_FINANCE_MANAGE,
  type PharmacyFinanceAction,
} from '@/lib/abac/pharmacy-finance-actions';
import { hasModule } from '@/lib/entitlements';
import { isSessionUsable } from '@/lib/auth/session-state';
import { TRPCError } from '@trpc/server';
import type { TRPCContext } from '@/server/trpc';
import { can, subjectFromSession, type CanOptions } from '@/lib/abac';

/** Finance decisions in pharmacy accounts come from the tenant's live grants, overrides and system Owner identity. */
export function canAccessPharmacyFinance(
  user: Parameters<typeof subjectFromSession>[0],
  options: CanOptions,
  action: PharmacyFinanceAction = PHARMACY_FINANCE_READ
) {
  return can(subjectFromSession(user), action, undefined, {
    ...options,
    ownerOnlyFallback: true,
  });
}

type FinanceReadContext = Pick<TRPCContext, 'db' | 'requestMeta'> &
  Partial<Pick<TRPCContext, 'audit'>> & {
    session: NonNullable<TRPCContext['session']>;
  };

/** Only read-only Inventory renders opt in. API requests and writes still check live grants. */
type ReadPermission = 'finance:read' | 'reports:financial' | 'reports:operational';
const financePageReads = new WeakMap<TRPCContext['audit'], Map<ReadPermission, Promise<boolean>>>();

export function sharePharmacyFinancePageReads(ctx: TRPCContext) {
  financePageReads.set(ctx.audit, new Map());
}

function financePageRead(
  ctx: FinanceReadContext,
  permission: ReadPermission,
  check: () => Promise<boolean>
) {
  // The per-request audit holder is stable across tRPC's context copies.
  const reads = ctx.audit && financePageReads.get(ctx.audit);
  if (!reads) return check();
  const existing = reads.get(permission);
  if (existing) return existing;
  const pending = check();
  reads.set(permission, pending);
  return pending;
}

function accessOptions(ctx: FinanceReadContext) {
  return { db: ctx.db, source: 'TRPC', ip: ctx.requestMeta?.ip ?? null } as const;
}

export function canReadPharmacyFinance(ctx: FinanceReadContext) {
  return financePageRead(ctx, 'finance:read', () =>
    canAccessPharmacyFinance(ctx.session.user, accessOptions(ctx))
  );
}

export function canReadPharmacyFinancialReports(ctx: FinanceReadContext) {
  return financePageRead(ctx, 'reports:financial', () =>
    can(subjectFromSession(ctx.session.user), 'reports:financial', undefined, accessOptions(ctx))
  );
}

export function canReadPharmacyOperationalReports(ctx: FinanceReadContext) {
  return financePageRead(ctx, 'reports:operational', () =>
    can(subjectFromSession(ctx.session.user), 'reports:operational', undefined, accessOptions(ctx))
  );
}

export function canManagePharmacyAccounts(ctx: FinanceReadContext) {
  return canAccessPharmacyFinance(ctx.session.user, accessOptions(ctx), PHARMACY_FINANCE_MANAGE);
}

export async function requirePharmacyFinance(
  ctx: FinanceReadContext,
  action: PharmacyFinanceAction = PHARMACY_FINANCE_READ
) {
  const allowed =
    action === PHARMACY_FINANCE_READ
      ? await canReadPharmacyFinance(ctx)
      : await canAccessPharmacyFinance(ctx.session.user, accessOptions(ctx), action);
  if (!allowed)
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Finance permission is required.' });
}

/** The old administrator view and the licensed member view use the same branch picker. */
export async function canOpenPharmacyFinance(
  ctx: Pick<TRPCContext, 'session' | 'db' | 'organization' | 'entitlements' | 'requestMeta'>
) {
  const user = ctx.session?.user;
  if (!user) return false;
  if (user.role === 'ADMIN') return true;
  return Boolean(
    user.id &&
    isSessionUsable(user) &&
    ctx.organization?.id === ctx.entitlements.organizationId &&
    (!user.organizationId || user.organizationId === ctx.organization?.id) &&
    hasModule(ctx.entitlements, 'pharmacy-finance') &&
    (await canAccessPharmacyFinance(user, {
      db: ctx.db,
      source: 'TRPC',
      ip: ctx.requestMeta?.ip ?? null,
    }))
  );
}

export async function canReadPharmacyLedger(ctx: TRPCContext) {
  const user = ctx.session?.user;
  if (
    !user ||
    user.role !== 'ADMIN' ||
    !ctx.organization?.id ||
    ctx.organization.id !== ctx.entitlements.organizationId ||
    user.organizationId !== ctx.organization.id ||
    !hasModule(ctx.entitlements, 'pharmacy-reports')
  )
    return false;
  const options = { db: ctx.db, source: 'TRPC' as const, ip: ctx.requestMeta.ip };
  for (const action of ['admin:access', 'reports:operational', 'reports:financial'] as const) {
    if (!(await can(subjectFromSession(user), action, undefined, options))) return false;
  }
  return canAccessPharmacyFinance(user, options);
}
