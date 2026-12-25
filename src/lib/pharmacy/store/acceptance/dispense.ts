import 'server-only';

import { z } from 'zod';
import type { PharmacyShopOrder, PharmacyCustomerOrderLine } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { hasEffectiveConsent } from '../../consent-writer';
import { appendControlledSaleEntries, lockRegister } from '../../controlled-register';
import { activateBranchScope, PharmacyCustomerOrderError } from '../../customer-ordering';
import { readPrescriptionLineRefusals } from '../../review-release';
import {
  attachPrescriptionReference,
  nextFillSequence,
  recordCompletedPrescriptionReference,
  resolvePrescriptionReference,
} from '../../rx-prescription-reference';
import { rxReviewSignerDenial } from '../../rx-review-self-sign';
import type { LedgerScope } from '../../stock-ledger';
import type { addReservedSaleLine } from '../../sales';
import { shopLinesSchema } from '../checkout/quote';
import { mayReviewShopPrescription, readShopPrescription } from './requests';

const id = z.string().trim().min(1).max(128);
export const shopDispenseSchema = z
  .object({
    references: z
      .array(z.object({ orderLineId: id, prescriptionLineId: id }).strict())
      .min(1)
      .max(30),
    patientAddress: z.string().trim().min(3).max(300).optional(),
    rxSerialWritten: z.boolean().optional(),
    witness: z
      .object({ staffProfileId: id, pin: z.string().regex(/^\d{4,8}$/) })
      .strict()
      .optional(),
  })
  .strict();

// No client field can supply the approving user's identity.
export type ShopDispenseInput = Omit<z.infer<typeof shopDispenseSchema>, 'witness'> & {
  approval?: { approvedByUserId: string; credentialId: string };
};

type DispenseLine = PharmacyCustomerOrderLine & {
  medicine: { controlled: boolean; restricted: boolean; rx: boolean; manufacturer: string | null };
};
function regulated({ medicine }: Pick<DispenseLine, 'medicine'>) {
  return medicine.controlled || medicine.restricted || medicine.rx;
}

export async function shopDispenseOptions(db: ScopedDb, scope: LedgerScope, orderId: string) {
  const { organizationId, branchId } = scope;
  await activateBranchScope(db, scope);
  if (!(await mayReviewShopPrescription(db, scope)))
    throw new PharmacyCustomerOrderError('STAFF_ACCESS_REQUIRED');
  const order = await db.pharmacyCustomerOrder.findFirst({
    where: {
      organizationId,
      branchId,
      id: orderId,
      counterSaleId: null,
      shopOrder: { status: 'ACCEPTED', prescriptionNeeded: true },
    },
    select: {
      customer: { select: { patientId: true } },
      lines: {
        select: {
          id: true,
          medicineId: true,
          presentationId: true,
          medicine: {
            select: {
              productName: true,
              controlled: true,
              rx: true,
              restricted: true,
              manufacturer: true,
            },
          },
        },
      },
    },
  });
  if (!order?.customer.patientId) throw new PharmacyCustomerOrderError('ORDER_NOT_FOUND');
  const regulatedLines = order.lines.filter(regulated);
  const choices = await db.prescriptionLine.findMany({
    where: {
      organizationId,
      prescription: { patientId: order.customer.patientId },
      OR: regulatedLines.map(({ medicineId, presentationId }) => ({ medicineId, presentationId })),
    },
    select: {
      id: true,
      medicineId: true,
      presentationId: true,
      prescription: { select: { validUntil: true, prescriber: { select: { name: true } } } },
    },
    orderBy: { prescription: { validUntil: 'desc' } },
  });
  return regulatedLines.map((line) => ({
    id: line.id,
    productName: line.medicine.productName,
    controlled: line.medicine.controlled,
    choices: choices
      .filter(
        (item) => item.medicineId === line.medicineId && item.presentationId === line.presentationId
      )
      .map(({ id, prescription }) => ({
        id,
        prescriber: prescription.prescriber.name,
        validUntil: prescription.validUntil,
      })),
  }));
}

/** The accepted image is evidence of review. Counter still requires a real prescription for
 * this patient, an unexpired allowance, and its ordinary dispensing / register authorization. */
export async function prepareShopDispensing(
  db: ScopedDb,
  scope: LedgerScope,
  saleId: string,
  shop: PharmacyShopOrder,
  order: { id: string; customerId: string; fulfillment: string; lines: DispenseLine[] },
  input?: ShopDispenseInput
) {
  const { organizationId, branchId, actorId } = scope;
  const quote = shopLinesSchema.parse(shop.lines);
  if (
    shop.status !== 'ACCEPTED' ||
    !shop.decidedByUserId ||
    shop.orderId !== order.id ||
    shop.customerId !== order.customerId ||
    shop.fulfillment !== order.fulfillment ||
    quote.length !== order.lines.length ||
    order.lines.some(
      (line) =>
        !quote.some(
          (item) =>
            item.medicineId === line.medicineId &&
            item.presentationId === line.presentationId &&
            item.packLevelId === line.packLevelId &&
            item.quantity === line.quantity &&
            item.unitsPerPack === line.canonicalUnitsPerSaleUnit &&
            item.unitPriceMinor === line.unitPriceMinor &&
            item.prescriptionNeeded === regulated(line)
        )
    )
  )
    throw new PharmacyCustomerOrderError('QUOTE_CHANGED');
  const lines = order.lines.filter(regulated);
  if (Boolean(lines.length) !== shop.prescriptionNeeded)
    throw new PharmacyCustomerOrderError('QUOTE_CHANGED');
  if (!lines.length) return;
  if (!input || input.references.length !== lines.length)
    throw new PharmacyCustomerOrderError('PRESCRIPTION_REQUIRED');
  await readShopPrescription(db, scope, shop.id);
  const customer = await db.pharmacyCustomer.findFirst({
    where: { organizationId, id: order.customerId, active: true },
    select: { patientId: true },
  });
  if (!customer?.patientId) throw new PharmacyCustomerOrderError('PRESCRIPTION_REQUIRED');
  const patientId = customer.patientId;
  const controlled = lines.some((line) => line.medicine.controlled);
  const approval = input.approval;
  if (controlled || order.fulfillment === 'DELIVER') {
    // A delivery leaves immediately. The second pharmacist signs before it leaves.
    if (
      !approval ||
      approval.approvedByUserId === actorId ||
      (await rxReviewSignerDenial(db, {
        organizationId,
        branchId,
        userId: approval.approvedByUserId,
      })) ||
      !(await db.restaurantOperatorCredential.findFirst({
        where: {
          id: approval.credentialId,
          organizationId,
          type: 'PIN',
          revokedAt: null,
          deviceId: null,
          staffProfile: { status: 'ACTIVE', userId: approval.approvedByUserId },
        },
        select: { id: true },
      }))
    )
      throw new PharmacyCustomerOrderError('WITNESS_REQUIRED');
  } else if (approval) throw new PharmacyCustomerOrderError('INVALID_STATE');
  if (
    controlled &&
    (!input.patientAddress ||
      input.rxSerialWritten === undefined ||
      !(await hasEffectiveConsent(db, organizationId, patientId, 'DISPENSING')))
  )
    throw new PharmacyCustomerOrderError('CONTROLLED_DETAILS_REQUIRED');
  const ids = input.references.map((ref) => ref.prescriptionLineId);
  if (new Set(ids).size !== lines.length)
    throw new PharmacyCustomerOrderError('PRESCRIPTION_REQUIRED');
  // The bill was just created. Hold prescription lines in id order, then the register,
  // then all the reserved stock. No allocation is posted before these checks succeed.
  if ((await readPrescriptionLineRefusals(db, organizationId, ids, { hold: true })).size)
    throw new PharmacyCustomerOrderError('PRESCRIPTION_REFUSED');
  const references = new Map<string, string>();
  for (const line of lines) {
    const ref = input.references.find((item) => item.orderLineId === line.id);
    if (!ref) throw new PharmacyCustomerOrderError('PRESCRIPTION_REQUIRED');
    const { prescriptionLineId } = await resolvePrescriptionReference(db, scope, {
      saleId,
      patientId,
      prescriptionLineId: ref.prescriptionLineId,
      medicineId: line.medicineId,
      presentationId: line.presentationId,
      units: line.canonicalUnits,
    });
    references.set(line.id, prescriptionLineId);
  }
  if (controlled) await lockRegister(db, organizationId, branchId);
  return {
    references,
    patientId,
    approval,
    delivery: order.fulfillment === 'DELIVER',
    patientAddress: input.patientAddress,
    rxSerialWritten: input.rxSerialWritten,
  };
}

export async function recordShopDispensing(
  db: ScopedDb,
  scope: LedgerScope,
  prepared: NonNullable<Awaited<ReturnType<typeof prepareShopDispensing>>>,
  line: DispenseLine,
  added: Awaited<ReturnType<typeof addReservedSaleLine>>
) {
  if (!regulated(line)) return;
  const { organizationId, branchId, actorId } = scope;
  const { patientId, approval, patientAddress, rxSerialWritten } = prepared;
  const prescriptionLineId = prepared.references.get(line.id);
  if (!prescriptionLineId) throw new PharmacyCustomerOrderError('PRESCRIPTION_REQUIRED');
  const saleLineId = added.line.id;
  if (!line.medicine.controlled)
    await attachPrescriptionReference(db, scope, { patientId, prescriptionLineId, saleLineId });
  const review = await db.pharmacyPharmacistReviewItem.create({
    data: { organizationId, prescriptionLineId, saleLineId, requestedByUserId: actorId },
  });
  // Ordinary Rx pickup waits for the pharmacist queue's existing release at tender.
  if (!approval && !line.medicine.controlled) return;
  if (!approval) throw new PharmacyCustomerOrderError('WITNESS_REQUIRED');
  const decision = await db.pharmacyPharmacistReviewDecision.create({
    data: {
      organizationId,
      reviewItemId: review.id,
      kind: 'SIGN',
      actorUserId: approval.approvedByUserId,
      signedAt: new Date(),
    },
  });
  if (!line.medicine.controlled) {
    // A delivery consumes its allowance as the stock leaves. Settlement uses
    // the same idempotency key and will see the fill even if the Rx has since expired.
    if (prepared.delivery)
      await recordCompletedPrescriptionReference(db, scope, {
        ...added.line,
        prescriptionLineId,
        prescriptionPatientId: patientId,
      });
    return;
  }
  const rx = await db.prescriptionLine.findFirstOrThrow({
    where: { organizationId, id: prescriptionLineId, prescription: { patientId } },
    include: {
      prescription: { include: { patient: { select: { cnic: true } }, prescriber: true } },
      fills: { select: { fillSequence: true } },
    },
  });
  const { patient, prescriber } = rx.prescription;
  if (
    !patient.cnic?.trim() ||
    !prescriber.registrationNumber.trim() ||
    !patientAddress ||
    rxSerialWritten === undefined
  )
    throw new PharmacyCustomerOrderError('CONTROLLED_DETAILS_REQUIRED');
  await db.prescriptionFill.create({
    data: {
      organizationId,
      branchId,
      prescriptionLineId,
      saleLineId,
      fillSequence: nextFillSequence(rx.fills),
      quantityCanonicalUnits: line.canonicalUnits,
      dispensedByUserId: approval.approvedByUserId,
      idempotencyKey: `controlled:${saleLineId}`,
    },
  });
  await appendControlledSaleEntries(db, {
    organizationId,
    branchId,
    movementIds: added.allocation.movementIds,
    patientId,
    patientAddress,
    medicineId: line.medicineId,
    manufacturer: line.medicine.manufacturer,
    prescriberId: rx.prescription.prescriberId,
    prescriberName: prescriber.name,
    prescriberRegNo: prescriber.registrationNumber,
    prescriptionId: rx.prescriptionId,
    prescriptionLineId,
    emergency: false,
    rxSerialWritten,
    refEntryId: null,
    recordedByUserId: actorId,
    witnessedByUserId: approval.approvedByUserId,
    signatureRef: decision.id,
  });
}
