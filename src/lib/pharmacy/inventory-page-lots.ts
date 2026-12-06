import 'server-only';

import type { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

// Prisma loads the composite lot relations with several bind parameters per
// parent row. Limit the parents per include without limiting branch stock.
const LOT_BATCH_SIZE = 1_000;

export function readInventoryPageLots(
  db: ScopedDb,
  scope: { organizationId: string; branchId: string }
) {
  const orderBy: Prisma.PharmacyInventoryLotOrderByWithRelationInput[] = [
    { batch: { expiresAt: 'asc' } },
    { createdAt: 'asc' },
    { id: 'asc' },
  ];
  const include = {
    batch: {
      include: {
        medicine: {
          select: {
            productName: true,
            brandName: true,
            strengths: {
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              select: { value: true, unit: true, ingredient: { select: { name: true } } },
            },
          },
        },
      },
    },
    balances: { include: { location: true } },
    // DEV-727: the received pack hierarchy, so stock reads as boxes + strips.
    packLevel: {
      select: {
        presentation: {
          select: {
            dosageForm: true,
            packLevels: {
              where: { organizationId: scope.organizationId },
              select: {
                id: true,
                level: true,
                parentPackLevelId: true,
                unitsPerParent: true,
              },
            },
          },
        },
      },
    },
  } satisfies Prisma.PharmacyInventoryLotInclude;

  return db.$transaction(
    async (tx) => {
      // Select the full ordered set once, without expanding any includes. Keep
      // its membership, FEFO sort keys and balances on the same snapshot.
      const ids = await tx.pharmacyInventoryLot.findMany({
        where: scope,
        orderBy,
        select: { id: true },
      });
      const lots: Prisma.PharmacyInventoryLotGetPayload<{ include: typeof include }>[] = [];
      for (let start = 0; start < ids.length; start += LOT_BATCH_SIZE) {
        const batch = ids.slice(start, start + LOT_BATCH_SIZE).map(({ id }) => id);
        lots.push(
          ...(await tx.pharmacyInventoryLot.findMany({
            where: { ...scope, id: { in: batch } },
            orderBy,
            include,
          }))
        );
      }
      return lots;
    },
    { isolationLevel: 'RepeatableRead' }
  );
}
