/** PH-INV INV-06/07/08(manual)/09 workflows layered on the append-only ledger. */
import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import {
  postCountAdjustmentEntry,
  postInterbranchTransferEntry,
  postInterbranchTransferLossEntry,
  postInterbranchTransferReceiptEntry,
} from './finance-postings';
import {
  assertNotHeldForCounter,
  counterHoldsOn,
  heldForCounterMessage,
  releaseCounterQuotasAffectedBy,
  releaseCounterQuotasForSafety,
  type CounterQuotaSafetyCause,
} from './counter-stock-holds';
import { lockClosingDrapRecall, lockConfirmingDrapRecall } from './drap-recall-lock';
import { medicineHasOpenAllBatchesRecall } from './drap-recall-stock';
import { planRemovalArrangement, PharmacyInventoryError } from './inventory';
import { authorizeWriteOffWitness, recordWriteOffWitnessEvidence } from './write-off-witness';
import {
  planQuarantineRelease,
  QUARANTINE_RECALLED_RELEASE_REFUSED,
  reconcileQuarantineHolds,
  recordQuarantineHold,
  recordQuarantineRelease,
  type QuarantineHoldOrigin,
  type QuarantineReleaseRights,
} from './quarantine-holds';
import type { LedgerScope } from './stock-ledger';
import { recallBranchesToAcknowledge, recallUntrackedBranchIds } from './untracked-stock';
import {
  dispatchWarehouseTransfer,
  lockWarehouseQuality,
  releaseWarehouseReservationsForHold,
  warehouseDispatchSource,
} from './warehouse-outbound';
import { lockStockBalances, lockStockRowsFrom } from './stock-lock-order';
import { hasKnownExpiryPassed } from './unrecorded-batch';
import { workspaceTimezone } from '@/lib/timezone';
import { RECALL_NOT_OPEN_REFUSAL, RECALL_NOTHING_HERE_REFUSAL } from './recall-refusal';

import {
  isWarehouseTransfer,
  receiveWarehouseTransferLine,
  type WarehouseReceiptInput,
} from './warehouse-quality';

/** Serialize recall-authority decisions that can overlap at batch or medicine scope. */
export async function lockRecallAuthority(db: ScopedDb, organizationId: string) {
  await db.$queryRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`pharmacy-recall-authority:${organizationId}`}, 0))`
  );
}

export class OpenRecallConflictError extends Error {
  constructor() {
    super('Close the open recall before reactivating this batch.');
  }
}

export class BatchAlreadyReleasedError extends Error {
  constructor() {
    super('This batch has already been released. Refresh the page to see who released it.');
  }
}

export async function setManufacturingBatchState(
  db: ScopedDb,
  organizationId: string,
  input: {
    manufacturingBatchId: string;
    state: 'ACTIVE' | 'RECALLED' | 'QUARANTINED';
    reason?: string;
  },
  /** DEV-957: who is acting, for the audit row of any counter quota this releases. */
  actorId: string | null = null
) {
  // Callers run this inside a scoped interactive transaction. The lock is held
  // through commit, closing the READ COMMITTED check/write race with recalls.
  await lockRecallAuthority(db, organizationId);
  const batch = await db.pharmacyManufacturingBatch.findFirst({
    where: { id: input.manufacturingBatchId, organizationId },
  });
  if (!batch) throw new PharmacyInventoryError('NOT_FOUND');

  // A repeat release never rewrites the first releaser or the time of the first release.
  if (input.state === 'ACTIVE' && batch.state === 'ACTIVE') throw new BatchAlreadyReleasedError();

  if (input.state === 'ACTIVE') {
    const batchRecalls = await db.pharmacyRecallNotice.count({
      where: { organizationId, status: 'OPEN', batchId: batch.id },
    });
    // DEV-1070: an open all-batches recall, including an old one-batch notice root,
    // recalled every batch of its medicine that received stock while it was open.
    if (
      batchRecalls ||
      (await medicineHasOpenAllBatchesRecall(db, organizationId, batch.medicineId))
    )
      throw new OpenRecallConflictError();
  }

  let release: { releasedById: string; releasedByName: string; releasedAt: Date } | undefined;
  if (input.state === 'ACTIVE' && batch.state !== 'ACTIVE') {
    // A release needs a real tenant actor. Store the name on the batch in the same
    // transaction so a later rename, failed audit write, or repeat click cannot change it.
    const pharmacist = actorId
      ? await db.user.findFirst({
          where: { id: actorId, organizationId },
          select: { name: true },
        })
      : null;
    if (!actorId || !pharmacist?.name.trim()) throw new PharmacyInventoryError('INVALID_STATE');
    release = { releasedById: actorId, releasedByName: pharmacist.name, releasedAt: new Date() };
  }

  const updated = await db.pharmacyManufacturingBatch.update({
    where: { id: batch.id },
    data: {
      state: input.state,
      stateReason: input.state === 'ACTIVE' ? null : (input.reason ?? null),
      stateChangedAt: input.state === 'ACTIVE' ? null : new Date(),
      ...release,
    },
  });
  // The release reason, releaser and time are stored in this same transaction, so a release can
  // never commit without them (the request audit entry is written after commit, outside it).
  if (release)
    await db.auditLog.create({
      data: {
        organizationId,
        actorId: release.releasedById,
        actorType: 'USER',
        source: 'TRPC',
        category: 'PHARMACY',
        operation: 'UPDATE',
        action: 'pharmacy.batch.release',
        targetType: 'PharmacyManufacturingBatch',
        targetId: batch.id,
        outcome: 'SUCCESS',
        description: `Released recalled batch. Reason: ${input.reason ?? ''}`,
        metadata: {
          manufacturingBatchId: batch.id,
          previousState: batch.state,
          reason: input.reason ?? null,
          releasedById: release.releasedById,
          releasedByName: release.releasedByName,
          releasedAt: release.releasedAt.toISOString(),
        },
      },
    });
  // DEV-957: a recalled or quarantined batch is off sale everywhere, so no counter may
  // keep selling it offline. Safety wins: its open quotas go, never the other way round.
  if (input.state !== 'ACTIVE') {
    await releaseCounterQuotasForSafety(
      db,
      { organizationId, actorId },
      { batchIds: [batch.id] },
      input.state === 'RECALLED' ? 'RECALL' : 'QUARANTINE'
    );
    await releaseWarehouseReservationsForHold(
      db,
      { organizationId, actorId },
      {
        batchId: batch.id,
        reason: input.reason ?? input.state,
        sourceKey: 'batch-state:' + batch.id,
      }
    );
  }
  return updated;
}

function assertPositive(units: number) {
  if (!Number.isSafeInteger(units) || units <= 0) throw new PharmacyInventoryError('INVALID_UNITS');
}

type DisposalDebit = { id: string; disposedUnits: number; units: number };

/** Read the remaining holds after taking the balance lock, excluding recall stock. */
async function planWarehouseHoldDebit(
  db: ScopedDb,
  scope: LedgerScope,
  inventoryLotId: string,
  stockLocationId: string,
  units: number,
  disposition: 'QUARANTINE' | 'DAMAGED',
  action: 'RELEASE' | 'DISPOSE',
  removableUnits: number
) {
  const items = await db.pharmacyWarehouseQualityIncident.findMany({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      inventoryLotId,
      stockLocationId,
      status: { in: ['OPEN', 'RETURN', 'DISPOSE'] },
      ...(disposition === 'DAMAGED'
        ? { sourceKey: { startsWith: 'damage:' } }
        : { NOT: { sourceKey: { startsWith: 'damage:' } } }),
    },
    orderBy: [{ reviewedAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      disposedUnits: true,
      quarantineUnits: true,
      quantityUnits: true,
      supplierReturnLineId: true,
      status: true,
    },
  });
  // RETURN remains the incident decision after dispatch. Only stock actually
  // sent to the supplier has ceased to occupy this balance.
  const linked = items.flatMap((item) =>
    item.status === 'RETURN' && item.supplierReturnLineId ? [item.supplierReturnLineId] : []
  );
  const sent = new Set(
    linked.length
      ? (
          await db.pharmacyPurchaseReturnLine.findMany({
            where: {
              organizationId: scope.organizationId,
              branchId: scope.branchId,
              inventoryLotId,
              stockLocationId,
              id: { in: linked },
              purchaseReturn: { status: { in: ['DISPATCHED', 'SETTLED'] } },
            },
            select: { id: true },
          })
        ).map((line) => line.id)
      : []
  );
  let held = 0;
  const pending: DisposalDebit[] = [];
  for (const item of items) {
    if (item.supplierReturnLineId && sent.has(item.supplierReturnLineId)) continue;
    const quantity = disposition === 'QUARANTINE' ? item.quarantineUnits : item.quantityUnits;
    if (!quantity) continue;
    if (item.status !== 'DISPOSE') {
      held += quantity;
    } else if (quantity > item.disposedUnits) {
      pending.push({
        id: item.id,
        disposedUnits: item.disposedUnits,
        units: quantity - item.disposedUnits,
      });
    }
  }
  const eligible = removableUnits - held;
  if (eligible < units) throw new PharmacyInventoryError('BLOCKED_STOCK');

  // A write-off names a balance, not an incident. Consume unlinked units first,
  // then only the unavoidable remainder against the oldest approved disposals.
  // Never credit an earlier shortage to this write-off.
  const unlinked = Math.max(0, eligible - pending.reduce((sum, item) => sum + item.units, 0));
  if (units <= unlinked) return [];
  if (action === 'RELEASE') throw new PharmacyInventoryError('BLOCKED_STOCK');
  let remaining = units - unlinked;
  const debits: DisposalDebit[] = [];
  for (const item of pending) {
    const debit = Math.min(remaining, item.units);
    debits.push({ ...item, units: debit });
    remaining -= debit;
    if (!remaining) break;
  }
  return debits;
}

/** Keep recall-managed units available for the safety-authorized reversal. */
export async function manualQuarantineBalance(
  db: ScopedDb,
  scope: LedgerScope,
  input: { inventoryLotId: string; stockLocationId: string; units: number },
  /** The caller locked QUARANTINE and any other balances it writes in global order. */
  balancesLocked = false
) {
  // Lock before reading the reserve, then read it in a separate statement so a
  // waiter sees the preceding transaction's committed balance and recall action.
  // AVAILABLE comes first (the global balance key order, stock-lock-order.ts),
  // so a release never takes the two projection locks in the opposite order.
  if (!balancesLocked)
    await lockStockBalances(
      db,
      scope,
      (['AVAILABLE', 'QUARANTINE'] as const).map((disposition) => ({
        inventoryLotId: input.inventoryLotId,
        stockLocationId: input.stockLocationId,
        disposition,
      }))
    );
  const [balance, recallActions] = await Promise.all([
    db.pharmacyStockBalance.findFirst({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        inventoryLotId: input.inventoryLotId,
        stockLocationId: input.stockLocationId,
        disposition: 'QUARANTINE',
      },
      select: { onHandUnits: true, sealedPacks: true, looseUnits: true },
    }),
    db.pharmacyRecallQuarantineAction.findMany({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        inventoryLotId: input.inventoryLotId,
        stockLocationId: input.stockLocationId,
        reversedAt: null,
      },
      select: { quantityUnits: true, heldMovementId: true },
    }),
  ]);
  const reservedUnits = recallActions.reduce((sum, action) => sum + action.quantityUnits, 0);
  if (!balance || balance.onHandUnits - reservedUnits < input.units) {
    throw new PharmacyInventoryError('INSUFFICIENT_STOCK');
  }
  if (!recallActions.length) return balance;
  // Reversal negates each original movement's exact arrangement. Manual removals
  // must leave those sealed packs and loose units intact, not just the total.
  const recallReserve = await db.pharmacyStockMovement.aggregate({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      inventoryLotId: input.inventoryLotId,
      stockLocationId: input.stockLocationId,
      id: { in: recallActions.map((action) => action.heldMovementId) },
    },
    _sum: { sealedPackDelta: true, looseUnitDelta: true },
  });
  const manual = {
    onHandUnits: balance.onHandUnits - reservedUnits,
    sealedPacks: balance.sealedPacks - (recallReserve._sum.sealedPackDelta ?? 0),
    looseUnits: balance.looseUnits - (recallReserve._sum.looseUnitDelta ?? 0),
  };
  if (manual.sealedPacks < 0 || manual.looseUnits < 0) {
    throw new PharmacyInventoryError('INSUFFICIENT_STOCK');
  }
  return manual;
}

async function removalArrangement(
  db: ScopedDb,
  scope: LedgerScope,
  inventoryLotId: string,
  stockLocationId: string,
  units: number,
  unitsPerPack: number,
  disposition: 'AVAILABLE' | 'QUARANTINE' | 'DAMAGED' = 'AVAILABLE',
  action: 'DISPOSE' | 'RELEASE' = 'DISPOSE'
) {
  const balance =
    disposition === 'QUARANTINE'
      ? await manualQuarantineBalance(db, scope, { inventoryLotId, stockLocationId, units }, true)
      : await db.pharmacyStockBalance.findFirst({
          where: {
            organizationId: scope.organizationId,
            branchId: scope.branchId,
            inventoryLotId,
            stockLocationId,
            disposition,
          },
        });
  if (!balance || balance.onHandUnits < units)
    throw new PharmacyInventoryError('INSUFFICIENT_STOCK');
  let disposals: DisposalDebit[] = [];
  if (disposition === 'QUARANTINE' || disposition === 'DAMAGED') {
    // Reserve warehouse holds from what remains after protecting recall units.
    disposals = await planWarehouseHoldDebit(
      db,
      scope,
      inventoryLotId,
      stockLocationId,
      units,
      disposition,
      action,
      balance.onHandUnits
    );
  }
  // Prefer loose units, but a shelf can hold more than a pack's worth of them
  // (a freshly broken strip), so step down to the largest loose take that
  // leaves whole sealed packs instead of refusing a removal that fits.
  let looseUnits = Math.min(balance.looseUnits, units);
  looseUnits -= (unitsPerPack - ((units - looseUnits) % unitsPerPack)) % unitsPerPack;
  const sealedPacks = (units - looseUnits) / unitsPerPack;
  if (looseUnits < 0 || sealedPacks > balance.sealedPacks)
    throw new PharmacyInventoryError('INVALID_ARRANGEMENT');
  return { sealedPacks, looseUnits, disposals };
}

/** DEV-682: the longest variance reason a confirming person may record. */
export const CYCLE_COUNT_REASON_MAX = 500;
/** DEV-682: sales inside this window decide which positions move fastest. */
export const CYCLE_COUNT_SALES_WINDOW_DAYS = 30;
/** DEV-682: a position counted this recently stays off the daily list. */
export const CYCLE_COUNT_RECOUNT_AFTER_DAYS = 7;
export const CYCLE_COUNT_DEFAULT_SIZE = 10;
export const CYCLE_COUNT_MAX_SIZE = 50;

export type DailyCycleCountItem = {
  inventoryLotId: string;
  stockLocationId: string;
  medicineName: string;
  /** DEV-853: null when the batch number was never recorded. */
  batchNumber: string | null;
  locationName: string;
  unitsPerPack: number;
  /** Canonical units sold from this position in the sales window. */
  soldUnits: number;
  /** On-hand value at lot cost, in minor units. */
  stockValueMinor: number;
  basis: ReadonlyArray<'FAST_MOVER' | 'HIGH_VALUE'>;
};

type DailyCycleCountRow = {
  inventoryLotId: string;
  stockLocationId: string;
  medicineName: string;
  /** DEV-853: null when the batch number was never recorded. */
  batchNumber: string | null;
  locationName: string;
  unitsPerPack: number;
  soldUnits: number | bigint;
  stockValueMinor: number | bigint;
  fastRank: number | bigint;
  valueRank: number | bigint;
};

/**
 * DEV-682: today's small cycle-count list. SQL ranks every sellable position in
 * the branch twice — by units sold in the last 30 days and by on-hand value at
 * lot cost — and takes the top half of each, skipping positions counted in the
 * last 7 days so the list rotates. The list carries no book quantity: staff
 * count blind, then `createCount` and `approveCount` post the variance.
 */
export async function dailyCycleCountList(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>,
  at: Date,
  size: number = CYCLE_COUNT_DEFAULT_SIZE
): Promise<DailyCycleCountItem[]> {
  if (!Number.isSafeInteger(size) || size < 1 || size > CYCLE_COUNT_MAX_SIZE)
    throw new PharmacyInventoryError('INVALID_QUANTITY');
  const day = 24 * 60 * 60 * 1000;
  const salesSince = new Date(at.getTime() - CYCLE_COUNT_SALES_WINDOW_DAYS * day);
  const countedSince = new Date(at.getTime() - CYCLE_COUNT_RECOUNT_AFTER_DAYS * day);
  const perBasis = Math.ceil(size / 2);
  const rows = await db.$queryRaw<DailyCycleCountRow[]>(Prisma.sql`
    WITH positions AS (
      SELECT b."inventoryLotId", b."stockLocationId",
        m."productName" AS "medicineName", mb."batchNumber", loc.name AS "locationName",
        l."unitsPerPack",
        (b."onHandUnits"::bigint * l."unitCostMinor"::bigint) AS "stockValueMinor",
        COALESCE((
          SELECT -SUM(mv."quantityUnits") FROM "pharmacy_stock_movements" mv
          WHERE mv."organizationId" = b."organizationId"
            AND mv."branchId" = b."branchId"
            AND mv."inventoryLotId" = b."inventoryLotId"
            AND mv."stockLocationId" = b."stockLocationId"
            AND mv.kind = 'SALE'
            AND mv."reversesMovementId" IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM "pharmacy_stock_movements" r
              WHERE r."organizationId" = mv."organizationId" AND r."reversesMovementId" = mv.id
            )
            -- An OPEN, HELD or VOID sale already holds its SALE movement, but
            -- nothing was sold until checkout completes.
            AND NOT EXISTS (
              SELECT 1 FROM "pharmacy_sale_line_allocations" a
              JOIN "pharmacy_sale_lines" sl
                ON sl."organizationId" = a."organizationId" AND sl.id = a."saleLineId"
              JOIN "pharmacy_sales" s
                ON s."organizationId" = sl."organizationId" AND s.id = sl."saleId"
              WHERE a."organizationId" = mv."organizationId"
                AND a."stockMovementId" = mv.id
                AND s.status <> 'COMPLETED'
            )
            AND mv."occurredAt" >= ${salesSince}
            AND mv."occurredAt" <= ${at}
        ), 0)::bigint AS "soldUnits"
      FROM "pharmacy_stock_balances" b
      JOIN "pharmacy_inventory_lots" l
        ON l."organizationId" = b."organizationId" AND l.id = b."inventoryLotId"
      JOIN "pharmacy_manufacturing_batches" mb
        ON mb."organizationId" = l."organizationId" AND mb.id = l."manufacturingBatchId"
      JOIN "pharmacy_medicines" m
        ON m."organizationId" = mb."organizationId" AND m.id = mb."medicineId"
      JOIN "pharmacy_stock_locations" loc
        ON loc."organizationId" = b."organizationId" AND loc.id = b."stockLocationId"
      WHERE b."organizationId" = ${scope.organizationId}
        AND b."branchId" = ${scope.branchId}
        AND b.disposition = 'AVAILABLE'
        AND b."onHandUnits" > 0
        AND NOT EXISTS (
          SELECT 1 FROM "pharmacy_inventory_count_lines" cl
          JOIN "pharmacy_inventory_counts" c
            ON c."organizationId" = cl."organizationId" AND c.id = cl."countId"
          WHERE cl."organizationId" = b."organizationId"
            AND cl."branchId" = b."branchId"
            AND cl."inventoryLotId" = b."inventoryLotId"
            AND cl."stockLocationId" = b."stockLocationId"
            AND c."createdAt" >= ${countedSince}
        )
    ), ranked AS (
      SELECT p.*,
        ROW_NUMBER() OVER (
          ORDER BY p."soldUnits" DESC, p."stockValueMinor" DESC, p."inventoryLotId", p."stockLocationId"
        ) AS "fastRank",
        ROW_NUMBER() OVER (
          ORDER BY p."stockValueMinor" DESC, p."soldUnits" DESC, p."inventoryLotId", p."stockLocationId"
        ) AS "valueRank"
      FROM positions p
    )
    SELECT * FROM ranked
    WHERE ("fastRank" <= ${perBasis} AND "soldUnits" > 0) OR "valueRank" <= ${perBasis}
    ORDER BY LEAST("fastRank", "valueRank"), "fastRank", "valueRank"
    LIMIT ${size}
  `);
  return rows.map((row) => {
    const soldUnits = Number(row.soldUnits);
    const basis: Array<'FAST_MOVER' | 'HIGH_VALUE'> = [];
    if (soldUnits > 0 && Number(row.fastRank) <= perBasis) basis.push('FAST_MOVER');
    if (Number(row.valueRank) <= perBasis) basis.push('HIGH_VALUE');
    return {
      inventoryLotId: row.inventoryLotId,
      stockLocationId: row.stockLocationId,
      medicineName: row.medicineName,
      batchNumber: row.batchNumber,
      locationName: row.locationName,
      unitsPerPack: row.unitsPerPack,
      soldUnits,
      stockValueMinor: Number(row.stockValueMinor),
      basis,
    };
  });
}

export async function createCount(
  db: ScopedDb,
  scope: LedgerScope,
  input: {
    varianceThreshold: number;
    readings: ReadonlyArray<{
      inventoryLotId: string;
      stockLocationId: string;
      countedSealedPacks: number;
      countedLooseUnits: number;
    }>;
  }
) {
  if (!Number.isSafeInteger(input.varianceThreshold) || input.varianceThreshold < 0)
    throw new PharmacyInventoryError('INVALID_UNITS');
  const count = await db.pharmacyInventoryCount.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      varianceThreshold: input.varianceThreshold,
      createdById: scope.actorId,
    },
  });
  for (const reading of input.readings) {
    const [lot, balance] = await Promise.all([
      db.pharmacyInventoryLot.findFirst({
        where: {
          id: reading.inventoryLotId,
          organizationId: scope.organizationId,
          branchId: scope.branchId,
        },
      }),
      db.pharmacyStockBalance.findFirst({
        where: {
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          inventoryLotId: reading.inventoryLotId,
          stockLocationId: reading.stockLocationId,
          disposition: 'AVAILABLE',
        },
      }),
    ]);
    if (!lot || !balance) throw new PharmacyInventoryError('CROSS_BRANCH_REFERENCE');
    if (
      ![reading.countedSealedPacks, reading.countedLooseUnits].every(
        (n) => Number.isSafeInteger(n) && n >= 0
      )
    )
      throw new PharmacyInventoryError('INVALID_UNITS');
    const countedUnits = reading.countedSealedPacks * lot.unitsPerPack + reading.countedLooseUnits;
    await db.pharmacyInventoryCountLine.create({
      data: {
        organizationId: scope.organizationId,
        countId: count.id,
        branchId: scope.branchId,
        inventoryLotId: reading.inventoryLotId,
        stockLocationId: reading.stockLocationId,
        expectedUnits: balance.onHandUnits,
        expectedSealedPacks: balance.sealedPacks,
        expectedLooseUnits: balance.looseUnits,
        countedSealedPacks: reading.countedSealedPacks,
        countedLooseUnits: reading.countedLooseUnits,
        countedUnits,
        varianceUnits: countedUnits - balance.onHandUnits,
      },
    });
  }
  const lines = await db.pharmacyInventoryCountLine.findMany({ where: { countId: count.id } });
  const coauth = lines.some((line) => Math.abs(line.varianceUnits ?? 0) > input.varianceThreshold);
  return db.pharmacyInventoryCount.update({
    where: { id: count.id },
    data: { status: coauth ? 'AWAITING_COAUTH' : 'OPEN' },
    include: { lines: true },
  });
}

export const COUNT_RECALLED_GAIN_REFUSED =
  'This count adds units to a recalled batch. Count it again without that batch: pharmacy safety handles recalled stock.';

export async function approveCount(
  db: ScopedDb,
  scope: LedgerScope,
  countId: string,
  idempotencyKeyPrefix: string,
  varianceReason?: string,
  options: {
    /**
     * DEV-682 solo-pharmacy rule: the caller has already proved the actor is the
     * pharmacy's only active member and re-verified their PIN, and records the
     * audit row in this transaction. Only then may the counter co-authorize
     * their own above-threshold variance.
     */
    soloSelfApproval?: boolean;
  } = {}
) {
  // Approval reads the lifecycle state and posts its variance as one critical
  // section. Idempotency keys only deduplicate a replay that uses the same
  // prefix; two operators may legitimately submit different prefixes. Locking
  // the count before reading its status makes those requests serialize, so the
  // follower observes APPROVED and cannot post the variance a second time.
  // The router (and every direct domain caller) runs this operation inside an
  // interactive transaction, which holds this lock through the movements and
  // final status update.
  await db.$queryRaw(
    Prisma.sql`SELECT id FROM "pharmacy_inventory_counts"
      WHERE id=${countId}
        AND "organizationId"=${scope.organizationId}
        AND "branchId"=${scope.branchId}
      FOR UPDATE`
  );
  const count = await db.pharmacyInventoryCount.findFirst({
    where: { id: countId, organizationId: scope.organizationId, branchId: scope.branchId },
    include: { lines: true },
  });
  if (!count) throw new PharmacyInventoryError('CROSS_BRANCH_REFERENCE');
  if (count.status === 'APPROVED') throw new PharmacyInventoryError('INVALID_STATE');
  if (
    count.status === 'AWAITING_COAUTH' &&
    count.createdById === scope.actorId &&
    options.soloSelfApproval !== true
  )
    throw new PharmacyInventoryError('COAUTH_REQUIRED');
  // DEV-682: a variance is posted only with the reason the confirming person
  // gave for it; a count that matches the book needs none.
  const reason = varianceReason?.trim() || null;
  const hasVariance = count.lines.some((line) => (line.varianceUnits ?? 0) !== 0);
  if (hasVariance && !reason) throw new PharmacyInventoryError('VARIANCE_REASON_REQUIRED');
  if (reason && reason.length > CYCLE_COUNT_REASON_MAX)
    throw new PharmacyInventoryError('VARIANCE_REASON_REQUIRED');
  // DEV-825: lock every balance the variances write, in the global key order,
  // before the first adjustment; count-line order is not that order.
  await lockStockBalances(
    db,
    scope,
    count.lines
      .filter((line) => (line.varianceUnits ?? 0) !== 0)
      .map((line) => ({
        inventoryLotId: line.inventoryLotId,
        stockLocationId: line.stockLocationId,
        disposition: 'AVAILABLE',
      }))
  );
  // DEV-1070: a count never adds units to a recalled batch. Its stock is held by the recall
  // or by a hold only pharmacy safety releases, so units found on the shelf are not new stock.
  const gains = count.lines.filter((line) => (line.varianceUnits ?? 0) > 0);
  if (
    gains.length &&
    (await db.pharmacyInventoryLot.findFirst({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        id: { in: gains.map((line) => line.inventoryLotId) },
        batch: { state: 'RECALLED' },
      },
      select: { id: true },
    }))
  )
    throw new PharmacyInventoryError('BLOCKED_STOCK', COUNT_RECALLED_GAIN_REFUSED);
  for (const [index, line] of count.lines.entries()) {
    const variance = line.varianceUnits ?? 0;
    if (!variance) continue;
    if (variance < 0) {
      const holds = await counterHoldsOn(db, scope, line);
      if (holds.length) {
        const balance = await db.pharmacyStockBalance.findFirst({
          where: {
            organizationId: scope.organizationId,
            branchId: scope.branchId,
            inventoryLotId: line.inventoryLotId,
            stockLocationId: line.stockLocationId,
            disposition: 'AVAILABLE',
          },
          select: { onHandUnits: true },
        });
        const freeUnits = balance?.onHandUnits ?? 0;
        if (freeUnits + variance < holds.reduce((sum, hold) => sum + hold.heldUnits, 0))
          throw new PharmacyInventoryError(
            'HELD_FOR_COUNTER',
            heldForCounterMessage({ holds, freeUnits, action: 'removed by this count' })
          );
      }
    }
    await db.pharmacyStockMovement.create({
      data: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        inventoryLotId: line.inventoryLotId,
        stockLocationId: line.stockLocationId,
        kind: 'ADJUSTMENT',
        disposition: 'AVAILABLE',
        quantityUnits: variance,
        sealedPackDelta: (line.countedSealedPacks ?? 0) - line.expectedSealedPacks,
        looseUnitDelta: (line.countedLooseUnits ?? 0) - line.expectedLooseUnits,
        actorId: scope.actorId,
        reason: `Inventory count ${count.id}`,
        idempotencyKey: `${idempotencyKeyPrefix}:${index}`,
      },
    });
  }
  const approved = await db.pharmacyInventoryCount.update({
    where: { id: count.id },
    data: {
      status: 'APPROVED',
      approvedById: scope.actorId,
      approvedAt: new Date(),
      varianceReason: hasVariance ? reason : null,
    },
  });
  // FIN-01: each approved variance is journalled in the transaction that moved
  // the stock, so GL inventory and the stock ledger change together.
  for (const line of count.lines) {
    if (!line.varianceUnits) continue;
    await postCountAdjustmentEntry(db, scope, {
      countLineId: line.id,
      at: approved.approvedAt ?? new Date(),
    });
  }
  return approved;
}

export async function writeOff(
  db: ScopedDb,
  scope: LedgerScope,
  input: {
    inventoryLotId: string;
    stockLocationId: string;
    units: number;
    witnessId: string;
    reason: string;
    evidenceRef: string;
    idempotencyKey: string;
    /** QUARANTINE and DAMAGED retire stock held by `quarantinePart`. */
    disposition?: 'AVAILABLE' | 'QUARANTINE' | 'DAMAGED';
  },
  /**
   * DEV-628: set only after `authorizeWriteOffWitness` accepted the actor's own
   * fresh PIN under the solo-pharmacy rule. Otherwise the witness is a second person.
   */
  options: { soloSelfWitness?: boolean } = {}
) {
  assertPositive(input.units);
  const selfWitness = input.witnessId === scope.actorId;
  if (selfWitness !== (options.soloSelfWitness === true))
    throw new PharmacyInventoryError('COAUTH_REQUIRED');
  // The solo self-witness was already admitted to this branch by the router.
  if (!selfWitness) {
    const witness = await db.user.findFirst({
      where: {
        id: input.witnessId,
        organizationId: scope.organizationId,
        status: 'ACTIVE',
        pharmacyBranchAssignments: {
          some: {
            organizationId: scope.organizationId,
            branchId: scope.branchId,
            active: true,
          },
        },
      },
      select: { id: true },
    });
    if (!witness) throw new PharmacyInventoryError('COAUTH_REQUIRED');
  }
  const lot = await db.pharmacyInventoryLot.findFirst({
    where: {
      id: input.inventoryLotId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
    },
  });
  if (!lot) throw new PharmacyInventoryError('CROSS_BRANCH_REFERENCE');
  if (input.disposition === 'QUARANTINE' || input.disposition === 'DAMAGED') {
    // Quality review takes the exclusive lock. Keep its decisions stable and
    // lock the incident documents we may update before locking stock.
    await lockWarehouseQuality(db, scope.organizationId, false);
    await db.$queryRaw`SELECT id FROM pharmacy_warehouse_quality_incidents
      WHERE "organizationId" = ${scope.organizationId} AND "branchId" = ${scope.branchId}
        AND "inventoryLotId" = ${input.inventoryLotId} AND "stockLocationId" = ${input.stockLocationId}
        AND status = 'DISPOSE' AND ${
          input.disposition === 'DAMAGED'
            ? Prisma.sql`"sourceKey" LIKE 'damage:%' AND "disposedUnits" < "quantityUnits"`
            : Prisma.sql`"sourceKey" NOT LIKE 'damage:%' AND "disposedUnits" < "quarantineUnits"`
        }
      ORDER BY id COLLATE "C" FOR UPDATE`;
  }
  // DEV-825: lock the one balance this write-off removes from through the shared
  // helper (after the witness credential, a document-class lock), then read it.
  await lockStockBalances(db, scope, [
    {
      inventoryLotId: input.inventoryLotId,
      stockLocationId: input.stockLocationId,
      disposition: input.disposition ?? 'AVAILABLE',
    },
  ]);
  const a = await removalArrangement(
    db,
    scope,
    input.inventoryLotId,
    input.stockLocationId,
    input.units,
    lot.unitsPerPack,
    input.disposition
  );
  // DEV-957: units set aside for an offline counter. Writing off good stock is an
  // ordinary removal and leaves them alone; writing off recalled, quarantined or expired
  // stock is a safety removal, never refused, and it releases the counters' quotas.
  let safetyCause: CounterQuotaSafetyCause | null = null;
  if ((input.disposition ?? 'AVAILABLE') === 'AVAILABLE') {
    const batch = await db.pharmacyManufacturingBatch.findFirst({
      where: { id: lot.manufacturingBatchId, organizationId: scope.organizationId },
      select: { state: true, expiresAt: true },
    });
    safetyCause =
      batch?.state === 'RECALLED'
        ? 'RECALL'
        : batch?.state === 'QUARANTINED'
          ? 'QUARANTINE'
          : batch && hasKnownExpiryPassed(batch.expiresAt, new Date())
            ? 'EXPIRY'
            : null;
    if (!safetyCause) {
      const balance = await db.pharmacyStockBalance.findFirst({
        where: {
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          inventoryLotId: input.inventoryLotId,
          stockLocationId: input.stockLocationId,
          disposition: 'AVAILABLE',
        },
        select: { onHandUnits: true },
      });
      await assertNotHeldForCounter(
        db,
        scope,
        { inventoryLotId: input.inventoryLotId, stockLocationId: input.stockLocationId },
        { freeUnits: balance?.onHandUnits ?? 0, units: input.units, action: 'written off' }
      );
    }
  }
  const movement = await db.pharmacyStockMovement.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      inventoryLotId: input.inventoryLotId,
      stockLocationId: input.stockLocationId,
      kind: 'WRITE_OFF',
      disposition: input.disposition ?? 'AVAILABLE',
      quantityUnits: -input.units,
      sealedPackDelta: -a.sealedPacks,
      looseUnitDelta: -a.looseUnits,
      actorId: scope.actorId,
      reason: input.reason,
      idempotencyKey: input.idempotencyKey,
    },
  });
  const custody = await db.pharmacyCustodyRecord.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      movementId: movement.id,
      actorId: scope.actorId,
      witnessId: input.witnessId,
      reason: input.reason,
      evidenceRef: input.evidenceRef,
    },
  });
  for (const debit of a.disposals) {
    const changed = await db.pharmacyWarehouseQualityIncident.updateMany({
      where: {
        id: debit.id,
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        inventoryLotId: input.inventoryLotId,
        stockLocationId: input.stockLocationId,
        status: 'DISPOSE',
        disposedUnits: debit.disposedUnits,
      },
      data: { disposedUnits: { increment: debit.units } },
    });
    if (changed.count !== 1) throw new PharmacyInventoryError('BLOCKED_STOCK');
  }
  if (safetyCause)
    await releaseCounterQuotasAffectedBy(
      db,
      scope,
      { inventoryLotId: input.inventoryLotId, stockLocationId: input.stockLocationId },
      safetyCause
    );
  // DEV-1052: destroyed units leave their hold. Inventory holds go first, so a write-off
  // never turns what is left of a safety hold into stock the inventory permission releases.
  if (input.disposition === 'QUARANTINE')
    await reconcileQuarantineHolds(
      db,
      scope,
      { inventoryLotId: input.inventoryLotId, stockLocationId: input.stockLocationId },
      { movementId: movement.id, reason: input.reason }
    );
  return { movement, custody };
}

export async function quarantinePart(
  db: ScopedDb,
  scope: LedgerScope,
  input: {
    inventoryLotId: string;
    stockLocationId: string;
    units: number;
    damaged?: boolean;
    reason: string;
    idempotencyKeyPrefix: string;
    /** DEV-957: why stock leaves sale, for the audit of any counter quota released. */
    cause?: CounterQuotaSafetyCause;
    /**
     * DEV-1052: who owns the hold. Omitted, it is a SAFETY hold placed by hand, which only
     * the safety permission releases. A stock workflow names itself and holds for INVENTORY.
     * RECALL records nothing: the caller's `PharmacyRecallQuarantineAction` owns those units.
     */
    hold?: Exclude<QuarantineHoldOrigin, 'MANUAL'> | 'RECALL';
  }
) {
  assertPositive(input.units);
  const lot = await db.pharmacyInventoryLot.findFirst({
    where: {
      id: input.inventoryLotId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
    },
  });
  if (!lot) throw new PharmacyInventoryError('CROSS_BRANCH_REFERENCE');
  // DEV-825: both balances this move writes, through the shared helper in key
  // order (AVAILABLE before DAMAGED or QUARANTINE), before reading either.
  await lockStockBalances(
    db,
    scope,
    (['AVAILABLE', input.damaged ? 'DAMAGED' : 'QUARANTINE'] as const).map((disposition) => ({
      inventoryLotId: input.inventoryLotId,
      stockLocationId: input.stockLocationId,
      disposition,
    }))
  );
  const a = await removalArrangement(
    db,
    scope,
    input.inventoryLotId,
    input.stockLocationId,
    input.units,
    lot.unitsPerPack
  );
  const common = {
    organizationId: scope.organizationId,
    branchId: scope.branchId,
    inventoryLotId: input.inventoryLotId,
    stockLocationId: input.stockLocationId,
    kind: 'ADJUSTMENT' as const,
    actorId: scope.actorId,
    reason: input.reason,
  };
  const removed = await db.pharmacyStockMovement.create({
    data: {
      ...common,
      disposition: 'AVAILABLE',
      quantityUnits: -input.units,
      sealedPackDelta: -a.sealedPacks,
      looseUnitDelta: -a.looseUnits,
      idempotencyKey: `${input.idempotencyKeyPrefix}:out`,
    },
  });
  const held = await db.pharmacyStockMovement.create({
    data: {
      ...common,
      disposition: input.damaged ? 'DAMAGED' : 'QUARANTINE',
      quantityUnits: input.units,
      sealedPackDelta: a.sealedPacks,
      looseUnitDelta: a.looseUnits,
      idempotencyKey: `${input.idempotencyKeyPrefix}:in`,
    },
  });
  // DEV-957: a quarantine is a safety move and is never refused because a counter holds
  // units. When it took units a counter held, that counter's quota here is released.
  await releaseCounterQuotasAffectedBy(
    db,
    scope,
    { inventoryLotId: input.inventoryLotId, stockLocationId: input.stockLocationId },
    input.cause ?? 'QUARANTINE'
  );
  // DEV-1052: record who placed the hold and under which authority. Damaged units are never
  // released back to sale, so they carry no hold.
  if (!input.damaged && input.hold !== 'RECALL')
    await recordQuarantineHold(db, scope, {
      inventoryLotId: input.inventoryLotId,
      stockLocationId: input.stockLocationId,
      units: input.units,
      authority: input.hold ? 'INVENTORY' : 'SAFETY',
      origin: input.hold ?? 'MANUAL',
      movementId: held.id,
      reason: input.reason,
    });
  return { removed, held };
}

/**
 * Return manually held stock to saleable inventory after it has been cleared.
 *
 * DEV-1052: `rights` are the releasing person's live permissions, read by the caller inside
 * this transaction. Each unit is checked against its own hold: a safety hold needs the safety
 * permission, a workflow's inventory hold needs the inventory permission, and a release that
 * asks for more than the person may release moves nothing.
 */
export async function releaseQuarantinedPart(
  db: ScopedDb,
  scope: LedgerScope,
  input: {
    inventoryLotId: string;
    stockLocationId: string;
    destinationStockLocationId?: string;
    units: number;
    reason: string;
    idempotencyKeyPrefix: string;
    rights: QuarantineReleaseRights;
  }
) {
  assertPositive(input.units);
  if (!input.reason.trim()) throw new PharmacyInventoryError('INVALID_STATE');
  const lot = await db.pharmacyInventoryLot.findFirst({
    where: {
      id: input.inventoryLotId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
    },
  });
  if (!lot) throw new PharmacyInventoryError('CROSS_BRANCH_REFERENCE');
  const position = {
    inventoryLotId: input.inventoryLotId,
    stockLocationId: input.stockLocationId,
  };
  // Both balances this release writes, in the global key order, before the replay check:
  // a concurrent duplicate waits here and then finds the first request's movements.
  const destination = input.destinationStockLocationId ?? input.stockLocationId;
  await lockStockBalances(db, scope, [
    { ...position, disposition: 'QUARANTINE' },
    { ...position, stockLocationId: destination, disposition: 'AVAILABLE' },
  ]);
  const outKey = `${input.idempotencyKeyPrefix}:out`;
  const inKey = `${input.idempotencyKeyPrefix}:in`;
  const legs = await db.pharmacyStockMovement.findMany({
    where: { organizationId: scope.organizationId, idempotencyKey: { in: [outKey, inKey] } },
  });
  if (legs.length) {
    // A replay returns the release that already happened and moves nothing. Anything else
    // under the same key is a different request.
    const removed = legs.find((leg) => leg.idempotencyKey === outKey);
    const released = legs.find((leg) => leg.idempotencyKey === inKey);
    if (
      !removed ||
      !released ||
      [removed, released].some(
        (leg) =>
          leg.branchId !== scope.branchId ||
          leg.inventoryLotId !== input.inventoryLotId ||
          leg.actorId !== scope.actorId ||
          leg.kind !== 'ADJUSTMENT'
      ) ||
      removed.stockLocationId !== input.stockLocationId ||
      released.stockLocationId !== destination ||
      removed.disposition !== 'QUARANTINE' ||
      released.disposition !== 'AVAILABLE' ||
      removed.quantityUnits !== -input.units ||
      released.quantityUnits !== input.units
    )
      throw new PharmacyInventoryError('IDEMPOTENCY_CONFLICT');
    return { removed, released };
  }
  // DEV-1070: whoever held them, the held units of a recalled batch are pharmacy safety's.
  if (
    !input.rights.safety &&
    (await db.pharmacyManufacturingBatch.findFirst({
      where: {
        organizationId: scope.organizationId,
        id: lot.manufacturingBatchId,
        state: 'RECALLED',
      },
      select: { id: true },
    }))
  )
    throw new PharmacyInventoryError(
      'QUARANTINE_RELEASE_REFUSED',
      QUARANTINE_RECALLED_RELEASE_REFUSED
    );
  const a = await removalArrangement(
    db,
    scope,
    input.inventoryLotId,
    input.stockLocationId,
    input.units,
    lot.unitsPerPack,
    'QUARANTINE',
    'RELEASE'
  );
  const plan = planQuarantineRelease(
    await reconcileQuarantineHolds(db, scope, position),
    input.units,
    input.rights
  );
  const common = {
    organizationId: scope.organizationId,
    branchId: scope.branchId,
    inventoryLotId: input.inventoryLotId,
    stockLocationId: input.stockLocationId,
    kind: 'ADJUSTMENT' as const,
    actorId: scope.actorId,
    reason: input.reason,
  };
  const removed = await db.pharmacyStockMovement.create({
    data: {
      ...common,
      disposition: 'QUARANTINE',
      quantityUnits: -input.units,
      sealedPackDelta: -a.sealedPacks,
      looseUnitDelta: -a.looseUnits,
      idempotencyKey: `${input.idempotencyKeyPrefix}:out`,
    },
  });
  const released = await db.pharmacyStockMovement.create({
    data: {
      ...common,
      stockLocationId: destination,
      disposition: 'AVAILABLE',
      quantityUnits: input.units,
      sealedPackDelta: a.sealedPacks,
      looseUnitDelta: a.looseUnits,
      idempotencyKey: `${input.idempotencyKeyPrefix}:in`,
    },
  });
  await recordQuarantineRelease(db, scope, {
    ...position,
    plan,
    movementId: removed.id,
    reason: input.reason,
  });
  return { removed, released };
}

export async function allocateTransfer(
  db: ScopedDb,
  scope: LedgerScope,
  input: {
    /** A forecast request must first be taken up by someone at the source branch. */
    requestOnly?: true;
    toBranchId: string;
    lines: ReadonlyArray<{
      sourceLotId: string;
      sourceStockLocationId: string;
      destinationStockLocationId: string;
      quantityUnits: number;
    }>;
  }
) {
  if (input.toBranchId === scope.branchId)
    throw new PharmacyInventoryError('CROSS_BRANCH_REFERENCE');
  for (const line of input.lines) {
    assertPositive(line.quantityUnits);
    const [lot, destination] = await Promise.all([
      db.pharmacyInventoryLot.findFirst({
        where: {
          id: line.sourceLotId,
          organizationId: scope.organizationId,
          branchId: scope.branchId,
        },
      }),
      db.pharmacyStockLocation.findFirst({
        where: {
          id: line.destinationStockLocationId,
          organizationId: scope.organizationId,
          branchId: input.toBranchId,
        },
      }),
    ]);
    if (!lot || !destination) throw new PharmacyInventoryError('CROSS_BRANCH_REFERENCE');
  }
  const transfer = await db.pharmacyInterbranchTransfer.create({
    data: {
      organizationId: scope.organizationId,
      fromBranchId: scope.branchId,
      toBranchId: input.toBranchId,
      ...(input.requestOnly ? { status: 'DRAFT' as const } : {}),
      allocatedById: scope.actorId,
    },
  });
  await db.pharmacyInterbranchTransferLine.createMany({
    data: input.lines.map((line) => ({
      organizationId: scope.organizationId,
      transferId: transfer.id,
      sourceBranchId: scope.branchId,
      ...line,
    })),
  });
  return db.pharmacyInterbranchTransfer.findFirstOrThrow({
    where: { id: transfer.id },
    include: { lines: true },
  });
}

/**
 * DEV-80 — the source branch takes up a DRAFT transfer request (raised by another
 * branch from lost-demand advice or a stock signal). A person at the source branch
 * allocates it, becoming its allocator; it then needs the usual second-person
 * approval before dispatch. Lines are re-checked against the two branches, and the
 * status flip is conditional so two people cannot both allocate the same request.
 */
export async function allocateRequestedTransfer(
  db: ScopedDb,
  scope: LedgerScope,
  transferId: string
) {
  const transfer = await db.pharmacyInterbranchTransfer.findFirst({
    where: { id: transferId, organizationId: scope.organizationId, fromBranchId: scope.branchId },
    include: { lines: true },
  });
  if (!transfer) throw new PharmacyInventoryError('CROSS_BRANCH_REFERENCE');
  if (transfer.status !== 'DRAFT' || transfer.lines.length === 0)
    throw new PharmacyInventoryError('INVALID_STATE');
  for (const line of transfer.lines) {
    assertPositive(line.quantityUnits);
    const [lot, destination] = await Promise.all([
      db.pharmacyInventoryLot.findFirst({
        where: {
          id: line.sourceLotId,
          organizationId: scope.organizationId,
          branchId: scope.branchId,
        },
      }),
      db.pharmacyStockLocation.findFirst({
        where: {
          id: line.destinationStockLocationId,
          organizationId: scope.organizationId,
          branchId: transfer.toBranchId,
        },
      }),
    ]);
    if (line.sourceBranchId !== scope.branchId || !lot || !destination)
      throw new PharmacyInventoryError('CROSS_BRANCH_REFERENCE');
  }
  const flipped = await db.pharmacyInterbranchTransfer.updateMany({
    where: { id: transfer.id, organizationId: scope.organizationId, status: 'DRAFT' },
    data: { status: 'ALLOCATED', allocatedById: scope.actorId },
  });
  if (flipped.count !== 1) throw new PharmacyInventoryError('INVALID_STATE');
  return db.pharmacyInterbranchTransfer.findFirstOrThrow({
    where: { id: transfer.id, organizationId: scope.organizationId },
    include: { lines: true },
  });
}

export async function approveTransfer(
  db: ScopedDb,
  scope: LedgerScope,
  transferId: string,
  options: { soloSelfApproval?: boolean } = {}
) {
  if (await warehouseDispatchSource(db, scope, transferId)) {
    await lockWarehouseQuality(db, scope.organizationId, false);
    // A replenishment may replace this draft and carry its live reservations
    // forward. Serialize approval with that change before counting reservations.
    await db.$queryRaw(Prisma.sql`
      SELECT id FROM pharmacy_interbranch_transfers
      WHERE "organizationId"=${scope.organizationId} AND "fromBranchId"=${scope.branchId} AND id=${transferId}
      FOR UPDATE
    `);
    if (
      !(await db.pharmacyWarehouseReservation.count({
        where: {
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          transferId,
          state: { in: ['RESERVED', 'PICKED', 'PACKED'] },
        },
      }))
    )
      throw new PharmacyInventoryError(
        'INVALID_STATE',
        'This shipment has no active warehouse reservations to approve.'
      );
  }
  const transfer = await db.pharmacyInterbranchTransfer.findFirst({
    where: { id: transferId, organizationId: scope.organizationId, fromBranchId: scope.branchId },
  });
  if (!transfer) throw new PharmacyInventoryError('CROSS_BRANCH_REFERENCE');
  // Solo-pharmacy rule: only the router, after a fresh PIN from a sole owner, may
  // let the allocator approve their own transfer.
  if (
    transfer.status !== 'ALLOCATED' ||
    (transfer.allocatedById === scope.actorId && !options.soloSelfApproval)
  )
    throw new PharmacyInventoryError('COAUTH_REQUIRED');
  // The solo path is self-approval only; a colleague's allocation is approved
  // the ordinary way, so its audit never records a self-approval.
  if (options.soloSelfApproval && transfer.allocatedById !== scope.actorId)
    throw new PharmacyInventoryError('INVALID_STATE');
  return db.pharmacyInterbranchTransfer.update({
    where: { id: transfer.id },
    data: { status: 'APPROVED', approvedById: scope.actorId },
  });
}

export async function dispatchTransfer(
  db: ScopedDb,
  scope: LedgerScope,
  transferId: string,
  key: string
) {
  if (await warehouseDispatchSource(db, scope, transferId))
    return dispatchWarehouseTransfer(db, scope, transferId, key);
  // Serialize repeat dispatches before reading the status or acquiring balance locks.
  const [locked] = await db.$queryRaw<Array<{ id: string }>>(
    Prisma.sql`SELECT id FROM "pharmacy_interbranch_transfers" WHERE id=${transferId} AND "organizationId"=${scope.organizationId} AND "fromBranchId"=${scope.branchId} FOR UPDATE`
  );
  if (!locked) throw new PharmacyInventoryError('INVALID_STATE');
  const transfer = await db.pharmacyInterbranchTransfer.findFirst({
    where: { id: transferId, organizationId: scope.organizationId, fromBranchId: scope.branchId },
    include: { lines: true },
  });
  if (!transfer || transfer.status !== 'APPROVED')
    throw new PharmacyInventoryError('INVALID_STATE');
  // DEV-825: lock every balance the dispatch writes (each line's AVAILABLE source
  // and its IN_TRANSIT bucket), in the global key order, before the first line;
  // then read each line in a fresh statement.
  await lockStockBalances(
    db,
    scope,
    transfer.lines.flatMap((line) =>
      (['AVAILABLE', 'IN_TRANSIT'] as const).map((disposition) => ({
        inventoryLotId: line.sourceLotId,
        stockLocationId: line.sourceStockLocationId,
        disposition,
      }))
    )
  );
  for (const [i, line] of transfer.lines.entries()) {
    const balances = await db.$queryRaw<
      Array<{
        onHandUnits: number;
        sealedPacks: number;
        looseUnits: number;
        unitsPerPack: number;
        state: string;
        expiresAt: Date | null;
      }>
    >(
      Prisma.sql`SELECT (b."onHandUnits"-COALESCE((SELECT SUM(c."reservedUnits") FROM "pharmacy_supplier_claims" c WHERE c."organizationId"=b."organizationId" AND c."inventoryLotId"=b."inventoryLotId" AND c.status='RESERVED'),0))::int AS "onHandUnits",b."sealedPacks",b."looseUnits",l."unitsPerPack",mb.state::text,mb."expiresAt" FROM "pharmacy_stock_balances" b JOIN "pharmacy_inventory_lots" l ON l.id=b."inventoryLotId" JOIN "pharmacy_manufacturing_batches" mb ON mb.id=l."manufacturingBatchId" WHERE b."organizationId"=${scope.organizationId} AND b."branchId"=${scope.branchId} AND b."inventoryLotId"=${line.sourceLotId} AND b."stockLocationId"=${line.sourceStockLocationId} AND b."disposition"='AVAILABLE'`
    );
    const balance = balances[0];
    if (!balance || Number(balance.onHandUnits) < line.quantityUnits)
      throw new PharmacyInventoryError('INSUFFICIENT_STOCK');
    // DEV-853: an unrecorded expiry is never treated as expired.
    if (balance.state !== 'ACTIVE' || hasKnownExpiryPassed(balance.expiresAt, new Date()))
      throw new PharmacyInventoryError('BLOCKED_STOCK');
    // DEV-957: units set aside for an offline counter do not leave the branch.
    await assertNotHeldForCounter(
      db,
      scope,
      { inventoryLotId: line.sourceLotId, stockLocationId: line.sourceStockLocationId },
      { freeUnits: Number(balance.onHandUnits), units: line.quantityUnits, action: 'dispatched' }
    );
    const arrangement = planRemovalArrangement({
      sealedPacks: balance.sealedPacks,
      looseUnits: balance.looseUnits,
      unitsPerPack: balance.unitsPerPack,
      quantityUnits: line.quantityUnits,
    });
    const common = {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      inventoryLotId: line.sourceLotId,
      stockLocationId: line.sourceStockLocationId,
      actorId: scope.actorId,
    };
    if (arrangement.breakPack.packsToBreak > 0) {
      await db.pharmacyStockMovement.create({
        data: {
          ...common,
          kind: 'BREAK_PACK',
          disposition: 'AVAILABLE',
          quantityUnits: 0,
          sealedPackDelta: arrangement.breakPack.sealedPackDelta,
          looseUnitDelta: arrangement.breakPack.looseUnitDelta,
          idempotencyKey: `${key}:${i}:break-pack`,
        },
      });
    }
    await db.pharmacyStockMovement.create({
      data: {
        ...common,
        kind: 'TRANSFER_OUT',
        disposition: 'AVAILABLE',
        quantityUnits: -line.quantityUnits,
        sealedPackDelta: -arrangement.sealedPacks,
        looseUnitDelta: -arrangement.looseUnits,
        idempotencyKey: `${key}:${i}:out`,
      },
    });
    await db.pharmacyStockMovement.create({
      data: {
        ...common,
        kind: 'TRANSFER_IN',
        disposition: 'IN_TRANSIT',
        quantityUnits: line.quantityUnits,
        sealedPackDelta: arrangement.sealedPacks,
        looseUnitDelta: arrangement.looseUnits,
        reason: transferLineTransitReason(line.id),
        idempotencyKey: `${key}:${i}:transit`,
      },
    });
  }
  const dispatched = await db.pharmacyInterbranchTransfer.update({
    where: { id: transfer.id },
    data: { status: 'DISPATCHED', dispatchedById: scope.actorId, dispatchedAt: new Date() },
  });
  // FIN-01: the value leaving the source branch is moved into transit in the
  // same transaction as the units.
  for (const line of transfer.lines) {
    await postInterbranchTransferEntry(db, scope, {
      transferLineId: line.id,
      at: dispatched.dispatchedAt ?? new Date(),
    });
  }
  return dispatched;
}

const TRANSFER_VARIANCE_KEY_PREFIX = 'transfer-variance:';
const TRANSFER_LINE_PREFIX = 'Interbranch transfer line ';

/** Dispatch, receipt and pack breaks identify their transfer line in the ledger. */
export function transferLineTransitReason(lineId: string): string {
  return `${TRANSFER_LINE_PREFIX}${lineId}`;
}

/** One receipt variance per transfer line, whatever the caller's retry key. */
export function transferVarianceKey(transferId: string, lineId: string): string {
  return `${TRANSFER_VARIANCE_KEY_PREFIX}${transferId}:${lineId}`;
}

/**
 * The packaging of one transfer line still sitting in the shared IN_TRANSIT
 * bucket. Attributed lines (dispatched with a line reason) own exactly what
 * their dispatch put in, less what their receipts and receipt-variance
 * write-offs took out. Legacy lines have no attribution: they get the physical
 * bucket less the packaging still owed to attributed lines. Caller holds the
 * transit balance row lock.
 */
async function transitPackagingForLine(
  db: ScopedDb,
  input: {
    organizationId: string;
    fromBranchId: string;
    inventoryLotId: string;
    stockLocationId: string;
    lineId: string;
    transit: { sealedPacks: number; looseUnits: number };
  }
): Promise<{ sealedPacks: number; looseUnits: number }> {
  const bucket = {
    organizationId: input.organizationId,
    branchId: input.fromBranchId,
    inventoryLotId: input.inventoryLotId,
    stockLocationId: input.stockLocationId,
    disposition: 'IN_TRANSIT' as const,
  };
  const movements = await db.pharmacyStockMovement.findMany({
    where: {
      ...bucket,
      OR: [
        {
          kind: { in: ['TRANSFER_IN', 'TRANSFER_OUT', 'BREAK_PACK'] },
          reason: { startsWith: TRANSFER_LINE_PREFIX },
        },
        { kind: 'WRITE_OFF', idempotencyKey: { startsWith: TRANSFER_VARIANCE_KEY_PREFIX } },
      ],
    },
    select: {
      reason: true,
      kind: true,
      idempotencyKey: true,
      sealedPackDelta: true,
      looseUnitDelta: true,
    },
  });
  const attributedLines = new Set(
    movements
      .filter((movement) => movement.kind === 'TRANSFER_IN')
      .map((movement) => movement.reason)
  );
  const reason = transferLineTransitReason(input.lineId);
  const attributed = attributedLines.has(reason);
  let sealedPacks = attributed ? 0 : Number(input.transit.sealedPacks);
  let looseUnits = attributed ? 0 : Number(input.transit.looseUnits);
  for (const movement of movements) {
    // Variances preserve the operator's reason, with the line ID in the key.
    const owner =
      movement.kind === 'WRITE_OFF'
        ? transferLineTransitReason(movement.idempotencyKey.split(':').at(-1)!)
        : movement.reason;
    if (attributed ? owner === reason : attributedLines.has(owner)) {
      const sign = attributed ? 1 : -1;
      sealedPacks += sign * movement.sealedPackDelta;
      looseUnits += sign * movement.looseUnitDelta;
    }
  }
  return { sealedPacks, looseUnits };
}

const RECEIVABLE_TRANSFER_STATUSES = ['DISPATCHED', 'PARTIALLY_RECEIVED', 'EXCEPTION'];

async function lockReceivingTransfer(db: ScopedDb, scope: LedgerScope, transferId: string) {
  // Serialize receipts of one transfer: the outstanding balances read below
  // must be the ones the postings land on.
  const locked = await db.$queryRaw<Array<{ id: string }>>(
    Prisma.sql`SELECT id FROM "pharmacy_interbranch_transfers" WHERE "organizationId"=${scope.organizationId} AND id=${transferId} AND "toBranchId"=${scope.branchId} FOR UPDATE`
  );
  const transfer = locked[0]
    ? await db.pharmacyInterbranchTransfer.findFirst({
        where: {
          id: transferId,
          organizationId: scope.organizationId,
          toBranchId: scope.branchId,
        },
        include: { lines: true },
      })
    : null;
  if (!transfer) throw new PharmacyInventoryError('CROSS_BRANCH_REFERENCE');
  return transfer;
}

type ReceivingTransfer = Awaited<ReturnType<typeof lockReceivingTransfer>>;
type ReceivingLine = ReceivingTransfer['lines'][number];

/** The caller locks the transfer, then all source transit balances in global order. */
export async function removeTransitPackaging(
  db: ScopedDb,
  scope: LedgerScope,
  fromBranchId: string,
  line: Pick<ReceivingLine, 'id' | 'sourceLotId' | 'sourceStockLocationId'>,
  quantityUnits: number,
  breakKey: string
) {
  const balances = await db.$queryRaw<
    Array<{ onHandUnits: number; sealedPacks: number; looseUnits: number; unitsPerPack: number }>
  >(
    Prisma.sql`SELECT b."onHandUnits",b."sealedPacks",b."looseUnits",l."unitsPerPack" FROM "pharmacy_stock_balances" b JOIN "pharmacy_inventory_lots" l ON l.id=b."inventoryLotId" AND l."organizationId"=b."organizationId" AND l."branchId"=b."branchId" WHERE b."organizationId"=${scope.organizationId} AND b."branchId"=${fromBranchId} AND b."inventoryLotId"=${line.sourceLotId} AND b."stockLocationId"=${line.sourceStockLocationId} AND b."disposition"='IN_TRANSIT'`
  );
  const transit = balances[0];
  if (!transit || Number(transit.onHandUnits) < quantityUnits)
    throw new PharmacyInventoryError('INSUFFICIENT_STOCK');

  const owned = await transitPackagingForLine(db, {
    organizationId: scope.organizationId,
    fromBranchId,
    inventoryLotId: line.sourceLotId,
    stockLocationId: line.sourceStockLocationId,
    lineId: line.id,
    transit,
  });
  const arrangement = planRemovalArrangement({
    ...owned,
    unitsPerPack: Number(transit.unitsPerPack),
    quantityUnits,
  });
  if (arrangement.breakPack.packsToBreak) {
    await db.pharmacyStockMovement.create({
      data: {
        organizationId: scope.organizationId,
        branchId: fromBranchId,
        inventoryLotId: line.sourceLotId,
        stockLocationId: line.sourceStockLocationId,
        kind: 'BREAK_PACK',
        disposition: 'IN_TRANSIT',
        quantityUnits: 0,
        sealedPackDelta: arrangement.breakPack.sealedPackDelta,
        looseUnitDelta: arrangement.breakPack.looseUnitDelta,
        actorId: scope.actorId,
        reason: transferLineTransitReason(line.id),
        idempotencyKey: breakKey,
      },
    });
  }
  return arrangement;
}

export async function receiveTransferLine(
  db: ScopedDb,
  scope: LedgerScope,
  input: WarehouseReceiptInput
) {
  if (await isWarehouseTransfer(db, scope.organizationId, input.transferId, scope.branchId)) {
    return receiveWarehouseTransferLine(db, scope, input);
  }
  assertPositive(input.receivedUnits);
  if (
    (input.damagedUnits ?? 0) !== 0 ||
    input.productScan ||
    input.lotScan ||
    input.binScan ||
    input.transportEvidence
  )
    throw new PharmacyInventoryError('INVALID_STATE');
  const transfer = await lockReceivingTransfer(db, scope, input.transferId);
  const line = transfer.lines.find((one) => one.id === input.lineId);
  if (!line || !RECEIVABLE_TRANSFER_STATUSES.includes(transfer.status))
    throw new PharmacyInventoryError('CROSS_BRANCH_REFERENCE');
  if (line.receivedUnits + input.receivedUnits > line.quantityUnits)
    throw new PharmacyInventoryError('INVALID_UNITS');
  await lockStockBalances(
    db,
    { organizationId: scope.organizationId, branchId: transfer.fromBranchId },
    [
      {
        inventoryLotId: line.sourceLotId,
        stockLocationId: line.sourceStockLocationId,
        disposition: 'IN_TRANSIT',
      },
    ]
  );
  await receiveLockedTransferLine(db, scope, transfer, line, input);
  const totalReceived =
    transfer.lines.reduce((n, one) => n + one.receivedUnits, 0) + input.receivedUnits;
  const totalExpected = transfer.lines.reduce((n, one) => n + one.quantityUnits, 0);
  return db.pharmacyInterbranchTransfer.update({
    where: { id: transfer.id },
    data: {
      status:
        totalReceived === totalExpected
          ? 'RECEIVED'
          : input.receivedUnits + line.receivedUnits === line.quantityUnits
            ? 'PARTIALLY_RECEIVED'
            : 'EXCEPTION',
      receivedAt: totalReceived === totalExpected ? new Date() : null,
      // DEV-908: the receiving side names who closed the receipt.
      receivedById: totalReceived === totalExpected ? scope.actorId : null,
    },
  });
}

async function receiveLockedTransferLine(
  db: ScopedDb,
  scope: LedgerScope,
  transfer: ReceivingTransfer,
  line: ReceivingLine,
  input: { receivedUnits: number; idempotencyKeyPrefix: string }
) {
  const source = await db.pharmacyInventoryLot.findFirstOrThrow({
    where: {
      id: line.sourceLotId,
      organizationId: scope.organizationId,
      branchId: transfer.fromBranchId,
    },
    include: { batch: true },
  });
  const a = await removeTransitPackaging(
    db,
    scope,
    transfer.fromBranchId,
    line,
    input.receivedUnits,
    `${input.idempotencyKeyPrefix}:transit-break-pack`
  );
  await db.pharmacyStockMovement.create({
    data: {
      organizationId: scope.organizationId,
      branchId: transfer.fromBranchId,
      inventoryLotId: source.id,
      stockLocationId: line.sourceStockLocationId,
      kind: 'TRANSFER_OUT',
      reason: transferLineTransitReason(line.id),
      disposition: 'IN_TRANSIT',
      quantityUnits: -input.receivedUnits,
      sealedPackDelta: -a.sealedPacks,
      looseUnitDelta: -a.looseUnits,
      actorId: scope.actorId,
      idempotencyKey: `${input.idempotencyKeyPrefix}:transit-out`,
    },
  });
  const destinationLot = await db.pharmacyInventoryLot.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      manufacturingBatchId: source.manufacturingBatchId,
      packLevelId: source.packLevelId,
      unitsPerPack: source.unitsPerPack,
      supplierName: source.supplierName,
      supplierInvoiceRef: `${source.supplierInvoiceRef}:transfer:${line.id}:${line.receivedUnits}`,
      unitCostMinor: source.unitCostMinor,
      printedMrpMinor: source.printedMrpMinor,
      receivedExpiresAt: source.receivedExpiresAt,
      receivedExpiryPrecision: source.receivedExpiryPrecision,
      receivedAt: new Date(),
    },
  });
  const received = await db.pharmacyStockMovement.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      inventoryLotId: destinationLot.id,
      stockLocationId: line.destinationStockLocationId,
      kind: 'TRANSFER_IN',
      disposition: 'AVAILABLE',
      quantityUnits: input.receivedUnits,
      sealedPackDelta: a.sealedPacks,
      looseUnitDelta: a.looseUnits,
      actorId: scope.actorId,
      idempotencyKey: `${input.idempotencyKeyPrefix}:received`,
    },
  });
  // FIN-01: what arrived leaves transit and joins the destination's inventory.
  await postInterbranchTransferReceiptEntry(db, scope, {
    transferLineId: line.id,
    stockMovementId: received.id,
    at: received.occurredAt,
  });
  await db.pharmacyInterbranchTransferLine.update({
    where: { id: line.id },
    data: { receivedUnits: { increment: input.receivedUnits } },
  });
}

type VarianceReceiptInput = {
  transferId: string;
  lines: ReadonlyArray<{ lineId: string; receivedUnits: number }>;
  variance?: { reason: string; witnessId: string; witnessPin: string; evidenceRef: string };
  idempotencyKeyPrefix: string;
};

/**
 * The closing receipt of a transfer. Every open line is answered with what
 * physically arrived; what did not is written off out of IN_TRANSIT at the
 * source branch, where dispatch left it. The transfer then closes RECEIVED, so
 * the line-by-line receipt path can never draw written-off units back out of
 * transit. Runs inside the caller's transaction.
 */
export async function receiveTransferWithVariance(
  db: ScopedDb,
  scope: LedgerScope,
  input: VarianceReceiptInput
) {
  const transfer = await lockReceivingTransfer(db, scope, input.transferId);
  if (!RECEIVABLE_TRANSFER_STATUSES.includes(transfer.status))
    throw new PharmacyInventoryError('INVALID_STATE');

  const warehouseReceipt = await isWarehouseTransfer(
    db,
    scope.organizationId,
    transfer.id,
    scope.branchId
  );
  const reservations = warehouseReceipt
    ? await db.pharmacyWarehouseReservation.findMany({
        where: { organizationId: scope.organizationId, transferId: transfer.id },
        select: { state: true, transferLineId: true },
      })
    : [];
  const dispatched = new Set(
    reservations.filter((row) => row.state === 'DISPATCHED').map((row) => row.transferLineId)
  );
  const manifest = reservations.length
    ? transfer.lines.filter((line) => dispatched.has(line.id))
    : transfer.lines;

  const answered = new Map(input.lines.map((line) => [line.lineId, line.receivedUnits]));
  if (answered.size !== input.lines.length) throw new PharmacyInventoryError('INVALID_UNITS');
  for (const [lineId, units] of answered) {
    const line = manifest.find((one) => one.id === lineId);
    if (!line) throw new PharmacyInventoryError('CROSS_BRANCH_REFERENCE');
    if (
      !Number.isSafeInteger(units) ||
      units < 0 ||
      units > line.quantityUnits - line.receivedUnits
    )
      throw new PharmacyInventoryError('INVALID_UNITS');
  }
  const open = manifest.filter((line) => line.receivedUnits < line.quantityUnits);
  // A closing receipt answers every open line; silence is not a count.
  if (open.some((line) => !answered.has(line.id)))
    throw new PharmacyInventoryError('INVALID_UNITS');

  if (warehouseReceipt) {
    // Verify every physical arrival through the scanner workflow. The closing
    // variance action may only retire previously reported outstanding shortages.
    const prior = await db.pharmacyWarehouseTransportEvidence.findMany({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        transferId: transfer.id,
        phase: 'RECEIPT',
        shortageUnits: { gt: 0 },
      },
      select: { transferLineId: true },
    });
    const reported = new Set(prior.map((row) => row.transferLineId));
    if (open.some((line) => answered.get(line.id) !== 0 || !reported.has(line.id))) {
      throw new PharmacyInventoryError('INVALID_STATE');
    }
  }

  // DEV-628: a shortfall is a stock loss, so it takes the same two-person
  // control as a write-off: a witness assigned to this branch, confirming with
  // their own PIN (or a solo owner/pharmacist's own fresh PIN). DEV-825: the
  // shortfall is known from the answers alone, so the witness credential (a
  // document-class lock) is taken before any stock row (stock-lock-order.ts).
  const short = open.some(
    (line) => line.quantityUnits - line.receivedUnits > answered.get(line.id)!
  );
  let witness: Awaited<ReturnType<typeof authorizeWriteOffWitness>> | null = null;
  if (short) {
    if (!input.variance) throw new PharmacyInventoryError('COAUTH_REQUIRED');
    witness = await authorizeWriteOffWitness(db, scope, input.variance);
  }

  // DEV-825: lock every IN_TRANSIT balance this receipt writes, in the global
  // key order (stock-lock-order.ts), before reading or writing any line.
  await lockStockBalances(
    db,
    { organizationId: scope.organizationId, branchId: transfer.fromBranchId },
    open.map((line) => ({
      inventoryLotId: line.sourceLotId,
      stockLocationId: line.sourceStockLocationId,
      disposition: 'IN_TRANSIT',
    }))
  );
  const postedVariances = [];
  for (const line of open) {
    const receivedUnits = answered.get(line.id)!;
    const varianceUnits = line.quantityUnits - line.receivedUnits - receivedUnits;
    if (receivedUnits > 0) {
      await receiveLockedTransferLine(db, scope, transfer, line, {
        receivedUnits,
        idempotencyKeyPrefix: `${input.idempotencyKeyPrefix}:${line.id}`,
      });
    }
    if (!varianceUnits) continue;
    const evidence = input.variance!;
    // Read after the receipt so the loss takes only what this shipment still owns.
    const variance = await removeTransitPackaging(
      db,
      scope,
      transfer.fromBranchId,
      line,
      varianceUnits,
      `${input.idempotencyKeyPrefix}:${line.id}:variance-break-pack`
    );
    const movement = await db.pharmacyStockMovement.create({
      data: {
        organizationId: scope.organizationId,
        branchId: transfer.fromBranchId,
        inventoryLotId: line.sourceLotId,
        stockLocationId: line.sourceStockLocationId,
        kind: 'WRITE_OFF',
        disposition: 'IN_TRANSIT',
        quantityUnits: -varianceUnits,
        sealedPackDelta: -variance.sealedPacks,
        looseUnitDelta: -variance.looseUnits,
        actorId: scope.actorId,
        reason: `Transfer ${transfer.id} receipt variance: ${evidence.reason}`,
        idempotencyKey: transferVarianceKey(transfer.id, line.id),
      },
    });
    // FIN-01: the missing units' value leaves transit as a loss in the same
    // transaction, or a short-closed transfer keeps a phantom transit asset.
    await postInterbranchTransferLossEntry(db, scope, {
      transferLineId: line.id,
      stockMovementId: movement.id,
      at: movement.occurredAt,
    });
    const custody = await db.pharmacyCustodyRecord.create({
      data: {
        organizationId: scope.organizationId,
        branchId: transfer.fromBranchId,
        movementId: movement.id,
        actorId: scope.actorId,
        witnessId: evidence.witnessId,
        reason: evidence.reason,
        evidenceRef: evidence.evidenceRef,
      },
    });
    await recordWriteOffWitnessEvidence(db, scope, witness!, movement.id);
    postedVariances.push({ lineId: line.id, units: varianceUnits, movement, custody });
  }

  const closed = await db.pharmacyInterbranchTransfer.update({
    where: { id: transfer.id },
    // DEV-908: the receiving side names who closed the receipt.
    data: { status: 'RECEIVED', receivedAt: new Date(), receivedById: scope.actorId },
  });
  return { transfer: closed, variances: postedVariances };
}

export async function createRecall(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'actorId'>,
  input: { batchId?: string; medicineId?: string; reference: string; reason: string }
) {
  if ((input.batchId ? 1 : 0) + (input.medicineId ? 1 : 0) !== 1)
    throw new PharmacyInventoryError('INVALID_STATE');
  await lockRecallAuthority(db, scope.organizationId);
  // DEV-1070: a medicine-wide recall waits for receipts of the medicine in flight, and later
  // receipts wait for it, so every batch received while it is open is recalled.
  if (input.medicineId) await lockConfirmingDrapRecall(db, scope.organizationId, input.medicineId);
  const lockedBatches = await lockRecallBatches(db, scope.organizationId, input);
  if (!lockedBatches.length) throw new PharmacyInventoryError('NOT_FOUND');
  const where = input.batchId ? { id: input.batchId } : { medicineId: input.medicineId! };
  const result = await db.pharmacyManufacturingBatch.updateMany({
    where: { organizationId: scope.organizationId, ...where },
    data: { state: 'RECALLED', stateReason: input.reason, stateChangedAt: new Date() },
  });
  if (!result.count) throw new PharmacyInventoryError('NOT_FOUND');
  // DEV-957: no counter may keep selling a recalled batch offline; its quotas go now.
  await releaseCounterQuotasForSafety(
    db,
    scope,
    { batchIds: lockedBatches.map((batch) => batch.id) },
    'RECALL'
  );
  await releaseWarehouseReservationsForHold(db, scope, {
    batchIds: lockedBatches.map((batch) => batch.id),
    reason: input.reason,
    sourceKey: 'recall:' + input.reference,
  });
  return db.pharmacyRecallNotice.create({
    data: {
      organizationId: scope.organizationId,
      batchId: input.batchId,
      medicineId: input.medicineId,
      reference: input.reference,
      reason: input.reason,
      createdById: scope.actorId,
    },
  });
}

export async function lockRecallBatches(
  db: ScopedDb,
  organizationId: string,
  target: { batchId?: string | null; medicineId?: string | null }
) {
  const batches = Prisma.sql`
    FROM "pharmacy_manufacturing_batches"
    WHERE "organizationId" = ${organizationId}
      AND ${
        target.batchId
          ? Prisma.sql`id = ${target.batchId}`
          : Prisma.sql`"medicineId" = ${target.medicineId}`
      }`;
  // DEV-825: batch class, ascending id, through the shared lock helper.
  await lockStockRowsFrom(db, organizationId, Prisma.sql`SELECT id AS "batchId" ${batches}`, {
    batch: 'update',
  });
  return db.$queryRaw<Array<{ id: string; medicineId: string; createdAt: Date }>>(Prisma.sql`
    SELECT id, "medicineId", "createdAt" ${batches}
    ORDER BY id COLLATE "C"
  `);
}

/**
 * DEV-965: `branchIds` limits the trace to those branches; it is omitted only for a
 * caller who may see every branch of the organization. An empty list reads nothing.
 */
export async function recallTrace(
  db: ScopedDb,
  organizationId: string,
  recallNoticeId: string,
  branchIds?: readonly string[]
) {
  const notice = await db.pharmacyRecallNotice.findFirst({
    where: { id: recallNoticeId, organizationId },
  });
  if (!notice) throw new PharmacyInventoryError('NOT_FOUND');
  if (branchIds?.length === 0) return [];
  const branchFilter = branchIds
    ? Prisma.sql` AND l."branchId" IN (${Prisma.join(branchIds)})`
    : Prisma.empty;
  return db.$queryRaw<
    Array<{
      branchId: string;
      inventoryLotId: string;
      disposition: string;
      units: number;
      soldUnits: number;
    }>
  >(
    // soldUnits is lot-level, so it repeats on each disposition row of a lot.
    // It counts only stock that actually left with a customer: a SALE movement
    // that has been reversed (a voided draft restores its stock) or that is
    // still held by a sale that never completed (OPEN, HELD, VOID) is not sold.
    // A SALE movement with no sale line behind it is kept, so the recall trace
    // never under-reports stock that left the shelf.
    Prisma.sql`SELECT l."branchId",l.id AS "inventoryLotId",b.disposition::text,SUM(b."onHandUnits")::int AS units,COALESCE((SELECT -SUM(m."quantityUnits") FROM "pharmacy_stock_movements" m WHERE m."organizationId"=l."organizationId" AND m."inventoryLotId"=l.id AND m.kind='SALE' AND NOT EXISTS (SELECT 1 FROM "pharmacy_stock_movements" r WHERE r."organizationId"=m."organizationId" AND r."reversesMovementId"=m.id) AND NOT EXISTS (SELECT 1 FROM "pharmacy_sale_line_allocations" a JOIN "pharmacy_sale_lines" sl ON sl."organizationId"=a."organizationId" AND sl.id=a."saleLineId" JOIN "pharmacy_sales" s ON s."organizationId"=sl."organizationId" AND s.id=sl."saleId" WHERE a."organizationId"=m."organizationId" AND a."stockMovementId"=m.id AND s.status<>'COMPLETED')),0)::int AS "soldUnits" FROM "pharmacy_inventory_lots" l JOIN "pharmacy_manufacturing_batches" mb ON mb.id=l."manufacturingBatchId" JOIN "pharmacy_stock_balances" b ON b."inventoryLotId"=l.id AND b."organizationId"=l."organizationId" WHERE l."organizationId"=${organizationId} AND (${notice.batchId}::text IS NULL OR mb.id=${notice.batchId}) AND (${notice.medicineId}::text IS NULL OR mb."medicineId"=${notice.medicineId})${branchFilter} GROUP BY l."organizationId",l."branchId",l.id,b.disposition`
  );
}

export async function acknowledgeRecall(db: ScopedDb, scope: LedgerScope, noticeId: string) {
  // Closing and acknowledging a notice both take this row lock. The status
  // check and immutable acknowledgement insert therefore form one atomic
  // decision in the caller's transaction.
  const [lockedNotice] = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT id
    FROM "pharmacy_recall_notices"
    WHERE id = ${noticeId} AND "organizationId" = ${scope.organizationId}
    FOR UPDATE
  `);
  if (!lockedNotice) throw new PharmacyInventoryError('INVALID_STATE', RECALL_NOT_OPEN_REFUSAL);
  const notice = await db.pharmacyRecallNotice.findFirst({
    where: { id: noticeId, organizationId: scope.organizationId, status: 'OPEN' },
  });
  if (!notice) throw new PharmacyInventoryError('INVALID_STATE', RECALL_NOT_OPEN_REFUSAL);
  const affectedLot = await db.pharmacyInventoryLot.findFirst({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      ...(notice.batchId
        ? { manufacturingBatchId: notice.batchId }
        : { batch: { medicineId: notice.medicineId! } }),
    },
    select: { id: true },
  });
  // A batch recall also reaches a branch that holds only untracked stock of the medicine: the
  // recall screen lists it, so it must be able to acknowledge it (same rule as that list).
  if (
    !affectedLot &&
    !(await recallUntrackedBranchIds(db, scope.organizationId, notice, [scope.branchId])).length
  )
    throw new PharmacyInventoryError('INVALID_STATE', RECALL_NOTHING_HERE_REFUSAL);
  // A repeat acknowledgement is refused by the unique (notice, branch) constraint, which the
  // router reports as CONFLICT exactly as before; the screen words it (recallStateRefusal).
  return db.pharmacyRecallAcknowledgement.create({
    data: {
      organizationId: scope.organizationId,
      recallNoticeId: noticeId,
      branchId: scope.branchId,
      actorId: scope.actorId,
    },
  });
}

export async function closeRecall(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'actorId'>,
  noticeId: string
) {
  // Recall closure is organization-wide. Branch-narrowed RLS must not hide
  // holdings or acknowledgements used to authorize it.
  const [binding] = await db.$queryRaw<Array<{ branchId: string | null }>>(
    Prisma.sql`SELECT NULLIF(current_setting('app.current_branch_id', true), '') AS "branchId"`
  );
  if (!binding || binding.branchId !== null) throw new PharmacyInventoryError('INVALID_STATE');
  await lockRecallAuthority(db, scope.organizationId);
  await lockClosingDrapRecall(db, scope.organizationId, noticeId);
  const [lockedNotice] = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT id
    FROM "pharmacy_recall_notices"
    WHERE id = ${noticeId} AND "organizationId" = ${scope.organizationId}
    FOR UPDATE
  `);
  if (!lockedNotice) throw new PharmacyInventoryError('INVALID_STATE');
  const notice = await db.pharmacyRecallNotice.findFirst({
    where: { id: noticeId, organizationId: scope.organizationId, status: 'OPEN' },
    include: { acknowledgements: true },
  });
  if (!notice) throw new PharmacyInventoryError('INVALID_STATE');
  // Recall creation and closure serialize on the affected batches. Lock before
  // checking acknowledgements and holdings so closure uses a consistent scope.
  const lockedBatches = await lockRecallBatches(db, scope.organizationId, notice);
  if (!lockedBatches.length) throw new PharmacyInventoryError('INVALID_STATE');
  // G93: then the affected lots (the lot class follows the batch class in the
  // global order), ascending id, organization-wide like this decision. A sale,
  // transfer or adjustment that holds a lot finishes before the acknowledgement
  // and holdings checks below read it, and one that starts later sees the batch
  // state this transaction leaves.
  await lockStockRowsFrom(
    db,
    scope.organizationId,
    Prisma.sql`SELECT lot.id AS "inventoryLotId"
      FROM "pharmacy_inventory_lots" lot
      WHERE lot."organizationId" = ${scope.organizationId}
        AND lot."manufacturingBatchId" IN (${Prisma.join(lockedBatches.map(({ id }) => id))})`,
    { lot: 'update' }
  );
  // RC3: only an ACTIVE branch has to acknowledge. Nobody can acknowledge for an inactive branch
  // (it is refused as unknown), so counting one would keep the recall open forever. The person
  // closing still has to reach every active branch the recall touches (checked by the caller).
  const activeBranch = { branch: { organizationId: scope.organizationId, active: true } };
  const affectedLots = {
    organizationId: scope.organizationId,
    ...activeBranch,
    ...(notice.batchId
      ? { manufacturingBatchId: notice.batchId }
      : { batch: { medicineId: notice.medicineId! } }),
  };
  const acknowledgedBranches = new Set(notice.acknowledgements.map(({ branchId }) => branchId));
  // The one list the recall screen also reads: holding branches plus branches with untracked stock
  // (on hand or already quarantined), active ones only.
  const mustAcknowledge = await recallBranchesToAcknowledge(db, scope.organizationId, notice);
  if ([...mustAcknowledge].some((branchId) => !acknowledgedBranches.has(branchId)))
    throw new PharmacyInventoryError('INVALID_STATE');
  if (!acknowledgedBranches.size) {
    // A registered batch can be recalled before receipt. No branch can
    // acknowledge it then. Historical lots, including disposed stock, still
    // require acknowledgement even when their current balances are zero.
    const affectedLot = await db.pharmacyInventoryLot.findFirst({
      where: affectedLots,
      select: { id: true },
    });
    if (affectedLot) throw new PharmacyInventoryError('INVALID_STATE');
  }
  // Closing the notice does not release any batch or change stock disposition.
  return db.pharmacyRecallNotice.update({
    where: { id: notice.id },
    data: { status: 'CLOSED', closedById: scope.actorId, closedAt: new Date() },
  });
}

export async function reserveSupplierClaim(
  db: ScopedDb,
  scope: LedgerScope,
  input: { inventoryLotId: string; reservedUnits: number; returnBy: Date }
) {
  assertPositive(input.reservedUnits);
  // Serialize against sales, transfers and purchase returns: lock EVERY AVAILABLE
  // balance row of the lot (the same rows sale allocation and purchase returns
  // lock) FOR UPDATE in key (stockLocationId) order, exactly like purchase returns, then measure availability from the locked rows.
  // SHARE on the batch excludes recall updates while remaining compatible with
  // checkout's batch safety check after it has already locked the balances.
  // The caller must keep this lock and the check/create below in one transaction.
  // DEV-825: batch (SHARE) then balances, in the global order, then a fresh read.
  const lotBalances = Prisma.sql`
    FROM "pharmacy_stock_balances" b
    JOIN "pharmacy_inventory_lots" l
      ON l.id = b."inventoryLotId" AND l."organizationId" = b."organizationId"
    JOIN "pharmacy_manufacturing_batches" mb
      ON mb.id = l."manufacturingBatchId" AND mb."organizationId" = l."organizationId"
    WHERE b."organizationId" = ${scope.organizationId}
      AND b."branchId" = ${scope.branchId}
      AND l."branchId" = ${scope.branchId}
      AND b."inventoryLotId" = ${input.inventoryLotId}
      AND b."disposition" = 'AVAILABLE'`;
  await lockStockRowsFrom(
    db,
    scope.organizationId,
    Prisma.sql`SELECT mb.id AS "batchId", b."branchId", b."inventoryLotId", b."stockLocationId",
      b."disposition"::text AS "disposition" ${lotBalances}`,
    { batch: 'share', balance: true }
  );
  const locked = await db.$queryRaw<Array<{ onHandUnits: number; state: string }>>(Prisma.sql`
    SELECT b."onHandUnits", mb.state::text ${lotBalances}
  `);
  if (locked.some((row) => row.state !== 'ACTIVE'))
    throw new PharmacyInventoryError('BLOCKED_STOCK');
  const onHand = locked.reduce((total, row) => total + Number(row.onHandUnits), 0);
  const already = await db.pharmacySupplierClaim.aggregate({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      inventoryLotId: input.inventoryLotId,
      status: 'RESERVED',
    },
    _sum: { reservedUnits: true },
  });
  if (onHand - (already._sum.reservedUnits ?? 0) < input.reservedUnits)
    throw new PharmacyInventoryError('INSUFFICIENT_STOCK');
  // DEV-957: units set aside for an offline counter are not claimed for the supplier.
  await assertNotHeldForCounter(
    db,
    scope,
    { inventoryLotId: input.inventoryLotId },
    {
      freeUnits: onHand - (already._sum.reservedUnits ?? 0),
      units: input.reservedUnits,
      action: 'reserved for the supplier',
    }
  );
  return db.pharmacySupplierClaim.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      inventoryLotId: input.inventoryLotId,
      reservedUnits: input.reservedUnits,
      returnBy: input.returnBy,
      createdById: scope.actorId,
    },
  });
}

/**
 * Money and unit totals come back from PostgreSQL as bigint so a large branch cannot overflow
 * int4. A total beyond Number.MAX_SAFE_INTEGER cannot be represented exactly, so it is refused
 * rather than rounded.
 */
export function exactSafeNumber(value: bigint, what: string): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER))
    throw new RangeError(`${what} ${value} exceeds the largest exactly representable integer.`);
  return Number(value);
}

export async function nearExpiryBoard(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>,
  at: Date,
  timeZone?: string | null
) {
  // Windows are whole calendar days on the organisation's clock (see near-expiry-alerts.ts),
  // counted from the last sellable instant (expiresAt - 1 ms, because expiresAt is the exclusive
  // boundary). A lot printed to expire today is 0 days away and in every window; a lot with
  // expiresAt <= at is expired and sale-blocked and is in none. The plain range on expiresAt is a
  // superset window so an index can narrow the rows before the exact calendar-day predicate.
  const zone = workspaceTimezone(timeZone);
  // Batches are bounded once to the widest (180 day) window; each window is then a FILTER over
  // that set. Both joins carry organisation and branch, so no other tenant's or branch's row
  // can reach a bucket even if a key were ever reused.
  const rows = await db.$queryRaw<
    Array<{
      bucketDays: number;
      units: bigint;
      valueAtRiskMinor: bigint;
      withinSupplierReturnWindow: boolean;
    }>
  >(
    Prisma.sql`WITH windows(days) AS (VALUES (30),(60),(90),(180)), scoped AS (SELECT ((((mb."expiresAt" - interval '1 millisecond') AT TIME ZONE 'UTC') AT TIME ZONE ${zone})::date - ((${at}::timestamp AT TIME ZONE 'UTC') AT TIME ZONE ${zone})::date) AS "daysLeft", b."onHandUnits"::bigint AS units, b."onHandUnits"::bigint*l."unitCostMinor"::bigint AS value, EXISTS(SELECT 1 FROM "pharmacy_supplier_claims" c WHERE c."organizationId"=l."organizationId" AND c."branchId"=l."branchId" AND c."inventoryLotId"=l.id AND c.status='RESERVED' AND c."returnBy">=${at}::timestamp) AS claimed FROM "pharmacy_manufacturing_batches" mb JOIN "pharmacy_inventory_lots" l ON l."organizationId"=mb."organizationId" AND l."manufacturingBatchId"=mb.id AND l."branchId"=${scope.branchId} LEFT JOIN "pharmacy_stock_balances" b ON b."organizationId"=l."organizationId" AND b."branchId"=l."branchId" AND b."inventoryLotId"=l.id AND b.disposition='AVAILABLE' WHERE mb."organizationId"=${scope.organizationId} AND mb."expiresAt">${at}::timestamp AND mb."expiresAt"<=(${at}::timestamp+make_interval(days=>182)) AND ((((mb."expiresAt" - interval '1 millisecond') AT TIME ZONE 'UTC') AT TIME ZONE ${zone})::date - ((${at}::timestamp AT TIME ZONE 'UTC') AT TIME ZONE ${zone})::date) BETWEEN 0 AND 180) SELECT w.days AS "bucketDays",COALESCE(SUM(s.units) FILTER (WHERE s."daysLeft"<=w.days),0)::bigint AS units,COALESCE(SUM(s.value) FILTER (WHERE s."daysLeft"<=w.days),0)::bigint AS "valueAtRiskMinor",COALESCE(bool_or(s.claimed) FILTER (WHERE s."daysLeft"<=w.days),false) AS "withinSupplierReturnWindow" FROM windows w LEFT JOIN scoped s ON true GROUP BY w.days ORDER BY w.days`
  );
  return rows.map((row) => ({
    bucketDays: Number(row.bucketDays),
    units: exactSafeNumber(row.units, 'Near-expiry units'),
    valueAtRiskMinor: exactSafeNumber(row.valueAtRiskMinor, 'Near-expiry value at risk (paisa)'),
    withinSupplierReturnWindow: row.withinSupplierReturnWindow,
  }));
}
