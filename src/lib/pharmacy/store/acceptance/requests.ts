import 'server-only';

import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  activateBranchScope,
  lockOrderStock,
  PharmacyCustomerOrderError,
  placeCustomerOrder,
  transitionCustomerOrder,
} from '../../customer-ordering';
import { loadPrescriptionFile } from '../../prescription-files';
import { validPrescriptionReason } from '../../order-prescription';
import { rxReviewSignerDenial } from '../../rx-review-self-sign';
import type { LedgerScope } from '../../stock-ledger';
import { recheckShopOrder, shopLinesSchema } from '../checkout/quote';

export async function mayReviewShopPrescription(db: ScopedDb, scope: LedgerScope) {
  return !(await rxReviewSignerDenial(db, { ...scope, userId: scope.actorId }));
}

export async function listShopRequests(db: ScopedDb, scope: LedgerScope) {
  const { organizationId, branchId } = scope;
  await activateBranchScope(db, scope);
  const pending = await db.pharmacyShopOrder.findMany({
    where: { organizationId, branchId, status: 'PENDING' },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      createdAt: true,
      fulfillment: true,
      city: true,
      addressLine: true,
      deliveryInstructions: true,
      totalMinor: true,
      prescriptionNeeded: true,
      lines: true,
      customer: { select: { displayName: true, phoneLast4: true } },
    },
  });
  return {
    canReview:
      pending.some((order) => order.prescriptionNeeded) &&
      (await mayReviewShopPrescription(db, scope)),
    requests: pending.map(({ lines, ...order }) => ({
      ...order,
      lines: shopLinesSchema
        .parse(lines)
        .map(
          ({
            productName,
            presentation,
            unitsPerPack,
            packLabel,
            quantity,
            prescriptionNeeded,
            unitPriceMinor,
          }) => ({
            productName,
            presentation,
            unitsPerPack,
            packLabel,
            quantity,
            prescriptionNeeded,
            unitPriceMinor,
          })
        ),
    })),
  };
}

async function loadImage(
  organizationId: string,
  order: {
    customerId: string;
    customer: { patientId: string | null };
    prescriptionFileRef: string | null;
  }
) {
  if (!order.prescriptionFileRef || !order.customer.patientId)
    throw new PharmacyCustomerOrderError('PRESCRIPTION_REQUIRED');
  const file = await loadPrescriptionFile(organizationId, order.prescriptionFileRef);
  if (
    file.patientId !== order.customer.patientId ||
    file.uploadedByUserId !== `shop:${order.customerId}`
  )
    throw new PharmacyCustomerOrderError('PRESCRIPTION_REQUIRED');
  return file;
}

/** Private, authorized read by order id. Neither a storage key nor the customer's id is a client input. */
export async function readShopPrescription(db: ScopedDb, scope: LedgerScope, requestId: string) {
  const { organizationId, branchId } = scope;
  await activateBranchScope(db, scope);
  if (!(await mayReviewShopPrescription(db, scope)))
    throw new PharmacyCustomerOrderError('STAFF_ACCESS_REQUIRED');
  const order = await db.pharmacyShopOrder.findFirst({
    where: {
      id: requestId,
      organizationId,
      branchId,
      prescriptionNeeded: true,
      status: { in: ['PENDING', 'ACCEPTED'] },
    },
    select: {
      customerId: true,
      customer: { select: { patientId: true } },
      prescriptionFileRef: true,
    },
  });
  if (!order) throw new PharmacyCustomerOrderError('ORDER_NOT_FOUND');
  const { contentType, dataBase64, sha256 } = await loadImage(organizationId, order);
  return { contentType, dataBase64, sha256 };
}

export async function decideShopRequest(
  db: ScopedDb,
  scope: LedgerScope,
  input: {
    requestId: string;
    decision: 'ACCEPT' | 'REJECT';
    reviewedImage?: string;
    missingPrescriptionReason?: string;
  }
) {
  const { organizationId, branchId, actorId } = scope;
  await activateBranchScope(db, scope);
  await db.$queryRaw(Prisma.sql`
    SELECT id FROM "pharmacy_shop_orders"
    WHERE "organizationId"=${organizationId} AND "branchId"=${branchId} AND id=${input.requestId}
    FOR UPDATE`);
  const order = await db.pharmacyShopOrder.findFirst({
    where: { organizationId, branchId, id: input.requestId },
    include: { customer: { select: { patientId: true } } },
  });
  if (!order) throw new PharmacyCustomerOrderError('ORDER_NOT_FOUND');
  if (order.prescriptionNeeded && !(await mayReviewShopPrescription(db, scope)))
    throw new PharmacyCustomerOrderError('STAFF_ACCESS_REQUIRED');
  const status = input.decision === 'ACCEPT' ? 'ACCEPTED' : 'REJECTED';
  if (order.status === status) return { status, orderId: order.orderId, replayed: true };
  if (order.status !== 'PENDING' || order.orderId)
    throw new PharmacyCustomerOrderError('INVALID_STATE');

  let orderId: string | null = null;
  if (status === 'ACCEPTED') {
    if (order.prescriptionNeeded) {
      const file = await loadImage(organizationId, order);
      if (input.reviewedImage !== file.sha256)
        throw new PharmacyCustomerOrderError('PRESCRIPTION_REQUIRED');
    } else if (!validPrescriptionReason(input.missingPrescriptionReason)) {
      throw new PharmacyCustomerOrderError('PRESCRIPTION_REASON_REQUIRED');
    }
    // Lock the entire basket before quoting again, including when a competing order just won.
    await lockOrderStock(db, scope, shopLinesSchema.parse(order.lines));
    const lines = await recheckShopOrder(db, { organizationId, branchId }, order);
    if (
      !lines.length ||
      lines.some((line) => line.prescriptionNeeded) !== order.prescriptionNeeded ||
      lines.reduce((total, line) => total + line.quantity * line.unitPriceMinor, 0) !==
        order.totalMinor
    )
      throw new PharmacyCustomerOrderError('QUOTE_CHANGED');
    const placed = await placeCustomerOrder(
      db,
      scope,
      {
        staff: true,
        customerId: order.customerId,
        fulfillment: order.fulfillment,
        intendedPaymentMethod: 'CASH',
        addressLine: order.addressLine ?? undefined,
        city: order.city ?? undefined,
        deliveryInstructions: order.deliveryInstructions ?? undefined,
        lines: lines.map(
          ({
            medicineId,
            presentationId,
            packLevelId,
            quantity,
            unitPriceMinor,
            unitsPerPack,
          }) => ({
            medicineId,
            presentationId,
            packLevelId,
            quantity,
            saleUnit: 'PACK',
            quotedPack: { unitPriceMinor, unitsPerPack },
          })
        ),
      },
      { requestId: order.id, lines }
    );
    if (!placed) throw new PharmacyCustomerOrderError('ORDER_NOT_FOUND');
    orderId = placed.id;
  }
  // Link the verified review before the native transition reads it. Both
  // updates, the acceptance event and stock holds share this transaction.
  await db.pharmacyShopOrder.update({
    where: { id: order.id, organizationId, branchId, status: 'PENDING' },
    data: { status, decidedAt: new Date(), decidedByUserId: actorId, orderId },
  });
  if (orderId)
    await transitionCustomerOrder(db, scope, {
      orderId,
      action: 'accept',
      missingPrescriptionReason: input.missingPrescriptionReason,
    });
  return { status, orderId, replayed: false };
}
