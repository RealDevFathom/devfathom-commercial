import type { PharmacyBookkeepingKind } from '@/generated/prisma/client';
import { outflowPolicy, type OutflowAmount } from './outflow-policy';
import { can, subjectFromSession } from '@/lib/abac';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { BookkeepingScope } from '../bookkeeping';
import { SupplierPaymentRefusal } from '../action-error-message';
import { authenticateRefundPin } from '../refund-authorization';

async function activePaymentActor(db: ScopedDb, organizationId: string, actorId: string) {
  return db.user.findFirst({
    where: { id: actorId, organizationId, status: 'ACTIVE' },
    select: {
      id: true,
      role: true,
      status: true,
      department: true,
      organizationRole: { select: { key: true, isSystem: true, organizationId: true } },
    },
  });
}

async function mayApproveOwnSupplierPayment(
  db: ScopedDb,
  organizationId: string,
  actor: Awaited<ReturnType<typeof activePaymentActor>>
) {
  if (!actor) return false;
  const role = actor.organizationRole;
  const owner = role?.isSystem && role.key === 'owner' && role.organizationId === organizationId;
  return (
    (actor.role === 'ADMIN' || owner === true) &&
    (await can(subjectFromSession(actor), 'admin:access', undefined, { db }))
  );
}

export async function canSelfApproveSupplierPayment(
  db: ScopedDb,
  organizationId: string,
  actorId: string
) {
  return mayApproveOwnSupplierPayment(
    db,
    organizationId,
    await activePaymentActor(db, organizationId, actorId)
  );
}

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
  const allowance = business.withinAllowance;
  const supplierPayment = payment.kind === 'SUPPLIER_PAYMENT';
  const actor =
    supplierPayment || (payingOwn && !allowance) || aboveLimit || foreignCurrency
      ? await activePaymentActor(db, scope.organizationId, scope.actorId)
      : null;

  async function recordPaymentApproval(approverId: string, selfApproved: boolean) {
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
          approverId,
          selfApproval: supplierPayment ? selfApproved : payment.recordedBy === approverId,
          selfApproved,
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
  }

  // An admitted owner or administrator may post a supplier payment without a
  // second credential. This audit is in the same transaction as the posting.
  if (supplierPayment && (await mayApproveOwnSupplierPayment(db, scope.organizationId, actor))) {
    await recordPaymentApproval(scope.actorId, true);
    return posting;
  }
  if ((!payingOwn || allowance) && !aboveLimit && !foreignCurrency) return posting;
  const isAdministrator =
    !supplierPayment &&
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
          id: { not: scope.actorId },
          email: { equals: approval.approverEmail, mode: 'insensitive' },
          role: 'ADMIN',
          status: 'ACTIVE',
          // Administrators without branch assignments are tenant-wide. A
          // branch-assigned administrator must be active at the paying branch.
          OR: [
            { pharmacyBranchAssignments: { none: { organizationId: scope.organizationId } } },
            {
              pharmacyBranchAssignments: {
                some: {
                  organizationId: scope.organizationId,
                  branchId: scope.branchId,
                  active: true,
                  branch: { organizationId: scope.organizationId, active: true },
                },
              },
            },
          ],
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
  await recordPaymentApproval(administrator.id, administrator.id === scope.actorId);
  return posting;
}
