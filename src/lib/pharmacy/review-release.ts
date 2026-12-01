import type { Prisma } from '@/generated/prisma/client';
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

export function reviewRelease(decision?: Decision | null) {
  const signed = decision?.kind === 'SIGN' && decision.signedAt != null;
  const overridden = decision?.kind === 'OVERRIDE' && decision.overrideSignedAt != null;
  return {
    signature: signed || overridden ? decision : null,
    refusal: decision?.kind === 'REFUSE' ? decision : null,
  };
}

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

export async function readSaleLineReviews(
  db: ScopedDb,
  organizationId: string | undefined,
  saleLineIds: string[]
) {
  if (!saleLineIds.length) return [];
  const items = await db.pharmacyPharmacistReviewItem.findMany({
    where: { organizationId, saleLineId: { in: saleLineIds } },
    select: { saleLineId: true, decisions: latestGatingDecision },
  });
  return items.map((item) => ({
    saleLineId: item.saleLineId,
    ...reviewRelease(item.decisions[0]),
  }));
}

export async function lockReviewItem(db: ScopedDb, organizationId: string, reviewItemId: string) {
  await db.$queryRaw`SELECT id FROM pharmacy_pharmacist_review_items
    WHERE "organizationId"=${organizationId} AND id=${reviewItemId} FOR UPDATE`;
}
