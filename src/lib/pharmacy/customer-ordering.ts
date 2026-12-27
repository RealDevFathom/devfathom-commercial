import 'server-only';

import { createHash } from 'node:crypto';

import { Prisma } from '@/generated/prisma/client';
import { can } from '@/lib/abac';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import {
  blockReasonFor,
  byFefo,
  planAllocation,
  PharmacyInventoryError,
  type AllocationScope,
} from './inventory';
import { priceFromLot } from './medicine';
import { validPrescriptionReason } from './order-prescription';
import { saleLineServableUnits } from './counter-pricing';
import { PREPAID_PROVIDER } from './prepaid-tiers';
import { currentPharmacyBusinessDate } from './business-day-clock';
import { reversedTenderRefundIds } from './card-terminal/provider-refunds';
import { deliveryTotals } from './customer-delivery';
import { refundPharmacyTenderRouted } from './refund-entry';
import { requirePharmacyTodayOpenForTrading, saleTotalMinor } from './settlement';
import { MAX_DELIVERY_DISTANCE_METERS } from './delivery-radius-profitability';
import type { ControlledRestorationPin } from './controlled-restoration-authorization';
import {
  addReservedSaleLine,
  changeSaleStatus,
  createSale,
  returnSaleLine,
  prepareOrderReturn,
} from './sales';
import { counterSetAsidesInForce } from './offline-cash-selling';
import {
  DEVICE_QUOTA_HELD,
  loadSaleLineLevels,
  saleLineBuckets,
  type LedgerScope,
  type SaleLineLevel,
} from './stock-ledger';
import { lockStockRowsFrom } from './stock-lock-order';
import {
  prepareShopDispensing,
  recordShopDispensing,
  type ShopDispenseInput,
} from './store/acceptance/dispense';

export type CustomerOrderFulfillment = 'COLLECT' | 'DELIVER';
export type CustomerOrderStatus =
  | 'PROPOSED'
  | 'ACCEPTED'
  | 'PACKING'
  | 'READY_FOR_COLLECTION'
  | 'OUT_FOR_DELIVERY'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'EXPIRED'
  | 'RETURNED';

export class PharmacyCustomerOrderError extends Error {
  constructor(
    readonly reason:
      | 'CUSTOMER_ACCOUNT_REQUIRED'
      | 'CUSTOMER_NOT_FOUND'
      | 'STAFF_ACCESS_REQUIRED'
      | 'ITEM_NOT_ORDERABLE'
      | 'INSUFFICIENT_STOCK'
      | 'QUOTE_CHANGED'
      | 'QUOTE_QUANTITY_UNAVAILABLE'
      | 'INVALID_FULFILLMENT'
      | 'INVALID_STATE'
      | 'ORDER_NOT_FOUND'
      | 'COLLECTION_REASON_REQUIRED'
      | 'COLLECTION_LOTS_REQUIRED'
      | 'REFUND_DRAWER_REQUIRED'
      | 'PAYMENT_RECONCILIATION_REQUIRED'
      | 'RUNNER_REQUIRED'
      | 'SALE_NOT_COMPLETED'
      | 'RESERVATION_UNAVAILABLE'
      | 'INVALID_DELIVERY_DISTANCE'
      | 'REQUEST_KEY_CONFLICT'
      | 'PRESCRIPTION_REQUIRED'
      | 'PRESCRIPTION_REASON_REQUIRED'
      | 'PRESCRIPTION_REFUSED'
      | 'CONTROLLED_DETAILS_REQUIRED'
      | 'WITNESS_REQUIRED'
  ) {
    super(reason);
  }
}

type CatalogRow = {
  medicineId: string;
  productName: string;
  brandName: string | null;
  presentationId: string;
  presentation: string;
  packLevelId: string;
  packLabel: string;
  unitsPerPack: number;
  printedMrpMinor: number;
  availableUnits: number;
};

type ReservationCandidate = {
  inventoryLotId: string;
  stockLocationId: string;
  organizationId: string;
  branchId: string;
  batchState: 'ACTIVE' | 'RECALLED' | 'QUARANTINED';
  disposition:
    'AVAILABLE' | 'QUARANTINE' | 'DAMAGED' | 'DESTROYED' | 'IN_TRANSIT' | 'RETURN_TO_SUPPLIER';
  expiresAt: Date | null;
  receivedAt: Date | null;
  packLevelId: string;
  availableUnits: number;
  unitsPerPack: number;
  printedMrpMinor: number;
  sealedPacks: number;
  looseUnits?: number;
};

const RELEASABLE_ORDER_STATUSES: CustomerOrderStatus[] = [
  'PROPOSED',
  'ACCEPTED',
  'PACKING',
  'READY_FOR_COLLECTION',
];

/** An order can be cancelled or expired, freeing its held stock, up to and including ready. */
export function isCustomerOrderReleaseEligible(status: CustomerOrderStatus) {
  return RELEASABLE_ORDER_STATUSES.includes(status);
}

/** Once an order is ready or out for delivery, the original reservation deadline no longer blocks it. */
export function isCustomerOrderReservationDeadlineEnforced(status: CustomerOrderStatus) {
  return !['READY_FOR_COLLECTION', 'OUT_FOR_DELIVERY'].includes(status);
}

export function isCustomerOrderableMedicine(medicine: {
  saleable: boolean;
  otc: boolean;
  rx: boolean;
  restricted: boolean;
  controlled: boolean;
}) {
  return (
    medicine.saleable &&
    medicine.otc &&
    !medicine.rx &&
    !medicine.restricted &&
    !medicine.controlled
  );
}

export async function activateBranchScope(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>
) {
  await db.$queryRaw(
    Prisma.sql`SELECT set_config('app.current_branch_id', ${scope.branchId}, true)`
  );
}

// Shared prefilter for catalogue pages. Recheck pack sizes and stock with
// orderPackQuotesBatch before displaying the availability of any of these lots.
export async function catalogStockSql(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>,
  packLevelId?: string | string[]
) {
  const holds = await counterSetAsidesInForce(db, scope.organizationId);
  return Prisma.sql`
      SELECT batch."medicineId", lot."packLevelId", lot."id" AS "inventoryLotId",
             lot."unitsPerPack", lot."printedMrpMinor", batch."expiresAt", lot."receivedAt",
             balance."sealedPacks", balance."looseUnits",
             GREATEST(0, balance."onHandUnits" - ${holds ? DEVICE_QUOTA_HELD : Prisma.sql`0`}
               - COALESCE((SELECT SUM(claim."reservedUnits") FROM "pharmacy_supplier_claims" claim
                   WHERE claim."organizationId" = balance."organizationId"
                     AND claim."branchId" = balance."branchId"
                     AND claim."inventoryLotId" = balance."inventoryLotId"
                     AND claim."status" = 'RESERVED'), 0)
               - COALESCE((SELECT SUM(reservation."reservedUnits") FROM "pharmacy_restock_reservations" reservation
                   WHERE reservation."organizationId" = balance."organizationId"
                     AND reservation."branchId" = balance."branchId"
                     AND reservation."inventoryLotId" = balance."inventoryLotId"
                     AND reservation."stockLocationId" = balance."stockLocationId"
                     AND reservation."status" = 'RESERVED'), 0))::integer AS "availableUnits"
      FROM "pharmacy_stock_balances" balance
      JOIN "pharmacy_inventory_lots" lot
        ON lot."organizationId" = balance."organizationId"
       AND lot."branchId" = balance."branchId" AND lot."id" = balance."inventoryLotId"
      JOIN "pharmacy_manufacturing_batches" batch
        ON batch."organizationId" = lot."organizationId" AND batch."id" = lot."manufacturingBatchId"
      WHERE balance."organizationId" = ${scope.organizationId}
        AND balance."branchId" = ${scope.branchId}
        AND balance."disposition" = 'AVAILABLE'
        ${
          packLevelId === undefined
            ? Prisma.empty
            : typeof packLevelId === 'string'
              ? Prisma.sql`AND lot."packLevelId" = ${packLevelId}`
              : packLevelId.length
                ? Prisma.sql`AND lot."packLevelId" IN (${Prisma.join(packLevelId)})`
                : Prisma.sql`AND FALSE`
        }
        AND lot."receivedAt" <= CURRENT_TIMESTAMP
        AND batch."state" = 'ACTIVE'
        -- DEV-853: an unrecorded expiry is never treated as expired.
        AND (batch."expiresAt" IS NULL OR batch."expiresAt" > CURRENT_TIMESTAMP)
  `;
}

export async function listStorefrontCatalog(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>,
  search = ''
) {
  await activateBranchScope(db, scope);
  const stock = await catalogStockSql(db, scope);
  const query = search.trim();
  const rows = await db.$queryRaw<CatalogRow[]>(Prisma.sql`
    WITH safe_stock AS (${stock}), catalog AS (
      SELECT medicine."id" AS "medicineId", medicine."productName", medicine."brandName",
             presentation."id" AS "presentationId", presentation."presentation",
             pack."id" AS "packLevelId", pack."level" AS "packLabel",
             stock."unitsPerPack", stock."printedMrpMinor",
             SUM(stock."availableUnits")::integer AS "availableUnits",
             SUM(SUM(stock."availableUnits")) OVER (
               PARTITION BY medicine."id", presentation."id", pack."id"
             )::integer AS "totalAvailableUnits",
             ROW_NUMBER() OVER (
               PARTITION BY medicine."id", presentation."id", pack."id"
               ORDER BY stock."expiresAt" NULLS LAST, stock."receivedAt" NULLS FIRST, stock."inventoryLotId"
             ) AS price_rank
      FROM safe_stock stock
      JOIN "pharmacy_medicines" medicine
        ON medicine."organizationId" = ${scope.organizationId} AND medicine."id" = stock."medicineId"
      JOIN "pharmacy_pack_levels" pack
        ON pack."organizationId" = medicine."organizationId" AND pack."id" = stock."packLevelId"
      JOIN "pharmacy_presentations" presentation
        ON presentation."organizationId" = medicine."organizationId" AND presentation."id" = pack."presentationId"
      WHERE stock."availableUnits" > 0
        AND medicine."saleable" AND medicine."otc" AND NOT medicine."rx"
        AND NOT medicine."restricted" AND NOT medicine."controlled"
        AND (${query} = '' OR medicine."productName" ILIKE ${`%${query}%`}
          OR COALESCE(medicine."brandName", '') ILIKE ${`%${query}%`}
          OR presentation."presentation" ILIKE ${`%${query}%`})
      GROUP BY medicine."id", medicine."productName", medicine."brandName",
               presentation."id", presentation."presentation", pack."id", pack."level",
               stock."unitsPerPack", stock."printedMrpMinor", stock."expiresAt",
               stock."receivedAt", stock."inventoryLotId"
    )
    SELECT "medicineId", "productName", "brandName", "presentationId", "presentation",
           "packLevelId", "packLabel", "unitsPerPack", "printedMrpMinor",
           "totalAvailableUnits" AS "availableUnits"
    FROM catalog
    WHERE price_rank = 1 AND "availableUnits" > 0
    ORDER BY "productName", "presentation", "packLabel"
    LIMIT 100
  `);
  // Stock can change between reads. Quote the same lot that determined the pack count.
  const quotes = await orderPackQuotesBatch(db, scope, rows);
  return rows.map((row) => {
    const { firstLot, counts } = quotes.get(`${row.medicineId}:${row.packLevelId}`)!;
    const { unitsPerPack, printedMrpMinor } = firstLot ?? row;
    return {
      ...row,
      unitsPerPack,
      printedMrpMinor,
      availableUnits: counts.units,
      availablePacks: counts.packs,
      unitPriceMinor: Number(printedMrpMinor),
    };
  });
}

type BatchedCandidate = ReservationCandidate & { medicineId: string };

/** One read of the candidate rows for any number of (medicine, pack level) pairs. */
async function readCandidateRows(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>,
  medicineIds: readonly string[],
  packLevelIds: readonly string[]
) {
  const holds = await counterSetAsidesInForce(db, scope.organizationId);
  return db.$queryRaw<BatchedCandidate[]>(Prisma.sql`
    SELECT balance."inventoryLotId", balance."stockLocationId", balance."organizationId", balance."branchId",
           batch."medicineId",
           batch."state"::text AS "batchState", balance."disposition"::text AS disposition,
           batch."expiresAt", lot."receivedAt", lot."packLevelId", lot."unitsPerPack", lot."printedMrpMinor",
           balance."sealedPacks", balance."looseUnits",
           (balance."onHandUnits" - ${holds ? DEVICE_QUOTA_HELD : Prisma.sql`0`}
             - COALESCE((SELECT SUM(claim."reservedUnits") FROM "pharmacy_supplier_claims" claim
                 WHERE claim."organizationId" = balance."organizationId"
                   AND claim."branchId" = balance."branchId"
                   AND claim."inventoryLotId" = balance."inventoryLotId"
                   AND claim."status" = 'RESERVED'), 0)
             - COALESCE((SELECT SUM(reservation."reservedUnits") FROM "pharmacy_restock_reservations" reservation
                 WHERE reservation."organizationId" = balance."organizationId"
                   AND reservation."branchId" = balance."branchId"
                   AND reservation."inventoryLotId" = balance."inventoryLotId"
                   AND reservation."stockLocationId" = balance."stockLocationId"
                   AND reservation."status" = 'RESERVED'), 0))::integer AS "availableUnits"
    ${candidateSource(scope, medicineIds, packLevelIds)}
    ORDER BY batch."expiresAt" NULLS LAST, lot."receivedAt" NULLS FIRST,
             balance."inventoryLotId", balance."stockLocationId"
  `);
}

function candidateSource(
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>,
  medicineIds: readonly string[],
  packLevelIds: readonly string[]
) {
  return Prisma.sql`
    FROM "pharmacy_stock_balances" balance
    JOIN "pharmacy_inventory_lots" lot
      ON lot."organizationId" = balance."organizationId"
     AND lot."branchId" = balance."branchId" AND lot."id" = balance."inventoryLotId"
    JOIN "pharmacy_manufacturing_batches" batch
      ON batch."organizationId" = lot."organizationId" AND batch."id" = lot."manufacturingBatchId"
    WHERE balance."organizationId" = ${scope.organizationId}
      AND balance."branchId" = ${scope.branchId}
      AND batch."medicineId" IN (${Prisma.join(medicineIds)})
      AND lot."packLevelId" IN (${Prisma.join(packLevelIds)})`;
}

// A shop acceptance quotes again after taking every affected stock lock in one pass.
export async function lockOrderStock(
  db: ScopedDb,
  scope: LedgerScope,
  lines: readonly { medicineId: string; packLevelId: string }[]
) {
  if (!lines.length) throw new PharmacyCustomerOrderError('ITEM_NOT_ORDERABLE');
  const medicines = lines.map((line) => line.medicineId);
  const levels = lines.map((line) => line.packLevelId);
  await lockStockRowsFrom(
    db,
    scope.organizationId,
    Prisma.sql`
    SELECT batch.id AS "batchId", batch."medicineId", balance."branchId", balance."inventoryLotId",
           balance."stockLocationId", balance."disposition"::text AS disposition
    ${candidateSource(scope, medicines, levels)}`
  );
}

export async function reservationCandidates(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>,
  medicineId: string,
  packLevelId: string,
  options: { lock?: boolean } = {}
): Promise<ReservationCandidate[]> {
  // DEV-825: lock the balances in the global key order (stock-lock-order.ts),
  // the order a counter sale locks the same rows in, then read them in FEFO
  // order in a separate statement so the read sees what committed during a wait.
  // T3g: a read-only listing (`reservableOrderPacks`) takes no locks; a reservation always does.
  if (options.lock !== false)
    await lockStockRowsFrom(
      db,
      scope.organizationId,
      Prisma.sql`
    SELECT balance."branchId", balance."inventoryLotId", balance."stockLocationId",
           balance."disposition"::text AS "disposition"
    ${candidateSource(scope, [medicineId], [packLevelId])}`,
      { balance: true }
    );
  return readCandidateRows(db, scope, [medicineId], [packLevelId]);
}

/** A blocked lot must never set the pack size or price, even if it still has a balance.
 * Candidates are already in first-expiry, first-out order. */
export function firstOrderableLot(
  candidates: readonly ReservationCandidate[],
  packLevelId: string,
  scope: AllocationScope
) {
  return candidates.find(
    (candidate) =>
      candidate.packLevelId === packLevelId && blockReasonFor(candidate, scope) === null
  );
}

/**
 * T3g: the packs an order for this medicine and pack level could reserve right now, by the
 * very rule `reserveOrderLine` applies: the line takes the first lot's size, and only the lots
 * that size may be drawn from (`saleLineLotFits`) count, whole sealed packs only from a lot
 * received at another pack size. Read only. The storefront shows this and nothing more.
 */
export async function reservableOrderPacks(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>,
  medicineId: string,
  packLevelId: string
): Promise<{ units: number; packs: number }> {
  const candidates = await reservationCandidates(db, scope, medicineId, packLevelId, {
    lock: false,
  });
  const quote = await orderPackQuote(db, scope, packLevelId, candidates);
  return quote.counts;
}

type OrderPackQuote = {
  firstLot: ReservationCandidate | undefined;
  frozenSizeOnly: boolean;
  shopUnitPriceMinor?: number;
  counts: { units: number; packs: number };
};

/** The rule itself, over candidates already read; `levels` spares its one query when preloaded. */
async function orderPackQuote(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>,
  packLevelId: string,
  candidates: readonly ReservationCandidate[],
  levels?: readonly SaleLineLevel[],
  shopPrice?: number | null
): Promise<OrderPackQuote> {
  const at = new Date();
  const firstLot = firstOrderableLot(candidates, packLevelId, { ...scope, at });
  const size = Number(firstLot?.unitsPerPack);
  if (!firstLot || !Number.isSafeInteger(size) || size <= 0) {
    return { firstLot, frozenSizeOnly: false, counts: { units: 0, packs: 0 } };
  }
  const sized = await saleLineBuckets(
    db,
    scope,
    { packLevelId, canonicalUnitsPerSaleUnit: size, saleUnit: 'PACK' },
    candidates.map((candidate) => ({
      ...candidate,
      availableUnits: Number(candidate.availableUnits),
    })),
    at,
    levels
  );
  const frozenSizeOnly = sized.wholePacks.has(firstLot.inventoryLotId);
  const shopUnitPriceMinor =
    shopPrice === undefined
      ? undefined
      : frozenSizeOnly
        ? firstLot.printedMrpMinor
        : Math.min(shopPrice ?? firstLot.printedMrpMinor, firstLot.printedMrpMinor);
  // An accepted basket must draw in the same FEFO order as planAllocation.
  // A cheaper lot caps the quantity at this price. Never skip it to reach a
  // later expensive lot or advertise packs that cannot be reserved together.
  const rows = shopUnitPriceMinor === undefined ? sized.rows : [...sized.rows].sort(byFefo);
  let units = 0;
  for (const row of rows) {
    if (
      blockReasonFor(row, {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        at,
      }) !== null
    )
      continue;
    if (
      shopUnitPriceMinor !== undefined &&
      (row.unitsPerPack !== size || row.printedMrpMinor < shopUnitPriceMinor)
    )
      break;
    units += Number(row.availableUnits);
  }
  return {
    firstLot,
    frozenSizeOnly,
    shopUnitPriceMinor,
    counts: { units, packs: Math.floor(units / size) },
  };
}

/**
 * The storefront page's availability in a bounded number of queries (candidates, then
 * pack levels), by the same rule as `reservableOrderPacks`, which stays the single source.
 * Keyed `${medicineId}:${packLevelId}`.
 */
export async function reservableOrderPacksBatch(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>,
  pairs: readonly { medicineId: string; packLevelId: string }[]
): Promise<Map<string, { units: number; packs: number }>> {
  const quotes = await orderPackQuotesBatch(db, scope, pairs);
  const result = new Map<string, { units: number; packs: number }>();
  for (const [key, quote] of quotes) result.set(key, quote.counts);
  return result;
}

// Existing holds (including desk orders) can consume sealed stock. Start with
// the sealed count before subtracting holds, even if many units were broken loose.
function shopSealedUnits(row: ReservationCandidate) {
  return saleLineServableUnits('WHOLE_PACKS', {
    ...row,
    availableUnits: Number(row.availableUnits) - Number(row.looseUnits ?? 0),
  });
}

export async function orderPackQuotesBatch(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>,
  pairs: readonly {
    medicineId: string;
    packLevelId: string;
    wholePackOnly?: boolean;
    sellingPriceMinor?: number | null;
  }[]
): Promise<Map<string, OrderPackQuote>> {
  const result = new Map<string, OrderPackQuote>();
  if (!pairs.length) return result;
  const medicineIds = [...new Set(pairs.map((pair) => pair.medicineId))];
  const packLevelIds = [...new Set(pairs.map((pair) => pair.packLevelId))];
  const rows = await readCandidateRows(db, scope, medicineIds, packLevelIds);
  const byPair = new Map<string, ReservationCandidate[]>();
  for (const row of rows) {
    const key = `${row.medicineId}:${row.packLevelId}`;
    const group = byPair.get(key);
    if (group) group.push(row);
    else byPair.set(key, [row]);
  }
  // Every pack level a lot or a line names; one read serves all pairs.
  const levelIds = [
    ...new Set([
      ...packLevelIds,
      ...rows.map((row) => row.packLevelId).filter((id): id is string => Boolean(id)),
    ]),
  ];
  const levels = await loadSaleLineLevels(db, scope, levelIds);
  for (const pair of pairs) {
    const key = `${pair.medicineId}:${pair.packLevelId}`;
    if (result.has(key)) continue;
    const candidates = byPair.get(key) ?? [];
    // Only the public shop supplies the counter's whole-pack restriction.
    // Remove loose units before FEFO so they cannot set the pack size or price.
    const stock = pair.wholePackOnly
      ? candidates.map((row) => ({
          ...row,
          availableUnits: shopSealedUnits(row),
        }))
      : candidates;
    result.set(
      key,
      await orderPackQuote(db, scope, pair.packLevelId, stock, levels, pair.sellingPriceMinor)
    );
  }
  return result;
}

type QuotedPack = { unitsPerPack: number; unitPriceMinor: number };

async function reserveOrderLine(
  db: ScopedDb,
  scope: LedgerScope,
  input: {
    orderId: string;
    orderLineId: string;
    medicineId: string;
    packLevelId: string;
    productName: string;
    saleUnit: 'PACK' | 'STRIP' | 'UNIT';
    canonicalUnitsPerSaleUnit: number;
    requiredUnits: number;
    wholePackOnly?: boolean;
    shopPrice?: boolean;
    quotedPack?: QuotedPack;
  }
) {
  const candidates = await reservationCandidates(db, scope, input.medicineId, input.packLevelId);
  const at = new Date();
  // T3e review 3: reserve only what the sale allocator will hand over for this line
  // (`saleLineLotFits`), so an order is never left holding a lot its hand-off refuses.
  const sized = await saleLineBuckets(
    db,
    scope,
    {
      packLevelId: input.packLevelId,
      canonicalUnitsPerSaleUnit: input.canonicalUnitsPerSaleUnit,
      saleUnit: input.saleUnit,
    },
    candidates.map((candidate) => ({
      ...candidate,
      wholePackOnly: input.wholePackOnly,
      availableUnits: input.wholePackOnly
        ? shopSealedUnits(candidate)
        : Number(candidate.availableUnits),
    })),
    at
  );
  let plan;
  try {
    plan = planAllocation({
      candidates: sized.rows,
      requiredUnits: input.requiredUnits,
      scope: { organizationId: scope.organizationId, branchId: scope.branchId, at },
    });
  } catch (error) {
    if (error instanceof PharmacyInventoryError) {
      throw new PharmacyCustomerOrderError('INSUFFICIENT_STOCK');
    }
    throw error;
  }

  // A larger order may draw from later FEFO lots. A full pack costs its printed MRP.
  const { quotedPack } = input;
  if (quotedPack) {
    const lots = new Map(sized.rows.map((row) => [row.inventoryLotId, row]));
    for (const allocation of plan.allocations) {
      const lot = lots.get(allocation.inventoryLotId);
      if (
        !lot ||
        Number(lot.unitsPerPack) !== quotedPack.unitsPerPack ||
        (input.shopPrice
          ? Number(lot.printedMrpMinor) < quotedPack.unitPriceMinor
          : Number(lot.printedMrpMinor) !== quotedPack.unitPriceMinor)
      ) {
        throw new PharmacyCustomerOrderError('QUOTE_QUANTITY_UNAVAILABLE');
      }
    }
  }

  for (const allocation of plan.allocations) {
    const demand = await db.unfulfilledDemandEvent.create({
      data: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        requestedMedicineId: input.medicineId,
        requestedText: input.productName,
        saleUnit: input.saleUnit,
        quantity: allocation.units,
        reason: 'SERVICE_FAILURE',
        inventoryRuleSnapshot: {
          source: 'MKT_ORDER_RESERVATION',
          orderId: input.orderId,
          orderLineId: input.orderLineId,
        },
        capturedByUserId: scope.actorId,
      },
    });
    const interest = await db.pharmacyRestockInterest.create({
      data: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        demandEventId: demand.id,
        orderLineId: input.orderLineId,
        reserveOnArrival: false,
        quantityUnits: allocation.units,
        campaignKey: `order:${input.orderId}`,
        createdByUserId: scope.actorId,
      },
    });
    await db.pharmacyRestockReservation.create({
      data: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        interestId: interest.id,
        inventoryLotId: allocation.inventoryLotId,
        stockLocationId: allocation.stockLocationId,
        reservedUnits: allocation.units,
      },
    });
  }
}

async function resolveCustomer(
  db: ScopedDb,
  organizationId: string,
  actorUserId: string,
  customerId: string | undefined,
  staff: boolean
) {
  if (customerId && !staff) throw new PharmacyCustomerOrderError('STAFF_ACCESS_REQUIRED');
  const customer = await db.pharmacyCustomer.findFirst({
    where: customerId
      ? { id: customerId, organizationId, active: true }
      : { organizationId, userId: actorUserId, active: true },
  });
  if (!customer) {
    throw new PharmacyCustomerOrderError(
      customerId ? 'CUSTOMER_NOT_FOUND' : 'CUSTOMER_ACCOUNT_REQUIRED'
    );
  }
  return customer;
}

export async function placeCustomerOrder(
  db: ScopedDb,
  scope: LedgerScope,
  input: {
    customerId?: string;
    staff: boolean;
    fulfillment: CustomerOrderFulfillment;
    intendedPaymentMethod: 'CASH' | 'CARD' | 'BANK_TRANSFER' | 'WALLET' | 'CREDIT';
    addressLine?: string;
    city?: string;
    deliveryInstructions?: string;
    reservationMinutes?: number;
    /** X11a: a retry with the same key and payload returns the first order. */
    clientRequestKey?: string;
    lines: Array<{
      medicineId: string;
      presentationId: string;
      packLevelId: string;
      saleUnit: 'PACK';
      quantity: number;
      quotedPack?: QuotedPack;
    }>;
  },
  // From decideShopRequest only, after locking and revalidating the persisted quote.
  // Never read from the protected place procedure's input.
  shop?: { requestId: string; lines: { packLevelId: string; prescriptionNeeded: boolean }[] }
) {
  await activateBranchScope(db, scope);
  const customer = await resolveCustomer(
    db,
    scope.organizationId,
    scope.actorId,
    input.customerId,
    input.staff
  );
  const addressLine = input.addressLine?.trim();
  const city = input.city?.trim();
  if (
    (input.fulfillment === 'DELIVER' && (!addressLine || !city)) ||
    (input.fulfillment === 'COLLECT' && (addressLine || city || input.deliveryInstructions))
  ) {
    throw new PharmacyCustomerOrderError('INVALID_FULFILLMENT');
  }
  const branch = await db.pharmacyBranch.findFirst({
    where: { id: scope.branchId, organizationId: scope.organizationId, active: true },
  });
  if (!branch) throw new PharmacyCustomerOrderError('ORDER_NOT_FOUND');

  const clientRequestKey = input.clientRequestKey?.trim() || undefined;
  let requestFingerprint: string | undefined;
  if (clientRequestKey) {
    requestFingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          scope.branchId,
          input.fulfillment,
          input.intendedPaymentMethod,
          addressLine ?? null,
          city ?? null,
          input.deliveryInstructions?.trim() || null,
          input.reservationMinutes ?? null,
          input.lines.map((line) => [
            line.medicineId,
            line.presentationId,
            line.packLevelId,
            line.saleUnit,
            line.quantity,
            // Keep the original fingerprint for requests without a quote.
            ...(line.quotedPack
              ? [line.quotedPack.unitsPerPack, line.quotedPack.unitPriceMinor]
              : []),
          ]),
        ])
      )
      .digest('hex');
    // Serialise identical keys: the second request waits, then finds the first order.
    await db.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`order-request:${scope.organizationId}:${customer.id}:${clientRequestKey}`},0))`;
    const existing = await db.pharmacyCustomerOrder.findFirst({
      where: { organizationId: scope.organizationId, customerId: customer.id, clientRequestKey },
      select: { id: true, branchId: true, requestFingerprint: true },
    });
    if (existing) {
      if (existing.requestFingerprint !== requestFingerprint) {
        throw new PharmacyCustomerOrderError('REQUEST_KEY_CONFLICT');
      }
      return readCustomerOrder(db, scope.organizationId, existing.id);
    }
  }

  const order = await db.pharmacyCustomerOrder.create({
    data: {
      clientRequestKey,
      requestFingerprint,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      customerId: customer.id,
      placedByUserId: scope.actorId,
      fulfillment: input.fulfillment,
      intendedPaymentMethod: input.intendedPaymentMethod,
      addressLine: input.fulfillment === 'DELIVER' ? addressLine : null,
      city: input.fulfillment === 'DELIVER' ? city : null,
      deliveryInstructions:
        input.fulfillment === 'DELIVER' ? input.deliveryInstructions?.trim() || null : null,
      reservationExpiresAt: new Date(
        Date.now() + Math.min(Math.max(input.reservationMinutes ?? 30, 5), 120) * 60_000
      ),
    },
  });

  for (const { quotedPack, ...inputLine } of input.lines) {
    const medicine = await db.medicine.findFirst({
      where: {
        id: inputLine.medicineId,
        organizationId: scope.organizationId,
      },
      include: {
        presentations: {
          where: { id: inputLine.presentationId },
          include: { packLevels: { where: { id: inputLine.packLevelId } } },
        },
      },
    });
    const approved = shop?.lines.find((line) => line.packLevelId === inputLine.packLevelId);
    if (
      !medicine ||
      (shop
        ? !input.staff ||
          !approved ||
          !quotedPack ||
          !medicine.saleable ||
          approved.prescriptionNeeded !==
            (medicine.rx || medicine.restricted || medicine.controlled)
        : !isCustomerOrderableMedicine(medicine)) ||
      medicine.presentations[0]?.packLevels.length !== 1
    ) {
      throw new PharmacyCustomerOrderError('ITEM_NOT_ORDERABLE');
    }
    if (
      !Number.isSafeInteger(inputLine.quantity) ||
      inputLine.quantity <= 0 ||
      inputLine.saleUnit !== 'PACK'
    ) {
      throw new PharmacyCustomerOrderError('ITEM_NOT_ORDERABLE');
    }
    const candidates = await reservationCandidates(
      db,
      scope,
      inputLine.medicineId,
      inputLine.packLevelId
    );
    if (shop && medicine.wholePackOnly) {
      for (const row of candidates) row.availableUnits = shopSealedUnits(row);
    }
    const firstLot = firstOrderableLot(candidates, inputLine.packLevelId, {
      ...scope,
      at: new Date(),
    });
    if (!firstLot) throw new PharmacyCustomerOrderError('INSUFFICIENT_STOCK');
    const canonicalUnitsPerSaleUnit = Number(firstLot.unitsPerPack);
    if (!Number.isSafeInteger(canonicalUnitsPerSaleUnit) || canonicalUnitsPerSaleUnit <= 0) {
      throw new PharmacyCustomerOrderError('ITEM_NOT_ORDERABLE');
    }
    const requiredUnits = inputLine.quantity * canonicalUnitsPerSaleUnit;
    if (!Number.isSafeInteger(requiredUnits)) {
      throw new PharmacyCustomerOrderError('ITEM_NOT_ORDERABLE');
    }
    const pricing = priceFromLot({
      printedMrpMinor: Number(firstLot.printedMrpMinor),
      canonicalUnitsInPack: Number(firstLot.unitsPerPack),
      canonicalUnitsPerSaleUnit,
    });
    const unitPriceMinor = shop && quotedPack ? quotedPack.unitPriceMinor : pricing.unitPriceMinor;
    if (
      quotedPack &&
      (quotedPack.unitsPerPack !== canonicalUnitsPerSaleUnit ||
        (shop
          ? unitPriceMinor > pricing.unitPriceMinor
          : unitPriceMinor !== quotedPack.unitPriceMinor))
    ) {
      throw new PharmacyCustomerOrderError('QUOTE_CHANGED');
    }
    const line = await db.pharmacyCustomerOrderLine.create({
      data: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        orderId: order.id,
        ...inputLine,
        canonicalUnitsPerSaleUnit,
        canonicalUnits: requiredUnits,
        unitPriceMinor,
        lineTotalMinor: unitPriceMinor * inputLine.quantity,
      },
    });
    await reserveOrderLine(db, scope, {
      orderId: order.id,
      orderLineId: line.id,
      medicineId: line.medicineId,
      packLevelId: line.packLevelId,
      productName: medicine.productName,
      saleUnit: line.saleUnit,
      canonicalUnitsPerSaleUnit,
      requiredUnits,
      wholePackOnly: shop && medicine.wholePackOnly,
      shopPrice: Boolean(shop),
      quotedPack,
    });
  }
  await appendOrderEvent(
    db,
    scope,
    order.id,
    'PLACED',
    null,
    'PROPOSED',
    shop
      ? {
          shopRequestId: shop.requestId,
          prescriptionReviewed: shop.lines.some((line) => line.prescriptionNeeded),
        }
      : undefined
  );
  return readCustomerOrder(db, scope.organizationId, order.id);
}

const orderInclude = {
  branch: { select: { id: true, name: true, city: true } },
  customer: { select: { id: true, displayName: true, phoneLast4: true } },
  runner: { select: { id: true, name: true } },
  lines: {
    include: { medicine: { select: { productName: true, brandName: true } } },
    orderBy: { createdAt: 'asc' as const },
  },
  events: { orderBy: { occurredAt: 'asc' as const } },
  deliveryEvidence: {
    select: { id: true, action: true, occurredAt: true, amountMinor: true },
    orderBy: [{ occurredAt: 'asc' as const }, { id: 'asc' as const }],
  },
} satisfies Prisma.PharmacyCustomerOrderInclude;

// Staff event details can contain private reasons. Keep them out of customer
// tracking and idempotent placement responses, even when the order has moved on.
const customerOrderInclude = {
  ...orderInclude,
  events: {
    ...orderInclude.events,
    select: { id: true, kind: true, fromStatus: true, toStatus: true, occurredAt: true },
  },
} satisfies Prisma.PharmacyCustomerOrderInclude;

function readCustomerOrder(db: ScopedDb, organizationId: string, orderId: string) {
  return db.pharmacyCustomerOrder.findFirst({
    where: { id: orderId, organizationId },
    include: customerOrderInclude,
  });
}

async function readOrder(db: ScopedDb, organizationId: string, orderId: string) {
  return db.pharmacyCustomerOrder.findFirst({
    where: { id: orderId, organizationId },
    include: orderInclude,
  });
}

export async function listMyCustomerOrders(db: ScopedDb, organizationId: string, userId: string) {
  const customer = await db.pharmacyCustomer.findFirst({
    where: { organizationId, userId, active: true },
    select: { id: true },
  });
  if (!customer) return [];
  return db.pharmacyCustomerOrder.findMany({
    where: { organizationId, customerId: customer.id },
    include: customerOrderInclude,
    orderBy: { createdAt: 'desc' },
  });
}

export async function listStaffCustomerOrders(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>
) {
  await activateBranchScope(db, scope);
  return db.pharmacyCustomerOrder.findMany({
    where: { organizationId: scope.organizationId, branchId: scope.branchId },
    include: {
      ...orderInclude,
      counterSale: {
        select: { status: true, lines: { select: { medicine: { select: { controlled: true } } } } },
      },
      shopOrder: { select: { id: true, prescriptionNeeded: true } },
    },
    orderBy: [{ status: 'asc' }, { createdAt: 'asc' }],
  });
}

async function appendOrderEvent(
  db: ScopedDb,
  scope: LedgerScope,
  orderId: string,
  kind: Parameters<typeof db.pharmacyCustomerOrderEvent.create>[0]['data']['kind'],
  fromStatus: CustomerOrderStatus | null,
  toStatus: CustomerOrderStatus,
  detail?: Prisma.InputJsonValue
) {
  return db.pharmacyCustomerOrderEvent.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      orderId,
      kind,
      fromStatus,
      toStatus,
      actorUserId: scope.actorId,
      detail,
    },
  });
}

export async function releaseOrderReservations(db: ScopedDb, scope: LedgerScope, orderId: string) {
  const at = new Date();
  const interests = await db.pharmacyRestockInterest.findMany({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      orderLine: { orderId },
    },
    select: { id: true, demandEventId: true },
  });
  const interestIds = interests.map((interest) => interest.id);
  await db.pharmacyRestockReservation.updateMany({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      interestId: { in: interestIds },
      status: 'RESERVED',
    },
    data: { status: 'RELEASED', settledAt: at },
  });
  await db.pharmacyRestockInterest.updateMany({
    where: { organizationId: scope.organizationId, id: { in: interestIds } },
    data: { status: 'OPTED_OUT' },
  });
  await db.unfulfilledDemandEvent.updateMany({
    where: {
      organizationId: scope.organizationId,
      id: { in: interests.map((interest) => interest.demandEventId) },
      status: 'OPEN',
    },
    data: { status: 'CLOSED', closedAt: at },
  });
}

export async function cancelMyCustomerOrder(db: ScopedDb, scope: LedgerScope, orderId: string) {
  await activateBranchScope(db, scope);
  await db.$queryRaw(
    Prisma.sql`SELECT id FROM "pharmacy_customer_orders" WHERE "organizationId"=${scope.organizationId} AND "branchId"=${scope.branchId} AND id=${orderId} FOR UPDATE`
  );
  const customer = await db.pharmacyCustomer.findFirst({
    where: { organizationId: scope.organizationId, userId: scope.actorId, active: true },
    select: { id: true },
  });
  if (!customer) throw new PharmacyCustomerOrderError('CUSTOMER_NOT_FOUND');
  const order = await db.pharmacyCustomerOrder.findFirst({
    where: {
      id: orderId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      customerId: customer.id,
    },
  });
  if (!order) throw new PharmacyCustomerOrderError('ORDER_NOT_FOUND');
  if (order.status !== 'PROPOSED' || order.counterSaleId) {
    throw new PharmacyCustomerOrderError('INVALID_STATE');
  }
  await releaseOrderReservations(db, scope, order.id);
  const cancelledAt = new Date();
  await db.pharmacyCustomerOrder.update({
    where: { organizationId_id: { organizationId: scope.organizationId, id: order.id } },
    data: { status: 'CANCELLED', cancelledAt },
  });
  await appendOrderEvent(db, scope, order.id, 'CANCELLED', 'PROPOSED', 'CANCELLED');
  return readCustomerOrder(db, scope.organizationId, order.id);
}

const STAFF_TRANSITIONS = {
  accept: { from: 'PROPOSED', to: 'ACCEPTED', kind: 'ACCEPTED', at: 'acceptedAt' },
  pack: { from: 'ACCEPTED', to: 'PACKING', kind: 'PACKING_STARTED', at: 'packedAt' },
  ready: {
    from: 'PACKING',
    to: 'READY_FOR_COLLECTION',
    kind: 'READY_FOR_COLLECTION',
    at: 'readyAt',
  },
  dispatch: {
    from: 'PACKING',
    to: 'OUT_FOR_DELIVERY',
    kind: 'OUT_FOR_DELIVERY',
    at: 'outForDeliveryAt',
  },
} as const;

// Runs inside the caller's transaction, after locking the order. Revalidate the
// held lots themselves: selecting a fresh FEFO plan could silently swap stock.
async function revalidateOrderReservations(
  db: ScopedDb,
  scope: LedgerScope,
  orderId: string,
  shop?: {
    status: string;
    prescriptionNeeded: boolean;
    decidedByUserId: string | null;
    prescriptionFileRef: string | null;
  } | null
) {
  const lines = await db.pharmacyCustomerOrderLine.findMany({
    where: { organizationId: scope.organizationId, branchId: scope.branchId, orderId },
    select: { id: true, canonicalUnits: true },
  });
  const handoffRows = Prisma.sql`
    FROM "pharmacy_restock_reservations" reservation
    JOIN "pharmacy_restock_interests" interest
      ON interest."organizationId" = reservation."organizationId"
     AND interest."branchId" = reservation."branchId" AND interest.id = reservation."interestId"
    JOIN "pharmacy_customer_order_lines" line
      ON line."organizationId" = interest."organizationId"
     AND line."branchId" = interest."branchId" AND line.id = interest."orderLineId"
    JOIN "pharmacy_stock_balances" balance
      ON balance."organizationId" = reservation."organizationId"
     AND balance."branchId" = reservation."branchId"
     AND balance."inventoryLotId" = reservation."inventoryLotId"
     AND balance."stockLocationId" = reservation."stockLocationId"
     AND balance.disposition = 'AVAILABLE'
    JOIN "pharmacy_inventory_lots" lot
      ON lot."organizationId" = balance."organizationId"
     AND lot."branchId" = balance."branchId" AND lot.id = balance."inventoryLotId"
     AND lot."packLevelId" = line."packLevelId"
    JOIN "pharmacy_manufacturing_batches" batch
      ON batch."organizationId" = lot."organizationId" AND batch.id = lot."manufacturingBatchId"
     AND batch."medicineId" = line."medicineId"
    JOIN "pharmacy_medicines" medicine
      ON medicine."organizationId" = batch."organizationId" AND medicine.id = batch."medicineId"
    WHERE reservation."organizationId" = ${scope.organizationId}
      AND reservation."branchId" = ${scope.branchId} AND line."orderId" = ${orderId}
      AND reservation.status = 'RESERVED'`;
  const holds = await counterSetAsidesInForce(db, scope.organizationId);
  const query = Prisma.sql`
    /* handoff_reservations */
    SELECT interest."orderLineId", reservation."reservedUnits",
           balance."inventoryLotId", balance."stockLocationId",
           balance."organizationId", balance."branchId",
           balance."disposition"::text AS disposition, batch."state"::text AS "batchState",
           batch."expiresAt", lot."receivedAt",
           medicine.saleable, medicine.otc, medicine.rx, medicine.restricted, medicine.controlled,
           (balance."onHandUnits"
             - ${shop ? Prisma.sql`CASE WHEN medicine."wholePackOnly" THEN balance."looseUnits" ELSE 0 END` : Prisma.sql`0`}
             - ${holds ? DEVICE_QUOTA_HELD : Prisma.sql`0`} - COALESCE((
             SELECT SUM(other."reservedUnits") FROM "pharmacy_restock_reservations" other
             WHERE other."organizationId" = balance."organizationId"
               AND other."branchId" = balance."branchId"
               AND other."inventoryLotId" = balance."inventoryLotId"
               AND other."stockLocationId" = balance."stockLocationId"
               AND other.status = 'RESERVED' AND other.id <> reservation.id
           ), 0) - COALESCE((
             SELECT SUM(claim."reservedUnits") FROM "pharmacy_supplier_claims" claim
             WHERE claim."organizationId" = balance."organizationId"
               AND claim."branchId" = balance."branchId"
               AND claim."inventoryLotId" = balance."inventoryLotId"
               AND claim.status = 'RESERVED'
           ), 0))::integer AS "availableUnits"
    ${handoffRows}
    ORDER BY batch.id, lot.id, balance."stockLocationId", reservation.id
  `;
  // DEV-825: batch, medicine, lot, then balance, each class in key order
  // (stock-lock-order.ts), and only then the reservations hanging off them.
  await lockStockRowsFrom(
    db,
    scope.organizationId,
    Prisma.sql`
    /* handoff_reservations */
    SELECT batch.id AS "batchId", medicine.id AS "medicineId", balance."branchId",
           balance."inventoryLotId", balance."stockLocationId",
           balance."disposition"::text AS "disposition"
    ${handoffRows}`
  );
  await db.$queryRaw(Prisma.sql`${query} FOR UPDATE OF reservation`);
  // Read again after any lock wait so reservation/claim totals use a fresh
  // READ COMMITTED snapshot; competing stock writers also lock the balance.
  const reservations = await db.$queryRaw<
    (ReservationCandidate &
      Parameters<typeof isCustomerOrderableMedicine>[0] & {
        orderLineId: string;
        reservedUnits: number;
      })[]
  >(query);
  const at = new Date();
  const coverage = new Map<string, number>();
  for (const reservation of reservations) {
    if (
      (shop
        ? shop.status !== 'ACCEPTED' ||
          !shop.decidedByUserId ||
          !reservation.saleable ||
          ((reservation.rx || reservation.restricted || reservation.controlled) &&
            (!shop.prescriptionNeeded || !shop.prescriptionFileRef))
        : !isCustomerOrderableMedicine(reservation)) ||
      blockReasonFor(reservation, { ...scope, at }) ||
      !Number.isSafeInteger(reservation.reservedUnits) ||
      reservation.reservedUnits <= 0 ||
      reservation.availableUnits < reservation.reservedUnits
    ) {
      throw new PharmacyCustomerOrderError('RESERVATION_UNAVAILABLE');
    }
    coverage.set(
      reservation.orderLineId,
      (coverage.get(reservation.orderLineId) ?? 0) + reservation.reservedUnits
    );
  }
  if (
    lines.length === 0 ||
    coverage.size !== lines.length ||
    lines.some((line) => coverage.get(line.id) !== line.canonicalUnits)
  ) {
    throw new PharmacyCustomerOrderError('RESERVATION_UNAVAILABLE');
  }
  return reservations;
}

/** The picker and dispatch must agree, including when assignment or permission changes. */
export async function eligibleOrderRunners(
  db: ScopedDb,
  organizationId: string,
  branchIds: string[] | null,
  runnerId?: string
) {
  if (branchIds?.length === 0) return [];
  const assignment = {
    organizationId,
    active: true,
    ...(branchIds ? { branchId: { in: branchIds } } : {}),
  };
  const where = {
    organizationId,
    organizationRoleId: { not: null },
    status: 'ACTIVE' as const,
    ...(runnerId ? { id: runnerId } : {}),
  };
  const select = {
    id: true,
    name: true,
    role: true,
    status: true,
    department: true,
    organizationRole: { select: { isSystem: true, key: true } },
    pharmacyBranchAssignments: { where: assignment, select: { id: true }, take: 1 },
  } as const;
  const candidates = await db.user.findMany({
    where: {
      ...where,
      ...(branchIds ? { pharmacyBranchAssignments: { some: assignment } } : {}),
    },
    select,
  });
  // The system Owner is eligible at every branch even without an assignment.
  if (branchIds)
    candidates.push(
      ...(await db.user.findMany({
        where: {
          ...where,
          organizationRole: { organizationId, isSystem: true, key: 'owner' },
          pharmacyBranchAssignments: { none: assignment },
        },
        select,
      }))
    );
  const result = [];
  for (const candidate of candidates) {
    const systemOwner =
      candidate.organizationRole?.isSystem && candidate.organizationRole.key === 'owner';
    if (
      (systemOwner || candidate.pharmacyBranchAssignments.length > 0) &&
      (await can(candidate, 'pharmacy:orders', undefined, { db }))
    ) {
      result.push({ id: candidate.id, name: candidate.name });
    }
  }
  return result.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

type UncollectedBillInput = {
  deviceId?: string;
  verifiedLotIds?: string[];
  controlledWitness?: ControlledRestorationPin;
};

/** The linked bill owns the units after checkout. Serialize with other bill and tender writes. */
async function closeUncollectedBill(
  db: ScopedDb,
  scope: LedgerScope,
  saleId: string,
  reason: string,
  input: UncollectedBillInput,
  authorizeRefund?: () => Promise<void>
) {
  await db.$queryRaw(
    Prisma.sql`SELECT id FROM pharmacy_sales WHERE id=${saleId} AND "organizationId"=${scope.organizationId} AND "branchId"=${scope.branchId} FOR UPDATE`
  );
  const sale = await db.pharmacySale.findFirstOrThrow({
    where: { id: saleId, organizationId: scope.organizationId, branchId: scope.branchId },
    include: {
      tenders: { include: { refunds: true } },
      customerOrder: { select: { shopOrder: { select: { id: true } } } },
      lines: {
        include: {
          allocations: true,
          returnLines: true,
          unidentifiedReturnHolds: true,
          medicine: { select: { controlled: true } },
        },
      },
    },
  });
  if (sale.status === 'VOID') return;
  if (!['OPEN', 'HELD', 'COMPLETED'].includes(sale.status))
    throw new PharmacyCustomerOrderError('INVALID_STATE');
  const reversed = await reversedTenderRefundIds(
    db,
    scope,
    sale.tenders.filter((t) => t.type === 'CARD').flatMap((t) => t.refunds)
  );
  const outstanding = sale.tenders
    .map((tender) => ({
      tender,
      amount:
        tender.amountMinor -
        tender.refunds
          .filter((refund) => !reversed.has(refund.id))
          .reduce((total, r) => total + r.amountMinor, 0),
    }))
    .filter(
      ({ tender, amount }) =>
        amount > 0 && (tender.type !== 'LOYALTY' || sale.status === 'COMPLETED')
    );
  // Cash and customer prepaid balances follow the order cancellation refund path.
  // Other instruments keep their own counter authorization and reconciliation.
  if (
    outstanding.some(({ tender }) => tender.type !== 'CASH' && tender.provider !== PREPAID_PROVIDER)
  )
    throw new PharmacyCustomerOrderError('PAYMENT_RECONCILIATION_REQUIRED');
  if (sale.status === 'COMPLETED' || outstanding.length) {
    if (!authorizeRefund) throw new PharmacyCustomerOrderError('STAFF_ACCESS_REQUIRED');
    await authorizeRefund();
  }
  if (sale.status === 'COMPLETED') {
    // Settled lines must pass the counter's physical identification and safe-restock checks.
    const verified = new Set(input.verifiedLotIds);
    const controlled = sale.lines.some((line) => line.medicine?.controlled);
    const restore =
      controlled || sale.customerOrder?.shopOrder
        ? await prepareOrderReturn(db, scope, controlled, input.controlledWitness)
        : (item: Parameters<typeof returnSaleLine>[2]) => returnSaleLine(db, scope, item);
    for (const line of sale.lines) {
      if (line.unidentifiedReturnHolds.length)
        throw new PharmacyCustomerOrderError('COLLECTION_LOTS_REQUIRED');
      const lots = new Map<string, number>();
      for (const allocation of line.allocations)
        lots.set(
          allocation.inventoryLotId,
          (lots.get(allocation.inventoryLotId) ?? 0) + allocation.canonicalUnits
        );
      for (const returned of line.returnLines)
        lots.set(
          returned.inventoryLotId,
          (lots.get(returned.inventoryLotId) ?? 0) - returned.canonicalUnits
        );
      for (const [lotId, canonicalUnits] of lots) {
        if (!canonicalUnits) continue;
        if (!verified.has(lotId)) throw new PharmacyCustomerOrderError('COLLECTION_LOTS_REQUIRED');
        await restore({
          saleLineId: line.id,
          lotId,
          canonicalUnits,
          disposition: 'RESTOCK',
          reason,
          integrityDecision: 'Staff verified the uncollected stock at the branch',
          idempotencyKey: `not-collected:${line.id}:${lotId}`,
        });
      }
    }
  }
  if (outstanding.length) {
    const businessDate = await currentPharmacyBusinessDate(db, scope);
    for (const { tender, amount } of outstanding) {
      const deviceId = tender.type === 'CASH' ? input.deviceId : tender.deviceId;
      if (!deviceId) throw new PharmacyCustomerOrderError('REFUND_DRAWER_REQUIRED');
      await refundPharmacyTenderRouted(
        db,
        scope,
        {
          originalTenderId: tender.id,
          amountMinor: amount,
          businessDate,
          deviceId,
          reason,
          idempotencyKey: `not-collected:${sale.id}:${tender.id}`,
        },
        {
          drawerOperator: { kind: 'COUNTER', actorIsManager: true },
          requireCurrentBusinessDate: true,
        },
        // Only cash and prepaid tenders get here (any other tender is refused above), so no
        // provider is ever asked.
        null
      );
    }
  }
  if (sale.status !== 'COMPLETED')
    await changeSaleStatus(
      db,
      scope,
      sale.id,
      'void',
      { kind: 'UNCOLLECTED_ORDER' },
      reason,
      ...(input.controlledWitness ? ([input.controlledWitness] as const) : [])
    );
}

export async function transitionCustomerOrder(
  db: ScopedDb,
  scope: LedgerScope,
  input: {
    orderId: string;
    action: keyof typeof STAFF_TRANSITIONS | 'cancel' | 'expire' | 'notCollected';
    missingPrescriptionReason?: string;
    reason?: string;
    deviceId?: string;
    verifiedLotIds?: string[];
    controlledWitness?: ControlledRestorationPin;
    runnerUserId?: string;
    /** DEV-63: route distance for a dispatch, kept for radius profitability. */
    deliveryDistanceMeters?: number;
  },
  authorizeRefund?: () => Promise<void>,
  shopDispense?: ShopDispenseInput
) {
  await activateBranchScope(db, scope);
  await db.$queryRaw(
    Prisma.sql`SELECT id FROM "pharmacy_customer_orders" WHERE "organizationId"=${scope.organizationId} AND "branchId"=${scope.branchId} AND id=${input.orderId} FOR UPDATE`
  );
  const order = await db.pharmacyCustomerOrder.findFirst({
    where: { id: input.orderId, organizationId: scope.organizationId, branchId: scope.branchId },
    include: {
      shopOrder: {
        select: {
          status: true,
          prescriptionNeeded: true,
          decidedByUserId: true,
          prescriptionFileRef: true,
        },
      },
    },
  });
  if (!order) throw new PharmacyCustomerOrderError('ORDER_NOT_FOUND');
  if (input.action === 'notCollected') {
    const { organizationId, branchId, actorId } = scope;
    const assigned = await db.pharmacyBranchAssignment.findFirst({
      where: { organizationId, branchId, userId: actorId, active: true },
      select: { id: true },
    });
    if (!assigned) throw new PharmacyCustomerOrderError('STAFF_ACCESS_REQUIRED');
    if (order.fulfillment !== 'COLLECT')
      throw new PharmacyCustomerOrderError('INVALID_FULFILLMENT');
    const reason = input.reason?.trim();
    if (!reason || reason.length > 160)
      throw new PharmacyCustomerOrderError('COLLECTION_REASON_REQUIRED');
    if (
      order.status === 'CANCELLED' &&
      (await db.pharmacyCustomerOrderEvent.findFirst({
        where: {
          organizationId,
          branchId,
          orderId: order.id,
          kind: 'CANCELLED',
          fromStatus: 'READY_FOR_COLLECTION',
          detail: { path: ['action'], equals: 'NOT_COLLECTED' },
        },
        select: { id: true },
      }))
    )
      return readOrder(db, organizationId, order.id);
    if (order.status !== 'READY_FOR_COLLECTION')
      throw new PharmacyCustomerOrderError('INVALID_STATE');
    if (order.counterSaleId)
      await closeUncollectedBill(db, scope, order.counterSaleId, reason, input, authorizeRefund);
    await releaseOrderReservations(db, scope, order.id);
    await appendOrderEvent(db, scope, order.id, 'CANCELLED', order.status, 'CANCELLED', {
      action: 'NOT_COLLECTED',
      reason,
    });
    await db.pharmacyCustomerOrder.update({
      where: { organizationId_id: { organizationId, id: order.id } },
      data: { status: 'CANCELLED', cancelledAt: new Date() },
    });
    return readOrder(db, organizationId, order.id);
  }
  if (input.action === 'cancel' || input.action === 'expire') {
    if (
      !isCustomerOrderReleaseEligible(order.status as CustomerOrderStatus) ||
      order.counterSaleId ||
      (input.action === 'expire' && order.reservationExpiresAt.getTime() > Date.now())
    ) {
      throw new PharmacyCustomerOrderError('INVALID_STATE');
    }
    await releaseOrderReservations(db, scope, order.id);
    const at = new Date();
    const to = input.action === 'cancel' ? 'CANCELLED' : 'EXPIRED';
    await db.pharmacyCustomerOrder.update({
      where: { organizationId_id: { organizationId: scope.organizationId, id: order.id } },
      data:
        input.action === 'cancel' ? { status: to, cancelledAt: at } : { status: to, expiredAt: at },
    });
    await appendOrderEvent(db, scope, order.id, to, order.status as CustomerOrderStatus, to);
    return readOrder(db, scope.organizationId, order.id);
  }
  const transition = STAFF_TRANSITIONS[input.action];
  if (
    input.deliveryDistanceMeters !== undefined &&
    (input.action !== 'dispatch' ||
      !Number.isSafeInteger(input.deliveryDistanceMeters) ||
      input.deliveryDistanceMeters < 0 ||
      input.deliveryDistanceMeters > MAX_DELIVERY_DISTANCE_METERS)
  ) {
    throw new PharmacyCustomerOrderError('INVALID_DELIVERY_DISTANCE');
  }
  if (order.status !== transition.from) throw new PharmacyCustomerOrderError('INVALID_STATE');
  let acceptanceDetail: Prisma.InputJsonObject | undefined;
  if (input.action === 'accept') {
    const shop = order.shopOrder;
    if (shop?.prescriptionNeeded) {
      // Only the shop review transaction can link the verified image and reviewer.
      if (
        shop.status !== 'ACCEPTED' ||
        !shop.prescriptionFileRef ||
        shop.decidedByUserId !== scope.actorId
      )
        throw new PharmacyCustomerOrderError('PRESCRIPTION_REQUIRED');
      acceptanceDetail = { prescriptionReviewed: true };
    } else {
      const reason = input.missingPrescriptionReason?.trim();
      if (!validPrescriptionReason(reason))
        throw new PharmacyCustomerOrderError('PRESCRIPTION_REASON_REQUIRED');
      // An OTC product may have been reclassified since the proposal was placed.
      const regulated = await db.pharmacyCustomerOrderLine.findFirst({
        where: {
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          orderId: order.id,
          medicine: { OR: [{ rx: true }, { restricted: true }, { controlled: true }] },
        },
        select: { id: true },
      });
      if (regulated) throw new PharmacyCustomerOrderError('PRESCRIPTION_REQUIRED');
      acceptanceDetail = { missingPrescriptionReason: reason };
    }
  }
  if (input.action === 'ready' && order.fulfillment !== 'COLLECT') {
    throw new PharmacyCustomerOrderError('INVALID_FULFILLMENT');
  }
  if (input.action === 'dispatch') {
    if (order.fulfillment !== 'DELIVER') {
      throw new PharmacyCustomerOrderError('INVALID_FULFILLMENT');
    }
    if (!input.runnerUserId) throw new PharmacyCustomerOrderError('RUNNER_REQUIRED');
    if (
      !(await eligibleOrderRunners(db, scope.organizationId, [order.branchId], input.runnerUserId))
        .length
    ) {
      throw new PharmacyCustomerOrderError('RUNNER_REQUIRED');
    }
  }
  if (input.action === 'ready' || input.action === 'dispatch') {
    if (order.reservationExpiresAt.getTime() <= Date.now()) {
      throw new PharmacyCustomerOrderError('RESERVATION_UNAVAILABLE');
    }
    // A shop rider receives only stock already dispensed through Counter. A failed
    // authorization, register entry or reservation check rolls back dispatch too.
    if (input.action === 'dispatch' && order.shopOrder)
      await startCustomerOrderCheckout(db, scope, order.id, shopDispense, true);
    else await revalidateOrderReservations(db, scope, order.id, order.shopOrder);
    if (order.reservationExpiresAt.getTime() <= Date.now()) {
      throw new PharmacyCustomerOrderError('RESERVATION_UNAVAILABLE');
    }
  }
  const at = new Date();
  await db.pharmacyCustomerOrder.update({
    where: { organizationId_id: { organizationId: scope.organizationId, id: order.id } },
    data: {
      status: transition.to,
      [transition.at]: at,
      runnerUserId: input.action === 'dispatch' ? input.runnerUserId : undefined,
      deliveryDistanceMeters: input.deliveryDistanceMeters,
    },
  });
  await appendOrderEvent(
    db,
    scope,
    order.id,
    transition.kind,
    transition.from,
    transition.to,
    acceptanceDetail
  );
  return readOrder(db, scope.organizationId, order.id);
}

export async function startCustomerOrderCheckout(
  db: ScopedDb,
  scope: LedgerScope,
  orderId: string,
  shopDispense?: ShopDispenseInput,
  dispatching = false
) {
  await activateBranchScope(db, scope);
  await db.$queryRaw(
    Prisma.sql`SELECT id FROM "pharmacy_customer_orders" WHERE "organizationId"=${scope.organizationId} AND "branchId"=${scope.branchId} AND id=${orderId} FOR UPDATE`
  );
  const order = await db.pharmacyCustomerOrder.findFirst({
    where: { id: orderId, organizationId: scope.organizationId, branchId: scope.branchId },
    include: {
      lines: {
        orderBy: { createdAt: 'asc' },
        include: {
          medicine: {
            select: { controlled: true, rx: true, restricted: true, manufacturer: true },
          },
        },
      },
      shopOrder: true,
      deliveryEvidence: { select: { action: true } },
    },
  });
  if (!order) throw new PharmacyCustomerOrderError('ORDER_NOT_FOUND');
  if (
    dispatching
      ? !order.shopOrder || order.status !== 'PACKING' || order.fulfillment !== 'DELIVER'
      : !['READY_FOR_COLLECTION', 'OUT_FOR_DELIVERY'].includes(order.status)
  ) {
    throw new PharmacyCustomerOrderError('INVALID_STATE');
  }
  if (
    order.deliveryEvidence?.some((row) =>
      ['REFUSED', 'FAILED', 'PHYSICAL_RETURN'].includes(row.action)
    )
  )
    throw new PharmacyCustomerOrderError('INVALID_STATE');
  if (order.counterSaleId) return { saleId: order.counterSaleId, replayed: true };
  // DEV-631: no counter bill is opened, and no hold is released into one, while today's
  // business day is closed for trading. Takes the day lock before any stock lock.
  await requirePharmacyTodayOpenForTrading(db, scope);
  const shop = order.shopOrder;
  // Open the private shop bill first to lock the bill, prescriptions and register before stock.
  const shopSale = shop ? await createSale(db, scope) : null;
  if (shopSale)
    await db.pharmacySale.update({
      where: { organizationId_id: { organizationId: scope.organizationId, id: shopSale.id } },
      data: { customerId: order.customerId },
    });
  const dispensing =
    shop && shopSale
      ? await prepareShopDispensing(db, scope, shopSale.id, shop, order, shopDispense)
      : undefined;
  const reservations = await revalidateOrderReservations(db, scope, order.id, shop);
  if (
    shop &&
    reservations.some((row) => {
      const medicine = order.lines.find((line) => line.id === row.orderLineId)?.medicine;
      return (
        !medicine ||
        row.rx !== medicine.rx ||
        row.restricted !== medicine.restricted ||
        row.controlled !== medicine.controlled
      );
    })
  )
    throw new PharmacyCustomerOrderError('RESERVATION_UNAVAILABLE');
  if (
    isCustomerOrderReservationDeadlineEnforced(order.status as CustomerOrderStatus) &&
    order.reservationExpiresAt.getTime() <= Date.now()
  ) {
    throw new PharmacyCustomerOrderError('RESERVATION_UNAVAILABLE');
  }
  await releaseOrderReservations(db, scope, order.id);
  const sale = shopSale ?? (await createSale(db, scope));
  if (!shopSale)
    await db.pharmacySale.update({
      where: { organizationId_id: { organizationId: scope.organizationId, id: sale.id } },
      data: { customerId: order.customerId },
    });
  for (const line of order.lines) {
    const added = await addReservedSaleLine(
      db,
      scope,
      {
        saleId: sale.id,
        medicineId: line.medicineId,
        presentationId: line.presentationId,
        packLevelId: line.packLevelId,
        saleUnit: line.saleUnit,
        quantity: line.quantity,
        canonicalUnitsPerSaleUnit: line.canonicalUnitsPerSaleUnit,
        idempotencyKey: `customer-order:${order.id}:${line.id}`,
      },
      {
        // Handoff keeps this stock committed to the order, so the original deadline
        // no longer applies to the counter sale.
        expiresAt: null,
        ...(shop ? { shop: { orderLineId: line.id, unitPriceMinor: line.unitPriceMinor } } : {}),
        allocations: reservations
          .filter((row) => row.orderLineId === line.id)
          .map((row) => ({
            inventoryLotId: row.inventoryLotId,
            stockLocationId: row.stockLocationId,
            units: row.reservedUnits,
          })),
      }
    );
    if (dispensing) await recordShopDispensing(db, scope, dispensing, line, added);
  }
  await db.pharmacyCustomerOrder.update({
    where: { organizationId_id: { organizationId: scope.organizationId, id: order.id } },
    data: { counterSaleId: sale.id },
  });
  await appendOrderEvent(
    db,
    scope,
    order.id,
    'CHECKOUT_STARTED',
    order.status as CustomerOrderStatus,
    order.status as CustomerOrderStatus,
    { saleId: sale.id, intendedPaymentMethod: order.intendedPaymentMethod }
  );
  return { saleId: sale.id, replayed: false };
}

export async function completeCustomerOrder(db: ScopedDb, scope: LedgerScope, orderId: string) {
  await activateBranchScope(db, scope);
  await db.$queryRaw(
    Prisma.sql`SELECT id FROM "pharmacy_customer_orders" WHERE "organizationId"=${scope.organizationId} AND "branchId"=${scope.branchId} AND id=${orderId} FOR UPDATE`
  );
  const order = await db.pharmacyCustomerOrder.findFirst({
    where: { id: orderId, organizationId: scope.organizationId, branchId: scope.branchId },
    include: { counterSale: { include: { lines: true } }, deliveryEvidence: true },
  });
  if (!order) throw new PharmacyCustomerOrderError('ORDER_NOT_FOUND');
  if (
    order.deliveryEvidence?.some((row) =>
      ['REFUSED', 'FAILED', 'PHYSICAL_RETURN'].includes(row.action)
    ) ||
    !['READY_FOR_COLLECTION', 'OUT_FOR_DELIVERY'].includes(order.status) ||
    !order.counterSale ||
    order.counterSale.status !== 'COMPLETED'
  ) {
    throw new PharmacyCustomerOrderError('SALE_NOT_COMPLETED');
  }
  if (order.fulfillment === 'DELIVER' && order.intendedPaymentMethod === 'CASH') {
    const cash = deliveryTotals(order.deliveryEvidence);
    if (cash.custodyMinor !== 0 || cash.remittedMinor !== saleTotalMinor(order.counterSale.lines))
      throw new PharmacyCustomerOrderError('SALE_NOT_COMPLETED');
  }
  const completedAt = new Date();
  await db.pharmacyCustomerOrder.update({
    where: { organizationId_id: { organizationId: scope.organizationId, id: order.id } },
    data: { status: 'COMPLETED', completedAt },
  });
  await appendOrderEvent(
    db,
    scope,
    order.id,
    'COMPLETED',
    order.status as CustomerOrderStatus,
    'COMPLETED',
    { saleId: order.counterSale.id }
  );
  return readOrder(db, scope.organizationId, order.id);
}
