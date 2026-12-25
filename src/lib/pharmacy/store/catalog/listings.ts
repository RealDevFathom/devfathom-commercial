import 'server-only';

import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  activateBranchScope,
  catalogStockSql,
  orderPackQuotesBatch,
} from '../../customer-ordering';

export type ShopPack = {
  packLevelId: string;
  productName: string;
  brandName: string | null;
  presentation: string;
  packLabel: string;
  unitsPerPack: number;
  unitPriceMinor: number;
  availablePacks: number;
  family: string;
  prescriptionNeeded: boolean;
};

type ListedPack = ShopPack & { medicineId: string; presentationId: string };

type ShopFilters = {
  search?: string;
  family?: string;
  pack?: string;
  basket?: string[];
  page: number;
  hiddenMedicineIds: string[];
  hiddenFamilies: string[];
};

type Candidate = Omit<ListedPack, 'unitsPerPack' | 'unitPriceMinor' | 'availablePacks'> & {
  wholePackOnly: boolean;
  sellingPriceMinor: number | null;
};

const PAGE_SIZE = 24;

// As in currentPackPrice, select the latest record before reading its selling
// price. A null price clears an override, so do not revive older policies.
function effectiveSellingPrice(organizationId: string, branchId: string | null) {
  return Prisma.sql`(
    SELECT price."sellingPriceMinor" FROM "pharmacy_pack_prices" price
    WHERE price."organizationId" = ${organizationId}
      AND price."packLevelId" = pack."id"
      AND price."presentationId" = presentation."id"
      AND ${branchId === null ? Prisma.sql`price."branchId" IS NULL` : Prisma.sql`price."branchId" = ${branchId}`}
      AND price."effectiveFrom" <= CURRENT_TIMESTAMP
    ORDER BY price."effectiveFrom" DESC
    LIMIT 1
  )`;
}

/** Quote for display or checkout. Call after resolving an enabled shop and participating branch under tenant RLS. */
export async function listShopPacks(
  db: ScopedDb,
  scope: { organizationId: string; branchId: string },
  input: ShopFilters
): Promise<{ items: ListedPack[]; hasMore: boolean }> {
  const offset = (input.page - 1) * PAGE_SIZE;
  if (!Number.isSafeInteger(input.page) || input.page < 1 || !Number.isSafeInteger(offset))
    return { items: [], hasMore: false };

  await activateBranchScope(db, scope);
  const stock = await catalogStockSql(db, scope, input.basket ?? input.pack);
  const search = input.search?.trim();
  const constraints: Prisma.Sql[] = [];
  if (search)
    constraints.push(Prisma.sql`(
      strpos(lower(medicine."productName"), lower(${search})) > 0
      OR strpos(lower(medicine."brandName"), lower(${search})) > 0
      OR strpos(lower(presentation."presentation"), lower(${search})) > 0
    )`);
  if (input.family) constraints.push(Prisma.sql`medicine."productFamily"::text = ${input.family}`);
  if (input.hiddenMedicineIds.length)
    constraints.push(Prisma.sql`medicine."id" NOT IN (${Prisma.join(input.hiddenMedicineIds)})`);
  if (input.hiddenFamilies.length)
    constraints.push(
      Prisma.sql`medicine."productFamily"::text NOT IN (${Prisma.join(input.hiddenFamilies)})`
    );

  // Materialize stock once and look up at most one product per FEFO pair.
  // Under RLS an inlined join can rescan all stock for every medicine.
  const rows = await db.$queryRaw<Candidate[]>(Prisma.sql`
    WITH safe_stock AS MATERIALIZED (${stock}), first_lots AS MATERIALIZED (
      SELECT DISTINCT ON (s."medicineId", s."packLevelId")
             s."medicineId", s."packLevelId", s."unitsPerPack", s."printedMrpMinor",
             SUM(s."availableUnits") OVER pack_size AS units
      FROM safe_stock s
      WHERE s."availableUnits" > 0
        AND ((s."sealedPacks" > 0 AND s."availableUnits" - s."looseUnits" >= s."unitsPerPack") OR NOT EXISTS (
          SELECT 1 FROM "pharmacy_medicines" m
          WHERE m."organizationId" = ${scope.organizationId} AND m."id" = s."medicineId"
            AND m."wholePackOnly"
        ))
      WINDOW pack_size AS (PARTITION BY s."medicineId", s."packLevelId", s."unitsPerPack")
      ORDER BY s."medicineId", s."packLevelId", s."expiresAt" NULLS LAST, s."receivedAt", s."inventoryLotId"
    )
    SELECT product.* FROM first_lots lot
    CROSS JOIN LATERAL (
      SELECT lot."medicineId", lot."packLevelId", presentation."id" AS "presentationId", medicine."productName", medicine."brandName",
             presentation."presentation", pack."level" AS "packLabel", medicine."wholePackOnly",
             medicine."productFamily"::text AS family,
             (medicine."rx" OR medicine."controlled" OR medicine."restricted") AS "prescriptionNeeded",
             COALESCE(${effectiveSellingPrice(scope.organizationId, scope.branchId)},
                      ${effectiveSellingPrice(scope.organizationId, null)}) AS "sellingPriceMinor"
      FROM "pharmacy_medicines" medicine
      JOIN "pharmacy_pack_levels" pack
        ON pack."organizationId" = medicine."organizationId" AND pack."id" = lot."packLevelId"
      JOIN "pharmacy_presentations" presentation
        ON presentation."organizationId" = medicine."organizationId"
       AND presentation."medicineId" = medicine."id" AND presentation."id" = pack."presentationId"
      WHERE medicine."organizationId" = ${scope.organizationId} AND medicine."id" = lot."medicineId"
        AND medicine."saleable"
        AND pack."effectiveFrom" <= CURRENT_TIMESTAMP
        AND (pack."effectiveTo" IS NULL OR pack."effectiveTo" > CURRENT_TIMESTAMP)
        ${constraints.length ? Prisma.sql`AND ${Prisma.join(constraints, ' AND ')}` : Prisma.empty}
      LIMIT 1
    ) product
    WHERE EXISTS (
      SELECT 1 FROM "pharmacy_branches" branch
      WHERE branch."organizationId" = ${scope.organizationId} AND branch."id" = ${scope.branchId}
        AND branch."active"
    )
      AND lot."printedMrpMinor" > 0 AND lot."unitsPerPack" > 0 AND lot.units >= lot."unitsPerPack"
      AND (product."sellingPriceMinor" IS NULL OR product."sellingPriceMinor" > 0)
    ORDER BY product."productName", product."presentation", product."packLabel", product."packLevelId"
    LIMIT ${PAGE_SIZE + 1} OFFSET ${offset}
  `);

  // Stock may have changed since the page read. Take size, count and the
  // printed price ceiling from the same FEFO quote, including the lot-size rules.
  const page = rows.slice(0, PAGE_SIZE);
  const quotes = await orderPackQuotesBatch(db, scope, page);
  const items: ListedPack[] = [];
  for (const row of page) {
    const quote = quotes.get(`${row.medicineId}:${row.packLevelId}`);
    if (!quote?.firstLot || quote.counts.packs < 1) continue;
    const { unitsPerPack } = quote.firstLot;
    const unitPriceMinor = quote.shopUnitPriceMinor;
    if (unitPriceMinor === undefined || !Number.isSafeInteger(unitPriceMinor) || unitPriceMinor < 1)
      continue;
    items.push({
      medicineId: row.medicineId,
      packLevelId: row.packLevelId,
      presentationId: row.presentationId,
      productName: row.productName,
      brandName: row.brandName,
      presentation: row.presentation,
      packLabel: row.packLabel,
      unitsPerPack,
      unitPriceMinor,
      availablePacks: quote.counts.packs,
      family: row.family,
      prescriptionNeeded: row.prescriptionNeeded,
    });
  }
  return { items, hasMore: rows.length > PAGE_SIZE };
}
