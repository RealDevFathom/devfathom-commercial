import { PharmacyReviewDecisionKind, Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

// Clinical notes and historical unsigned overrides do not change release.
export const latestGatingDecision = {
  where: {
    OR: [
      { kind: 'REFUSE' },
      { kind: 'SIGN', signedAt: { not: null } },
      { kind: 'OVERRIDE', overrideSignedAt: { not: null } },
    ],
  },
  // Legacy timestamps can tie. REFUSE sorts before either signature in the database enum.
  orderBy: [{ createdAt: 'desc' }, { kind: 'asc' }, { id: 'desc' }],
  select: {
    id: true,
    kind: true,
    actorUserId: true,
    signedAt: true,
    overrideSignedAt: true,
    reviewItem: { select: { saleLineId: true } },
  },
  take: 1,
} satisfies Prisma.PharmacyPharmacistReviewDecisionFindManyArgs;

type Decision = Prisma.PharmacyPharmacistReviewDecisionGetPayload<{
  select: typeof latestGatingDecision.select;
}>;

/** What the counter says when a refusal of the prescription line holds it. */
export const PRESCRIPTION_LINE_REFUSED =
  'A pharmacist refused this prescription line. Another pharmacist must override the refusal, with a reason, before it can be sold.';

/** The refusal in force on a prescription line, whichever bill or branch it was given on. */
export type LineRefusal = { id: string; actorUserId: string };

/**
 * A review item is released only when its own latest gating decision is a signature (a SIGN, or
 * the signed override of a refusal) AND no refusal holds its prescription line (DEV-1071): a
 * pharmacist's refusal binds the prescription line on every bill, branch, retry and re-added
 * line until an independent pharmacist's reasoned override clears it.
 */
type GatingFields = {
  id: string;
  kind: string;
  actorUserId: string;
  signedAt: Date | null;
  overrideSignedAt: Date | null;
};

export function reviewRelease<D extends GatingFields = Decision>(
  decision?: D | null,
  lineRefusal?: LineRefusal | null
) {
  const refusal = decision?.kind === 'REFUSE' ? decision : (lineRefusal ?? null);
  const signed = decision?.kind === 'SIGN' && decision.signedAt != null;
  const overridden = decision?.kind === 'OVERRIDE' && decision.overrideSignedAt != null;
  return {
    signature: !refusal && (signed || overridden) ? decision : null,
    refusal,
  };
}

// The database enum's order (prisma/schema.prisma), which breaks a timestamp tie.
const KIND_ORDER: readonly string[] = Object.values(PharmacyReviewDecisionKind);

/** The latest gating decision among a review item's loaded decisions, as `latestGatingDecision`. */
export function latestGatingOf<D extends GatingFields & { createdAt: Date }>(
  decisions: ReadonlyArray<D>
): D | null {
  const gating = decisions.filter(
    (decision) =>
      decision.kind === 'REFUSE' ||
      (decision.kind === 'SIGN' && decision.signedAt != null) ||
      (decision.kind === 'OVERRIDE' && decision.overrideSignedAt != null)
  );
  gating.sort(
    (a, b) =>
      b.createdAt.getTime() - a.createdAt.getTime() ||
      KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
      (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
  );
  return gating[0] ?? null;
}

/** What the pharmacist queue shows for a review: the decision in force, not any past one. */
export type ReviewReleaseState = 'signed' | 'refused' | 'in review';

export function reviewReleaseState(release: {
  signature: unknown;
  refusal: unknown;
}): ReviewReleaseState {
  return release.refusal ? 'refused' : release.signature ? 'signed' : 'in review';
}

/**
 * This review item's own latest decision, ignoring its prescription line. Only for evidence of a
 * sale that already completed (its dispensing label, its refill reminder), where the decision
 * that released that sale is what counts. Release gates use `readLineReviewRelease`.
 */
export async function readReviewRelease(
  db: ScopedDb,
  where: Prisma.PharmacyPharmacistReviewDecisionWhereInput
) {
  const decision = await db.pharmacyPharmacistReviewDecision.findFirst({
    ...latestGatingDecision,
    where: { ...where, ...latestGatingDecision.where },
  });
  return reviewRelease(decision);
}

/**
 * DEV-1071: the refusals in force on these prescription lines: a line is refused while the newest
 * gating decision across all of its review items (every bill, branch, retry and re-added line)
 * is a refusal, in the order of `latestGatingDecision` (as `pharmacy_rx_line_latest_gate` in the
 * database). With `hold`, the lines are locked first, the lock the decision trigger takes, so a
 * decision being written on another bill of the same line commits before this read and is seen
 * by it: tender and completion pass it.
 */
export async function readPrescriptionLineRefusals(
  db: ScopedDb,
  organizationId: string | undefined,
  prescriptionLineIds: ReadonlyArray<string>,
  options: { hold?: boolean } = {}
): Promise<Map<string, LineRefusal>> {
  const lineIds = [...new Set(prescriptionLineIds.filter(Boolean))].sort();
  if (!lineIds.length) return new Map();
  if (options.hold) await holdPrescriptionLines(db, organizationId, lineIds);
  const decisions = await db.pharmacyPharmacistReviewDecision.findMany({
    where: {
      organizationId,
      reviewItem: { prescriptionLineId: { in: lineIds } },
      ...latestGatingDecision.where,
    },
    orderBy: latestGatingDecision.orderBy,
    select: {
      id: true,
      kind: true,
      actorUserId: true,
      reviewItem: { select: { prescriptionLineId: true } },
    },
  });
  const refusals = new Map<string, LineRefusal>();
  const seen = new Set<string>();
  for (const decision of decisions) {
    const lineId = decision.reviewItem.prescriptionLineId;
    if (seen.has(lineId)) continue;
    seen.add(lineId);
    if (decision.kind === 'REFUSE')
      refusals.set(lineId, { id: decision.id, actorUserId: decision.actorUserId });
  }
  return refusals;
}

/** Release of one review item for sale: its own latest decision and its prescription line's. */
export async function readLineReviewRelease(
  db: ScopedDb,
  item: { organizationId: string; reviewItemId: string }
) {
  const decision = await db.pharmacyPharmacistReviewDecision.findFirst({
    ...latestGatingDecision,
    where: {
      organizationId: item.organizationId,
      reviewItemId: item.reviewItemId,
      ...latestGatingDecision.where,
    },
  });
  const reviewed = await db.pharmacyPharmacistReviewItem.findFirst({
    where: { organizationId: item.organizationId, id: item.reviewItemId },
    select: { prescriptionLineId: true },
  });
  const refusals = reviewed
    ? await readPrescriptionLineRefusals(db, item.organizationId, [reviewed.prescriptionLineId])
    : new Map<string, LineRefusal>();
  const lineRefusal = reviewed ? (refusals.get(reviewed.prescriptionLineId) ?? null) : null;
  const release = reviewRelease(decision, lineRefusal);
  // The refusal an override overturns, as the decision trigger names it: the prescription line's
  // newest refusal, else this item's own.
  return { ...release, inForce: lineRefusal ?? release.refusal };
}

/** Who may not file the override that clears the refusal holding this review item. */
export async function readOverrideBarred(
  db: ScopedDb,
  organizationId: string,
  reviewItemId: string
): Promise<Set<string>> {
  const rows = await db.$queryRaw<Array<{ userId: string }>>(
    Prisma.sql`SELECT barred AS "userId" FROM pharmacy_rx_override_barred(${organizationId}, ${reviewItemId}) barred`
  );
  return new Set(rows.map((row) => row.userId));
}

export async function readSaleLineReviews(
  db: ScopedDb,
  organizationId: string | undefined,
  saleLineIds: string[],
  options: { hold?: boolean } = {}
) {
  if (!saleLineIds.length) return [];
  const items = await db.pharmacyPharmacistReviewItem.findMany({
    where: { organizationId, saleLineId: { in: saleLineIds } },
    select: { saleLineId: true, prescriptionLineId: true, decisions: latestGatingDecision },
  });
  const refusals = await readPrescriptionLineRefusals(
    db,
    organizationId,
    items.map((item) => item.prescriptionLineId),
    options
  );
  return items.map((item) => ({
    saleLineId: item.saleLineId,
    ...reviewRelease(item.decisions[0], refusals.get(item.prescriptionLineId)),
  }));
}

/**
 * DEV-1071: locks a review item for a pharmacist's decision in the one order every path takes
 * (the decision trigger, controlled dispensing, tender and completion): its bill (FOR SHARE, as
 * the trigger does), then the item, then its prescription line. A refusal of the line being
 * written on another bill commits before the reads that follow, and is seen by them.
 */
export async function lockReviewItem(db: ScopedDb, organizationId: string, reviewItemId: string) {
  await db.$queryRaw`SELECT sale.id FROM pharmacy_sales sale
    JOIN pharmacy_sale_lines line ON line."organizationId" = sale."organizationId" AND line."saleId" = sale.id
    JOIN pharmacy_pharmacist_review_items item ON item."organizationId" = line."organizationId" AND item."saleLineId" = line.id
    WHERE item."organizationId"=${organizationId} AND item.id=${reviewItemId} FOR SHARE OF sale`;
  await db.$queryRaw`SELECT id FROM pharmacy_pharmacist_review_items
    WHERE "organizationId"=${organizationId} AND id=${reviewItemId} FOR UPDATE`;
  await db.$queryRaw`SELECT rx.id FROM pharmacy_prescription_lines rx
    JOIN pharmacy_pharmacist_review_items item ON item."organizationId" = rx."organizationId" AND item."prescriptionLineId" = rx.id
    WHERE item."organizationId"=${organizationId} AND item.id=${reviewItemId} FOR UPDATE OF rx`;
}

/**
 * Locks prescription lines in one pass, in id order, after the bill: the order the decision
 * trigger and controlled dispensing take them in. Each line is held once, so two bills sharing
 * lines never lock them in opposite orders.
 */
export async function holdPrescriptionLines(
  db: ScopedDb,
  organizationId: string | undefined,
  prescriptionLineIds: ReadonlyArray<string>
) {
  const lineIds = [...new Set(prescriptionLineIds.filter(Boolean))].sort();
  if (!lineIds.length) return;
  await db.$executeRaw(
    Prisma.sql`SELECT id FROM pharmacy_prescription_lines WHERE "organizationId"=COALESCE(${organizationId ?? null}::text, current_setting('app.current_organization_id', true)) AND id IN (${Prisma.join(lineIds)}) ORDER BY id FOR UPDATE`
  );
}
