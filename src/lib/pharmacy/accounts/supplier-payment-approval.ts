import type { PharmacyBookkeepingKind } from '@/generated/prisma/client';
import { outflowPolicy, withinPettyCashAllowance, type OutflowAmount } from './outflow-policy';
import { can, subjectFromSession } from '@/lib/abac';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { BookkeepingScope } from '../bookkeeping';
import { SupplierPaymentRefusal } from '../action-error-message';
import { authenticateRefundPin } from '../refund-authorization';

export async function authorizeSupplierPayment(
  db: ScopedDb,
  scope: BookkeepingScope,
  payment: OutflowAmount & {
    kind: PharmacyBookkeepingKind;
    recordedBy: string;
    reference: string;
    action: string;
  },
  approval: { pin?: string; approverEmail?: string }
) {
  const business = await outflowPolicy(db, scope, payment);
  const posting = { postedAt: business.postedAt, supplierId: payment.outflowSupplierId };
  const payingOwn = payment.recordedBy === scope.actorId;
  const aboveLimit = business.aboveLimit;
  const foreignCurrency = payment.currency !== business.currency.trim().toUpperCase();
  const allowance = withinPettyCashAllowance(
    payment.kind,
    payment.amountMinor,
    business.pettyCashAllowanceMinor
  );
  if ((!payingOwn || allowance) && !aboveLimit && !foreignCurrency) return posting;
  const actor = await db.user.findFirst({
    where: { id: scope.actorId, organizationId: scope.organizationId, status: 'ACTIVE' },
    select: { id: true, role: true, status: true, department: true },
  });
  const isAdministrator =
    actor?.role === 'ADMIN' &&
    (await can(subjectFromSession(actor), 'admin:access', undefined, { db }));
  if (payingOwn && !allowance && !isAdministrator)
    throw new SupplierPaymentRefusal('RECORDED_BY_PAYER');
  if (!payingOwn && isAdministrator && !foreignCurrency) return posting;
  const administrator = isAdministrator
    ? actor
    : approval.approverEmail &&
      (await db.user.findFirst({
        where: {
          organizationId: scope.organizationId,
          email: { equals: approval.approverEmail, mode: 'insensitive' },
          role: 'ADMIN',
          status: 'ACTIVE',
        },
        select: { id: true, role: true, status: true, department: true },
      }));
  if (
    !administrator ||
    !(await can(subjectFromSession(administrator), 'admin:access', undefined, { db }))
  )
    throw new SupplierPaymentRefusal('APPROVAL_REQUIRED');
  const selfApproval = payment.recordedBy === administrator.id;
  if (!approval.pin) throw new SupplierPaymentRefusal('APPROVAL_REQUIRED');
  const verified = await authenticateRefundPin({
    organizationId: scope.organizationId,
    actorId: administrator.id,
    requestedById: scope.actorId,
    pin: approval.pin,
    action: payment.action,
    policy: selfApproval
      ? 'SUPPLIER_PAYMENT_SELF_APPROVAL'
      : foreignCurrency
        ? 'OUTFLOW_CURRENCY_APPROVAL'
        : 'SUPPLIER_PAYMENT_LIMIT_APPROVAL',
    administratorApproval: true,
  });
  if ('blocked' in verified) throw new SupplierPaymentRefusal('APPROVAL_REQUIRED');
  await db.auditLog.create({
    data: {
      organizationId: scope.organizationId,
      actorId: scope.actorId,
      source: 'TRPC',
      category: 'PHARMACY',
      operation: 'EXECUTE',
      action: payment.action + '.approved',
      outcome: 'SUCCESS',
      metadata: {
        branchId: scope.branchId,
        approverId: administrator.id,
        selfApproval,
        currency: payment.currency,
        foreignCurrency,
        aboveLimit,
        limitMinor: business.limitMinor,
        recordedBy: payment.recordedBy,
        amountMinor: payment.amountMinor,
        reference: payment.reference,
      },
    },
  });
  return posting;
}
