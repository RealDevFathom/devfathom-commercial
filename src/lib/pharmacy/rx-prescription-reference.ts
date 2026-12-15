import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { workspaceTimezone } from '@/lib/timezone';

import type { LedgerScope } from './stock-ledger';
import {
  holdPrescriptionLines,
  readPrescriptionLineRefusals,
  readSaleLineReviews,
} from './review-release';
import { prescriptionIsCurrent } from './prescription-calendar';
import { assertPharmacistApproved, PharmacyDispensingError } from './dispensing';
import { PHARMACIST_CHECK_OFF_SIGNATURE_PREFIX } from './pharmacist-check';
import { pharmacistCheckAtSaleEnabled } from './pharmacist-check-policy';
import { needsRxSaleGrant } from './rx-sale-gate';

const REASONS = {
  PRESCRIPTION_NOT_FOUND:
    'That prescription reference does not match a prescription for this medicine in this pharmacy.',
  PRESCRIPTION_PATIENT_MISMATCH: 'That prescription belongs to a different patient.',
  PRESCRIPTION_NOT_IN_DATE: 'That prescription is outside its validity period.',
  PRESCRIPTION_EXHAUSTED: 'That prescription has no remaining quantity or repeats for this line.',
  PRESCRIPTION_REQUIRED:
    'A prescription-only or restricted medicine needs a prescription a pharmacist attached to the line before it can be sold.',
  PRESCRIPTION_NEEDS_PHARMACIST:
    'Only a pharmacist with the dispensing permission can record a prescription against a line.',
  CONTROLLED_AUTHORIZATION_NOT_APPLICABLE:
    'A controlled-medicine authorization was sent for a medicine that is not controlled.',
  CONTROLLED_PRESCRIPTION_IN_AUTHORIZATION:
    "A controlled medicine's prescription belongs in its controlled authorization.",
  CONTROLLED_LINE_UNCHECKED:
    'This controlled medicine was added while the pharmacist check was switched off. The check is on again, so remove the line and add it again with a pharmacist’s authorization.',
} as const;

export type PharmacyRxReferenceReason = keyof typeof REASONS;

/**
 * #518: a prescription reference on a sale line that does not resolve to a usable prescription,
 * or that was sent where it does not apply. PRESCRIPTION_NEEDS_PHARMACIST is a 403; every other
 * reason is a request the counter must correct.
 */
export class PharmacyRxReferenceError extends Error {
  constructor(readonly reason: PharmacyRxReferenceReason) {
    super(REASONS[reason]);
    this.name = 'PharmacyRxReferenceError';
  }
}

/**
 * DEV-629: the server, not the counter's browser alert, refuses to sell an Rx or restricted,
 * non-controlled line unless a pharmacist attached a prescription reference to it AND a
 * pharmacist signed the RX-03 review of that sale line. A reference is only ever attached by a
 * pharmacist through `resolvePrescriptionReference`, which checks it is real, current and not
 * exhausted; attaching queues the review, and its latest gating decision must carry a signature. The review is
 * queued with the pharmacist who rang up the line as its requester, and the database refuses a
 * decision by the requester (`pharmacy_review_no_self_approval`), so a different pharmacist signs
 * it from the pharmacist queue. DEV-950: only under the solo rule (nobody else at the branch could
 * sign it) may the requester sign it themselves, at the counter, by re-entering their own PIN;
 * that signature names its self-approved audit entry, without which the database refuses it
 * (`src/lib/pharmacy/rx-review-self-sign.ts`). Controlled lines
 * keep their own register gate (prescription or witnessed emergency supply), and an explicit review refusal still holds.
 *
 * DEV-911: when the owner has switched the pharmacist check at each sale off, neither the
 * prescription nor the signed review is demanded. The setting is read only when this gate is
 * about to refuse, so with the check on (or the setting missing or unreadable) nothing changes.
 */
export async function assertRxLinesPrescribed(
  db: ScopedDb,
  lines: ReadonlyArray<{
    id: string;
    prescriptionLineId: string | null;
    medicine: { rx: boolean; restricted: boolean; controlled: boolean } | null | undefined;
    allocations?: ReadonlyArray<{ stockMovementId: string | null }>;
  }>,
  scope?: { organizationId: string }
): Promise<void> {
  await assertControlledLinesCheckedWhileOn(db, lines, scope);
  // Controlled lines keep their register or emergency authorization. If a
  // pharmacist explicitly refused their review, that refusal also holds.
  // DEV-1071: a refusal binds the prescription line, so one given on any other bill or branch
  // holds here too, whatever the owner's check setting, until a reasoned override clears it.
  // The lines are held while they are read, so a refusal being written now is seen. Every
  // prescription line of the bill is held in one pass, in id order, after the bill (the caller
  // holds it): the order the decision trigger and controlled dispensing take them in.
  const controlledLineIds = lines
    .filter((line) => line.medicine?.controlled)
    .map((line) => line.id);
  const referenced = lines
    .map((line) => line.prescriptionLineId)
    .filter((id): id is string => Boolean(id));
  const controlledItems = controlledLineIds.length
    ? await db.pharmacyPharmacistReviewItem.findMany({
        where: { organizationId: scope?.organizationId, saleLineId: { in: controlledLineIds } },
        select: { prescriptionLineId: true },
      })
    : [];
  await holdPrescriptionLines(db, scope?.organizationId, [
    ...controlledItems.map((item) => item.prescriptionLineId),
    ...referenced,
  ]);
  const controlledReviews = await readSaleLineReviews(db, scope?.organizationId, controlledLineIds);
  if (controlledReviews.some((review) => review.refusal))
    throw new PharmacyDispensingError('PHARMACIST_APPROVAL_REQUIRED', true);
  const lineRefusals = await readPrescriptionLineRefusals(db, scope?.organizationId, referenced);
  if (lineRefusals.size) throw new PharmacyDispensingError('PHARMACIST_APPROVAL_REQUIRED', true);
  const regulated = lines.filter((line) => needsRxSaleGrant(line.medicine));
  let checkEnabled: boolean | undefined;
  for (const line of regulated) {
    try {
      if (!line.prescriptionLineId) {
        checkEnabled ??= await pharmacistCheckAtSaleEnabled(db, scope?.organizationId);
        if (checkEnabled) throw new PharmacyRxReferenceError('PRESCRIPTION_REQUIRED');
      }
      await assertPharmacistApproved(db, line.id);
    } catch (error) {
      if (!(error instanceof PharmacyDispensingError) || error.refused) throw error;
      checkEnabled ??= await pharmacistCheckAtSaleEnabled(db, scope?.organizationId);
      if (checkEnabled) throw error;
    }
  }
}

/**
 * DEV-911: a controlled line added while the owner had the pharmacist check switched off
 * carries a register entry marked `pharmacist-check-off:`. If the owner turns the check back on
 * before that bill is paid, the line is refused at tender and completion, so re-enabling the
 * check also covers bills that are still open. Lines with no such entry are not touched, and
 * nothing is read for a bill without a controlled line.
 */
async function assertControlledLinesCheckedWhileOn(
  db: ScopedDb,
  lines: ReadonlyArray<{
    medicine: { controlled: boolean } | null | undefined;
    allocations?: ReadonlyArray<{ stockMovementId: string | null }>;
  }>,
  scope?: { organizationId: string }
): Promise<void> {
  const movementIds = lines
    .filter((line) => line.medicine?.controlled)
    .flatMap((line) => line.allocations ?? [])
    .map((allocation) => allocation.stockMovementId)
    .filter((id): id is string => Boolean(id));
  if (movementIds.length === 0) return;
  const unchecked = await db.pharmacyControlledRegisterEntry.findFirst({
    where: {
      ...(scope?.organizationId ? { organizationId: scope.organizationId } : {}),
      entryKind: 'SALE',
      stockMovementId: { in: movementIds },
      signatureRef: { startsWith: PHARMACIST_CHECK_OFF_SIGNATURE_PREFIX },
    },
    select: { id: true },
  });
  if (!unchecked) return;
  if (await pharmacistCheckAtSaleEnabled(db, scope?.organizationId))
    throw new PharmacyRxReferenceError('CONTROLLED_LINE_UNCHECKED');
}

/**
 * A fill reversed by the void of its sale no longer uses up quantity or a repeat. Its sequence
 * number stays an audit ordinal that is never reused, and the database trigger applies the same
 * arithmetic when a fill is inserted.
 */
export function activeFillUsage(
  fills: ReadonlyArray<{ quantityCanonicalUnits: number; reversedAt?: Date | null }>
): { filled: number; events: number } {
  const active = fills.filter((fill) => fill.reversedAt == null);
  return {
    filled: active.reduce((sum, fill) => sum + fill.quantityCanonicalUnits, 0),
    events: active.length,
  };
}

/** The next fill number: one above the highest ever recorded, reversed fills included. */
export function nextFillSequence(fills: ReadonlyArray<{ fillSequence: number }>): number {
  return fills.reduce((maximum, fill) => Math.max(maximum, fill.fillSequence), 0) + 1;
}

export type PrescriptionReference = { prescriptionLineId: string; patientId: string };

/**
 * #518: a prescription reference must resolve to a real prescription line of this organization,
 * for this patient (and the sale's linked customer, if it has one), for this medicine and
 * presentation, inside its validity period, with enough authorized quantity and repeats left.
 * Prescriptions are organization records with no branch or cancelled state; the sale itself is
 * branch-scoped. The quantity and repeat arithmetic is the controlled path's. The line is
 * locked first so two sales cannot fill the same remainder.
 */
export async function resolvePrescriptionReference(
  db: ScopedDb,
  scope: LedgerScope,
  input: PrescriptionReference & {
    saleId: string;
    medicineId: string;
    presentationId: string;
    units: number;
  },
  now: Date = new Date()
): Promise<{ prescriptionLineId: string; patientId: string }> {
  // Lock order is sale first, then prescription line, matching linkCustomerToSale and sale
  // completion. Holding the sale lock to commit means a concurrent customer link either commits
  // before us (and the customer read below, a fresh statement, sees it) or waits and then sees
  // the referenced line we attach.
  await db.$queryRaw(
    Prisma.sql`SELECT id FROM pharmacy_sales WHERE id=${input.saleId} AND "organizationId"=${scope.organizationId} AND "branchId"=${scope.branchId} FOR UPDATE`
  );
  await db.$queryRaw(
    Prisma.sql`SELECT id FROM pharmacy_prescription_lines WHERE "organizationId"=${scope.organizationId} AND id=${input.prescriptionLineId} FOR UPDATE`
  );
  const line = await db.prescriptionLine.findFirst({
    where: {
      id: input.prescriptionLineId,
      organizationId: scope.organizationId,
      medicineId: input.medicineId,
      presentationId: input.presentationId,
    },
    select: {
      id: true,
      authorizedCanonicalUnits: true,
      prescription: {
        select: { patientId: true, validFrom: true, validUntil: true, authorizedRepeats: true },
      },
      fills: { select: { quantityCanonicalUnits: true, fillSequence: true, reversedAt: true } },
    },
  });
  if (!line) throw new PharmacyRxReferenceError('PRESCRIPTION_NOT_FOUND');
  const sale = await db.pharmacySale.findFirst({
    where: { id: input.saleId, organizationId: scope.organizationId, branchId: scope.branchId },
    select: { customer: { select: { patientId: true } } },
  });
  if (!sale) throw new PharmacyRxReferenceError('PRESCRIPTION_NOT_FOUND');
  if (
    line.prescription.patientId !== input.patientId ||
    (sale?.customer && sale.customer.patientId !== input.patientId)
  )
    throw new PharmacyRxReferenceError('PRESCRIPTION_PATIENT_MISMATCH');
  const organization = await db.organization.findUnique({
    where: { id: scope.organizationId },
    select: { timezone: true },
  });
  if (
    !prescriptionIsCurrent(
      line.prescription.validFrom,
      line.prescription.validUntil,
      now,
      workspaceTimezone(organization?.timezone)
    )
  )
    throw new PharmacyRxReferenceError('PRESCRIPTION_NOT_IN_DATE');
  const { filled, events } = activeFillUsage(line.fills);
  if (
    !Number.isSafeInteger(input.units) ||
    input.units <= 0 ||
    filled + input.units > line.authorizedCanonicalUnits ||
    events > line.prescription.authorizedRepeats
  )
    throw new PharmacyRxReferenceError('PRESCRIPTION_EXHAUSTED');
  return { prescriptionLineId: line.id, patientId: line.prescription.patientId };
}

/**
 * Persists the validated reference on the open sale line without consuming prescription
 * quantity. The immutable fill is created only if the sale completes.
 */
export async function attachPrescriptionReference(
  db: ScopedDb,
  scope: LedgerScope,
  input: { prescriptionLineId: string; patientId: string; saleLineId: string }
): Promise<void> {
  const updated = await db.pharmacySaleLine.updateMany({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      id: input.saleLineId,
    },
    data: {
      prescriptionLineId: input.prescriptionLineId,
      prescriptionPatientId: input.patientId,
    },
  });
  if (updated.count !== 1) throw new PharmacyRxReferenceError('PRESCRIPTION_NOT_FOUND');
}

/** Creates the fill for a referenced line while completion holds the surrounding sale lock. */
export async function recordCompletedPrescriptionReference(
  db: ScopedDb,
  scope: LedgerScope,
  input: {
    id: string;
    organizationId: string;
    branchId: string;
    medicineId: string;
    presentationId: string;
    canonicalUnits: number;
    prescriptionLineId: string;
    prescriptionPatientId: string | null;
    saleId: string;
  },
  now: Date = new Date()
): Promise<void> {
  if (input.organizationId !== scope.organizationId || input.branchId !== scope.branchId)
    throw new PharmacyRxReferenceError('PRESCRIPTION_NOT_FOUND');
  await db.$queryRaw(
    Prisma.sql`SELECT id FROM pharmacy_sales WHERE "organizationId"=${scope.organizationId} AND "branchId"=${scope.branchId} AND id=${input.saleId} FOR UPDATE`
  );
  const idempotencyKey = `rx-reference:${input.id}`;
  if (
    await db.prescriptionFill.findUnique({
      where: {
        organizationId_idempotencyKey: { organizationId: scope.organizationId, idempotencyKey },
      },
      select: { id: true },
    })
  )
    return;
  await db.$queryRaw(
    Prisma.sql`SELECT id FROM pharmacy_prescription_lines WHERE "organizationId"=${scope.organizationId} AND id=${input.prescriptionLineId} FOR UPDATE`
  );
  // Recheck after waiting for the line lock: a concurrent completion may have inserted this fill.
  if (
    await db.prescriptionFill.findUnique({
      where: {
        organizationId_idempotencyKey: { organizationId: scope.organizationId, idempotencyKey },
      },
      select: { id: true },
    })
  )
    return;
  const line = await db.prescriptionLine.findFirst({
    where: {
      id: input.prescriptionLineId,
      organizationId: scope.organizationId,
      medicineId: input.medicineId,
      presentationId: input.presentationId,
    },
    select: {
      authorizedCanonicalUnits: true,
      prescription: {
        select: { patientId: true, validFrom: true, validUntil: true, authorizedRepeats: true },
      },
      fills: { select: { quantityCanonicalUnits: true, fillSequence: true, reversedAt: true } },
    },
  });
  if (!line) throw new PharmacyRxReferenceError('PRESCRIPTION_NOT_FOUND');
  const sale = await db.pharmacySale.findFirst({
    where: { id: input.saleId, organizationId: scope.organizationId, branchId: scope.branchId },
    select: { customer: { select: { patientId: true } } },
  });
  if (!sale) throw new PharmacyRxReferenceError('PRESCRIPTION_NOT_FOUND');
  if (
    !input.prescriptionPatientId ||
    input.prescriptionPatientId !== line.prescription.patientId ||
    (sale?.customer && sale.customer.patientId !== line.prescription.patientId)
  )
    throw new PharmacyRxReferenceError('PRESCRIPTION_PATIENT_MISMATCH');
  const organization = await db.organization.findUnique({
    where: { id: scope.organizationId },
    select: { timezone: true },
  });
  if (
    !prescriptionIsCurrent(
      line.prescription.validFrom,
      line.prescription.validUntil,
      now,
      workspaceTimezone(organization?.timezone)
    )
  )
    throw new PharmacyRxReferenceError('PRESCRIPTION_NOT_IN_DATE');
  const { filled, events } = activeFillUsage(line.fills);
  if (
    !Number.isSafeInteger(input.canonicalUnits) ||
    input.canonicalUnits <= 0 ||
    filled + input.canonicalUnits > line.authorizedCanonicalUnits ||
    events > line.prescription.authorizedRepeats
  )
    throw new PharmacyRxReferenceError('PRESCRIPTION_EXHAUSTED');
  await db.prescriptionFill.create({
    data: {
      organizationId: scope.organizationId,
      // DEV-962: the dispensing branch, so only it records this fill's refill reminder.
      branchId: scope.branchId,
      prescriptionLineId: input.prescriptionLineId,
      saleLineId: input.id,
      fillSequence: nextFillSequence(line.fills),
      quantityCanonicalUnits: input.canonicalUnits,
      dispensedByUserId: scope.actorId,
      idempotencyKey,
    },
  });
}

/**
 * A voided sale gives back the prescription quantity and repeats its fills held. Each fill bound
 * to a line of the sale is marked reversed once; the row stays as the audit record. Call it
 * after the sale's VOIDED event is written, in the same transaction: the database refuses the
 * change for a sale that is not void, for a different actor than the VOIDED event's, or outside
 * that transaction. Returns how many fills were released.
 */
export async function reverseSaleFills(
  db: ScopedDb,
  scope: { organizationId: string; branchId: string; actorId: string },
  saleId: string
): Promise<number> {
  return db.$executeRaw(Prisma.sql`
    UPDATE pharmacy_prescription_fills fill
       SET "reversedAt" = now(), "reversedByUserId" = ${scope.actorId}
      FROM pharmacy_sale_lines line
     WHERE line."organizationId" = ${scope.organizationId}
       AND line."branchId" = ${scope.branchId}
       AND line."saleId" = ${saleId}
       AND fill."organizationId" = line."organizationId"
       AND fill."saleLineId" = line.id
       AND fill."reversedAt" IS NULL`);
}
