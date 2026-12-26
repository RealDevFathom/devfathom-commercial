/**
 * PH-INV / INV-01..04 — the stock ledger service.
 *
 * The only writer of `pharmacy_stock_movements`. Everything downstream of a
 * movement (the on-hand projection, the non-negative balance, the arrangement
 * reconciliation, the unreceived-stock refusal) is enforced by the migration's
 * trigger, so this module is responsible for the decisions a trigger cannot
 * make: which lots are candidates, which one FEFO picks, what evidence an
 * override needs, and how the emergency path records a shortfall.
 *
 * CONCURRENCY (INV-02 acceptance: "concurrent sale of last units never
 * oversells"). `allocateForSale` locks the candidate balance rows FOR UPDATE in
 * one deterministically ordered statement before it plans, so two counters
 * racing for the same last unit serialize: the loser re-reads the post-commit
 * balance and refuses. The non-negative CHECK on the projection is the backstop
 * behind that lock, not the primary mechanism — a caller that skipped the lock
 * would still be unable to push a balance below zero.
 */
import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { recallForIncomingBatch, holdReceivedDrapUnits } from './drap-recall-stock';
import { lockReceiptRecallScope } from './drap-recall-lock';
import { lockStockBalances, lockStockRowsFrom } from './stock-lock-order';
import { counterSetAsidesInForce } from './offline-cash-selling';
import { counterStockReservationReader } from './counter-stock-holds';
import { countableDosageForm } from './countable-dosage-form';

import {
  arrangementFor,
  assertArrangementReconciles,
  assertColdChainStorage,
  blockReasonFor,
  planAllocation,
  planBreakPack,
  PharmacyInventoryError,
} from './inventory';
import type {
  Allocation,
  AllocationCandidate,
  AllocationScope,
  BatchState,
  BlockReason,
  StockDisposition,
} from './inventory';
import { reconcileQuarantineHolds, recordQuarantineHold } from './quarantine-holds';
import {
  MIS_SIZED_LOT_REASON,
  fitCounterPackAllocation,
  saleLineLotFits,
  saleLineServableUnits,
  type SaleLineLotFit,
  type SaleLineSize,
  type SaleUnitKind,
} from './counter-pricing';

export type LedgerScope = {
  organizationId: string;
  branchId: string;
  actorId: string;
};

type CandidateRow = {
  wholePackOnly?: boolean;
  /** The received pack's dosage form; `countableDosageForm` decides whether it may open. */
  packDosageForm?: string | null;
  inventoryLotId: string;
  stockLocationId: string;
  organizationId: string;
  branchId: string;
  batchState: BatchState;
  disposition: StockDisposition;
  expiresAt: Date | null;
  receivedAt: Date | null;
  availableUnits: number;
  unitsPerPack: number;
  /** The level the lot was received against (T3e mis-sized lot check). */
  packLevelId?: string | null;
  sealedPacks: number;
  looseUnits: number;
};

/**
 * Normalise a printed expiry to the instant the stock becomes expired. A
 * MONTH-precision expiry ("06/2027") is good through that whole month, so it
 * expires at the first instant of the next one; a DAY-precision expiry is good
 * through its day. Printed pharmacy dates are Pakistan-local calendar dates,
 * so their exclusive boundary is midnight in Asia/Karachi (UTC+05:00), not
 * midnight UTC. Pakistan does not observe daylight saving time. Storing the
 * exclusive instant is what lets INV-03 decide expiry with one comparison and
 * never sell into an expiry period.
 */
export function expiryInstant(printed: Date, precision: 'DAY' | 'MONTH'): Date {
  return precision === 'MONTH'
    ? new Date(Date.UTC(printed.getUTCFullYear(), printed.getUTCMonth() + 1, 1, -5))
    : new Date(
        Date.UTC(printed.getUTCFullYear(), printed.getUTCMonth(), printed.getUTCDate() + 1, -5)
      );
}

/**
 * Normalise an already-exclusive expiry boundary, not a printed date. Before
 * PR #84 these were stored at UTC midnight; shift only that legacy boundary.
 * PKT boundaries (19:00 UTC) and other instants must not move on repeated reads.
 * Keep this predicate in sync with the PKT backfill migration.
 */
export function normalizeExpiryBoundary(expiresAt: Date): Date {
  return expiresAt.getTime() % (24 * 60 * 60 * 1000) === 0
    ? new Date(expiresAt.getTime() - 5 * 60 * 60 * 1000)
    : expiresAt;
}

/**
 * DEV-957 phase 2: units a manager set aside for an enrolled counter to sell offline
 * (OFF-03 device lot quotas), still open and unsold. Online selling, reserved order
 * hand-over and transfers treat them as taken, so a unit promised to a counter is
 * never sold twice. Read in the same fresh statement as the claims and reservations,
 * after the candidate balances are locked: a grant locks that balance row before it
 * sums (guard_pharmacy_device_lot_quota) and an offline replay consumes its own quota
 * while holding the same locks, so every reader sees a settled figure. A replay
 * consumes its quota before it allocates, so its own units are no longer held when
 * its line is planned.
 */
// Review round 2: only while offline cash selling is in force for the organisation
// (`counterSetAsidesInForce`). While it is off a set-aside can never be sold offline, so
// open ones are ignored here, never deleted.
export const DEVICE_QUOTA_HELD = Prisma.sql`CASE WHEN balance."disposition" = 'AVAILABLE' THEN COALESCE((
    SELECT SUM(quota."quotaUnits" - quota."consumedUnits") FROM "pharmacy_device_lot_quotas" quota
    WHERE quota."organizationId" = balance."organizationId"
      AND quota."branchId" = balance."branchId"
      AND quota."inventoryLotId" = balance."inventoryLotId"
      AND quota."stockLocationId" = balance."stockLocationId"
      AND quota."releasedAt" IS NULL
  ), 0) ELSE 0 END`;

function candidateColumns(counterHolds: boolean) {
  return Prisma.sql`
  balance."inventoryLotId"    AS "inventoryLotId",
  balance."stockLocationId"   AS "stockLocationId",
  balance."organizationId"    AS "organizationId",
  balance."branchId"          AS "branchId",
  batch."state"::text         AS "batchState",
  balance."disposition"::text AS "disposition",
  batch."expiresAt"           AS "expiresAt",
  lot."receivedAt"            AS "receivedAt",
  (balance."onHandUnits" - COALESCE((
    SELECT SUM(claim."reservedUnits") FROM "pharmacy_supplier_claims" claim
    WHERE claim."organizationId" = balance."organizationId"
      AND claim."branchId" = balance."branchId"
      AND claim."inventoryLotId" = balance."inventoryLotId"
      AND claim."status" = 'RESERVED'
  ), 0) - COALESCE((
    SELECT SUM(reservation."reservedUnits") FROM "pharmacy_restock_reservations" reservation
    WHERE reservation."organizationId" = balance."organizationId"
      AND reservation."branchId" = balance."branchId"
      AND reservation."inventoryLotId" = balance."inventoryLotId"
      AND reservation."stockLocationId" = balance."stockLocationId"
      AND reservation."status" = 'RESERVED'
  ), 0) - ${counterHolds ? DEVICE_QUOTA_HELD : Prisma.sql`0`}) AS "availableUnits",
  lot."unitsPerPack"          AS "unitsPerPack",
  lot."packLevelId"           AS "packLevelId",
  balance."sealedPacks"       AS "sealedPacks",
  balance."looseUnits"        AS "looseUnits"`;
}

const CANDIDATE_JOINS = Prisma.sql`
  FROM "pharmacy_stock_balances" balance
  JOIN "pharmacy_inventory_lots" lot
    ON lot."id" = balance."inventoryLotId" AND lot."organizationId" = balance."organizationId"
  JOIN "pharmacy_manufacturing_batches" batch
    ON batch."id" = lot."manufacturingBatchId" AND batch."organizationId" = lot."organizationId"`;

/**
 * Every (lot, location, disposition) bucket holding stock of `medicineId` in
 * this branch, blocked ones INCLUDED.
 *
 * Blocked buckets are deliberately not filtered in SQL: INV-03 requires the
 * refusal to name its reason, and a query that never returns recalled stock
 * cannot report that recalled stock was why nothing could be sold.
 *
 * @param lock take a row lock on each candidate balance, in the global balance
 * key order (stock-lock-order.ts), for the remainder of the caller's transaction.
 */
async function loadCandidates(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>,
  medicineId: string,
  lock: boolean,
  counterHolds: boolean,
  isCounterSale = false
): Promise<CandidateRow[]> {
  // One catalogue lookup for the medicine in the post-lock snapshot. Inventory
  // previews and operations that cannot open counter packs need no catalogue read.
  const packPolicy = isCounterSale
    ? Prisma.sql`,
    (SELECT "wholePackOnly" FROM pharmacy_medicines WHERE id = ${medicineId}
      AND "organizationId" = ${scope.organizationId}) AS "wholePackOnly",
    (SELECT p."dosageForm" FROM pharmacy_pack_levels pl JOIN pharmacy_presentations p
      ON p.id=pl."presentationId" AND p."organizationId"=pl."organizationId"
      WHERE pl.id=lot."packLevelId" AND pl."organizationId"=lot."organizationId"
        AND p."medicineId"=batch."medicineId") AS "packDosageForm"`
    : Prisma.empty;
  const query = Prisma.sql`
    SELECT ${candidateColumns(counterHolds)}${packPolicy}
    ${CANDIDATE_JOINS}
    WHERE balance."organizationId" = ${scope.organizationId}
      AND balance."branchId" = ${scope.branchId}
      AND batch."medicineId" = ${medicineId}
      AND balance."onHandUnits" > 0
      AND (balance."onHandUnits" - COALESCE((
        SELECT SUM(claim."reservedUnits") FROM "pharmacy_supplier_claims" claim
        WHERE claim."organizationId" = balance."organizationId"
          AND claim."branchId" = balance."branchId"
          AND claim."inventoryLotId" = balance."inventoryLotId"
          AND claim."status" = 'RESERVED'
      ), 0) - COALESCE((
        SELECT SUM(reservation."reservedUnits") FROM "pharmacy_restock_reservations" reservation
        WHERE reservation."organizationId" = balance."organizationId"
          AND reservation."branchId" = balance."branchId"
          AND reservation."inventoryLotId" = balance."inventoryLotId"
          AND reservation."stockLocationId" = balance."stockLocationId"
          AND reservation."status" = 'RESERVED'
      ), 0) - ${counterHolds ? DEVICE_QUOTA_HELD : Prisma.sql`0`}) > 0
    ORDER BY batch."expiresAt" ASC NULLS LAST, lot."receivedAt" ASC NULLS FIRST,
             balance."inventoryLotId" ASC, balance."stockLocationId" ASC`;

  // The lock covers the projection rows only. The joined lot and batch rows are
  // read-only here, and locking a batch would serialize every other branch
  // holding the same batch. DEV-825: the balances are locked in the global
  // in-class key order (stock-lock-order.ts), not FEFO order, so a void, a
  // reversal or a goods-in correction locking the same rows cannot invert it.
  if (!lock) return db.$queryRaw<CandidateRow[]>(query);
  // Restock reservations require branch scope. Validate before locking and bind
  // only the fresh availability read, including both reservation subqueries.
  const readReservations = isCounterSale
    ? await counterStockReservationReader(db, scope.branchId)
    : null;
  // Lock first, then read availability in a SEPARATE statement. Under READ
  // COMMITTED a locking SELECT that waits keeps its original statement
  // snapshot for the claim/reservation subqueries, so a supplier claim that
  // committed while we waited would be invisible and its units sellable.
  // The availability read takes a fresh snapshot after every lock is held.
  await lockSaleCandidates(db, scope, [medicineId]);
  if (readReservations) return readReservations<CandidateRow>(query);
  return db.$queryRaw<CandidateRow[]>(query);
}

/**
 * Lock every stocked balance a counter sale of `medicineIds` could allocate
 * from, in the global balance key order (stock-lock-order.ts). A transaction
 * that adds several lines (offline replay) calls this for all of them first, so
 * the per-line allocations only re-enter locks it already holds.
 */
export async function lockSaleCandidates(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>,
  medicineIds: readonly string[]
) {
  if (medicineIds.length === 0) return;
  await lockStockRowsFrom(
    db,
    scope.organizationId,
    Prisma.sql`
    SELECT balance."branchId", balance."inventoryLotId", balance."stockLocationId",
           balance."disposition"::text AS "disposition"
    ${CANDIDATE_JOINS}
    WHERE balance."organizationId" = ${scope.organizationId}
      AND balance."branchId" = ${scope.branchId}
      AND batch."medicineId" IN (${Prisma.join([...medicineIds])})
      AND balance."onHandUnits" > 0`,
    { balance: true }
  );
}

/**
 * DEV-977B: lock every balance of `medicineId` at the branch, stocked or not, in the global key
 * order. A bill line's change gives the old line's stock back (writing its balances) and then
 * allocates the new quantity from the stocked candidates; locking the whole set first, in one
 * ordered statement, means neither step can lock a balance out of order against a concurrent
 * sale of the same medicine.
 */
export async function lockMedicineBalances(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>,
  medicineId: string
) {
  await lockStockRowsFrom(
    db,
    scope.organizationId,
    Prisma.sql`
    SELECT balance."branchId", balance."inventoryLotId", balance."stockLocationId",
           balance."disposition"::text AS "disposition"
    ${CANDIDATE_JOINS}
    WHERE balance."organizationId" = ${scope.organizationId}
      AND balance."branchId" = ${scope.branchId}
      AND batch."medicineId" = ${medicineId}`,
    { balance: true }
  );
}

function toCandidate(row: CandidateRow): AllocationCandidate {
  return {
    inventoryLotId: row.inventoryLotId,
    stockLocationId: row.stockLocationId,
    organizationId: row.organizationId,
    branchId: row.branchId,
    batchState: row.batchState,
    disposition: row.disposition,
    expiresAt: row.expiresAt,
    receivedAt: row.receivedAt,
    availableUnits: Number(row.availableUnits),
  };
}

/**
 * DEV-66: of `inventoryLotIds`, the lots this branch could sell now: an AVAILABLE balance
 * whose units, net of supplier claims and customer restock reservations (the allocation
 * rule above), are above zero. Read only, one query for every lot.
 */
export async function lotsWithNetAvailableStock(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>,
  inventoryLotIds: readonly string[]
): Promise<Set<string>> {
  if (!inventoryLotIds.length) return new Set();
  const holds = await counterSetAsidesInForce(db, scope.organizationId);
  const rows = await db.$queryRaw<Array<{ inventoryLotId: string; availableUnits: unknown }>>`
    SELECT ${candidateColumns(holds)}
    ${CANDIDATE_JOINS}
    WHERE balance."organizationId" = ${scope.organizationId}
      AND balance."branchId" = ${scope.branchId}
      AND balance."inventoryLotId" = ANY(${[...inventoryLotIds]}::text[])
      AND balance."disposition" = 'AVAILABLE'
      AND balance."onHandUnits" > 0`;
  return new Set(
    rows.filter((row) => Number(row.availableUnits) > 0).map((row) => row.inventoryLotId)
  );
}

/** Read-only ledger evidence, net of supplier claims and customer restock reservations. */
export async function loadStockCandidatesForRead(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>,
  medicineId: string
): Promise<AllocationCandidate[]> {
  const holds = await counterSetAsidesInForce(db, scope.organizationId);
  return (await loadCandidates(db, scope, medicineId, false, holds)).map(toCandidate);
}

export type ReceiveLotInput = {
  manufacturingBatchId: string;
  packLevelId: string;
  stockLocationId: string;
  unitsPerPack: number;
  supplierName: string;
  supplierInvoiceRef: string;
  unitCostMinor: number;
  printedMrpMinor: number;
  /** UR1: null only for an untracked lot, which carries no batch and no expiry. */
  receivedExpiresAt: Date | null;
  receivedExpiryPrecision: 'DAY' | 'MONTH' | null;
  /** UR1: received below box level with no batch or expiry, by design. */
  untracked?: boolean;
  /**
   * Canonical units accepted onto the shelf. Zero posts no AVAILABLE movement
   * at all, which is what a wholly rejected delivery looks like.
   */
  quantityUnits: number;
  acceptedDisposition?: 'AVAILABLE' | 'WAREHOUSE_RECEIVING';
  idempotencyKey: string;
  /** Omit to book goods that have not arrived: the lot stays unreceived. */
  receivedAt?: Date;
  /**
   * PUR-04: units refused at the door. They belong to this same lot — same
   * batch, same invoice, same landed cost — but are posted to a quarantine or
   * returns location and never to AVAILABLE, so rejected goods can never be
   * sold while the exception they raised is still open.
   */
  quarantine?: {
    units: number;
    stockLocationId: string;
    idempotencyKey: string;
    reason: string;
  };
};

/**
 * INV-01: create the receipt-specific lot and post its opening RECEIPT.
 *
 * Both writes belong to the caller's transaction. Omitting `receivedAt` books
 * the lot without a receipt movement — unreceived stock, which the ledger
 * trigger then refuses to move at all (INV-03).
 *
 * A delivery that was partly refused posts two RECEIPT movements against the
 * one lot: the accepted units to AVAILABLE and the rejected units to
 * QUARANTINE. They are separate buckets of the same lot (§8A invariant 18 —
 * quarantine can apply to part of one inventory lot), so the rejected units are
 * visible, counted and unsellable rather than absent from the books.
 */
export async function receiveLot(db: ScopedDb, scope: LedgerScope, input: ReceiveLotInput) {
  const batch = await db.pharmacyManufacturingBatch.findFirst({
    where: { id: input.manufacturingBatchId, organizationId: scope.organizationId },
    include: { medicine: { select: { coldChain: true } } },
  });
  if (!batch) throw new PharmacyInventoryError('CROSS_TENANT_REFERENCE');
  if (input.receivedAt) await lockReceiptRecallScope(db, scope.organizationId, batch.medicineId);

  const receivingLocation = await assertLocationInBranch(db, scope, input.stockLocationId);
  assertColdChainStorage(batch.medicine.coldChain, receivingLocation.coldChain);
  if (input.quarantine) {
    if (!Number.isSafeInteger(input.quarantine.units) || input.quarantine.units <= 0) {
      throw new PharmacyInventoryError('INVALID_QUANTITY');
    }
    await assertLocationInBranch(db, scope, input.quarantine.stockLocationId);
  }
  if (!Number.isSafeInteger(input.quantityUnits) || input.quantityUnits < 0) {
    throw new PharmacyInventoryError('INVALID_QUANTITY');
  }
  if (input.quantityUnits === 0 && !input.quarantine) {
    throw new PharmacyInventoryError('INVALID_QUANTITY');
  }

  const receivedAt = input.receivedAt ?? null;

  const ingest = receivedAt ? await recallForIncomingBatch(db, scope, batch) : null;
  const recall = ingest?.recallNotice;
  const lot = await db.pharmacyInventoryLot.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      manufacturingBatchId: input.manufacturingBatchId,
      packLevelId: input.packLevelId,
      unitsPerPack: input.unitsPerPack,
      supplierName: input.supplierName,
      supplierInvoiceRef: input.supplierInvoiceRef,
      unitCostMinor: input.unitCostMinor,
      printedMrpMinor: input.printedMrpMinor,
      receivedExpiresAt: input.receivedExpiresAt,
      receivedExpiryPrecision: input.receivedExpiryPrecision,
      untracked: input.untracked === true,
      receivedAt,
    },
  });

  if (receivedAt === null) return { lot, movement: null, quarantineMovement: null };

  const movement =
    input.quantityUnits > 0
      ? await postReceipt(db, scope, {
          inventoryLotId: lot.id,
          stockLocationId: input.stockLocationId,
          disposition: input.acceptedDisposition ?? 'AVAILABLE',
          units: input.quantityUnits,
          unitsPerPack: input.unitsPerPack,
          idempotencyKey: input.idempotencyKey,
          occurredAt: receivedAt,
        })
      : null;

  const quarantineMovement = input.quarantine
    ? await postReceipt(db, scope, {
        inventoryLotId: lot.id,
        stockLocationId: input.quarantine.stockLocationId,
        disposition: 'QUARANTINE',
        units: input.quarantine.units,
        unitsPerPack: input.unitsPerPack,
        idempotencyKey: input.quarantine.idempotencyKey,
        occurredAt: receivedAt,
        reason: input.quarantine.reason,
      })
    : null;
  // DEV-1052: goods refused at receiving are an inventory hold, placed by the receiver.
  if (input.quarantine && quarantineMovement)
    await recordQuarantineHold(db, scope, {
      inventoryLotId: lot.id,
      stockLocationId: input.quarantine.stockLocationId,
      units: input.quarantine.units,
      authority: 'INVENTORY',
      origin: 'GOODS_IN',
      movementId: quarantineMovement.id,
      reason: input.quarantine.reason,
    });

  if (ingest && recall && movement) {
    await holdReceivedDrapUnits(db, scope, ingest.id, recall, movement);
  }
  return {
    lot,
    movement,
    quarantineMovement,
    ...(recall ? { recallReference: recall.reference } : {}),
  };
}

async function assertLocationInBranch(db: ScopedDb, scope: LedgerScope, stockLocationId: string) {
  const location = await db.pharmacyStockLocation.findFirst({
    where: { id: stockLocationId, organizationId: scope.organizationId },
  });
  if (!location) throw new PharmacyInventoryError('CROSS_TENANT_REFERENCE');
  if (location.branchId !== scope.branchId) {
    throw new PharmacyInventoryError('CROSS_BRANCH_REFERENCE');
  }
  return location;
}

async function postReceipt(
  db: ScopedDb,
  scope: LedgerScope,
  input: {
    inventoryLotId: string;
    stockLocationId: string;
    disposition: 'AVAILABLE' | 'QUARANTINE' | 'WAREHOUSE_RECEIVING';
    units: number;
    unitsPerPack: number;
    idempotencyKey: string;
    occurredAt: Date;
    reason?: string;
  }
) {
  const arrangement = arrangementFor(input.units, input.unitsPerPack);
  return db.pharmacyStockMovement.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      inventoryLotId: input.inventoryLotId,
      stockLocationId: input.stockLocationId,
      kind: 'RECEIPT',
      disposition: input.disposition,
      quantityUnits: input.units,
      sealedPackDelta: arrangement.sealedPacks,
      looseUnitDelta: arrangement.looseUnits,
      actorId: scope.actorId,
      reason: input.reason,
      idempotencyKey: input.idempotencyKey,
      occurredAt: input.occurredAt,
    },
  });
}

export type ReverseMovementsInput = {
  /** Movements to compensate, in the order the reversals should be posted. */
  movementIds: readonly string[];
  reason: string;
  at: Date;
};

/**
 * PUR-04 / §8A invariant 8: undo a posting by adding its negation, never by
 * editing it.
 *
 * Each reversal is an ADJUSTMENT that names the movement it cancels, lands in
 * the same lot, location and disposition, and carries the exact opposite
 * quantity and arrangement. The migration's trigger re-checks all of that, and
 * the balance's non-negative CHECK is what stops a receipt being reversed after
 * its stock has already been sold — the reversal fails rather than pushing the
 * shelf below zero (§8A invariant 6).
 */
export async function reverseMovements(
  db: ScopedDb,
  scope: LedgerScope,
  input: ReverseMovementsInput
) {
  const originals = [];
  for (const movementId of input.movementIds) {
    const original = await db.pharmacyStockMovement.findFirst({
      where: {
        id: movementId,
        organizationId: scope.organizationId,
        branchId: scope.branchId,
      },
    });
    if (!original) throw new PharmacyInventoryError('NOT_FOUND');
    originals.push(original);
  }
  // DEV-825: lock every balance the reversals will write, in the global key
  // order, before the first write. Writing them in movement order instead would
  // lock them in an order a concurrent sale allocation can invert.
  await lockStockBalances(db, scope, originals);

  const reversals = [];
  for (const original of originals) {
    reversals.push(
      await db.pharmacyStockMovement.create({
        data: {
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          inventoryLotId: original.inventoryLotId,
          stockLocationId: original.stockLocationId,
          kind: 'ADJUSTMENT',
          disposition: original.disposition,
          quantityUnits: -original.quantityUnits,
          sealedPackDelta: -original.sealedPackDelta,
          looseUnitDelta: -original.looseUnitDelta,
          actorId: scope.actorId,
          counterSaleId: original.counterSaleId,
          reason:
            original.counterSaleId &&
            original.kind === 'SALE' &&
            original.looseUnitDelta === original.quantityUnits
              ? `${input.reason}. Returned as open units.`
              : input.reason,
          idempotencyKey: `${original.idempotencyKey}:reversal`,
          reversesMovementId: original.id,
          occurredAt: input.at,
        },
      })
    );
    // DEV-1052: a reversed quarantine posting changes what is held; keep its owners true.
    if (original.disposition === 'QUARANTINE')
      await reconcileQuarantineHolds(
        db,
        scope,
        { inventoryLotId: original.inventoryLotId, stockLocationId: original.stockLocationId },
        { movementId: reversals[reversals.length - 1]!.id, reason: input.reason }
      );
  }
  return reversals;
}

export type AllocateForSaleInput = {
  /** Populated by the sale writer after checking the stored conversion. */
  counterSale?: {
    id: string;
    unit: 'UNIT' | 'STRIP' | 'PACK';
    unitsPerSaleUnit: number;
    allowPackRebalance?: boolean;
    offlineReplay?: boolean;
  };
  medicineId: string;
  /** A shelf scan constrains the result; it never grants a FEFO override. */
  expectedInventoryLotId?: string;
  requiredUnits: number;
  at: Date;
  idempotencyKeyPrefix: string;
  override?: { inventoryLotId: string; reason: string; approvalPolicy: string };
  /**
   * §8A invariant 6. When the branch cannot cover the quantity, allocate what
   * safely exists and record a PENDING discrepancy for the rest, instead of
   * driving a balance negative. Off by default: a normal sale refuses outright.
   */
  emergency?: { reason: string };
  /**
   * T3e: canonical units in one sale unit of the line. With `packLevelId` and `saleUnit`
   * it decides which lots may serve the line (`saleLineLotFits`): a lot received at the
   * wrong pack size (`isMisSizedLot`) serves only a line at its own level and frozen size,
   * in whole sealed packs. When these are absent (the inventory allocation procedure) a
   * mis-sized lot is skipped. No lot is ever rewritten.
   */
  canonicalUnitsPerSaleUnit?: number;
  /** T3e review 3: the pack level the line sells at. */
  packLevelId?: string;
  /** T3e review 3: the line's sale unit (PACK, STRIP or UNIT). */
  saleUnit?: SaleUnitKind;
};

const saleLineLevelSelect = {
  id: true,
  presentationId: true,
  level: true,
  unitsPerParent: true,
  parentPackLevelId: true,
  effectiveFrom: true,
  effectiveTo: true,
  versionGroupId: true,
  presentation: { select: { presentation: true, dosageForm: true } },
} as const;

export type SaleLineLevel = Prisma.PackLevelGetPayload<{ select: typeof saleLineLevelSelect }>;

/** Every level of every presentation that owns one of `ids` (the rule's stored input). */
export async function loadSaleLineLevels(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId'>,
  ids: readonly string[]
): Promise<SaleLineLevel[]> {
  if (!ids.length) return [];
  return db.packLevel.findMany({
    where: {
      organizationId: scope.organizationId,
      presentation: {
        organizationId: scope.organizationId,
        packLevels: { some: { organizationId: scope.organizationId, id: { in: [...ids] } } },
      },
    },
    select: saleLineLevelSelect,
  });
}

/** From a preloaded set, the same levels `loadSaleLineLevels` would return for `ids`. */
async function levelsForSaleLine(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId'>,
  ids: readonly string[],
  preloaded?: readonly SaleLineLevel[]
): Promise<SaleLineLevel[]> {
  if (!preloaded) return loadSaleLineLevels(db, scope, ids);
  const wanted = new Set(ids);
  const presentations = new Set(
    preloaded.filter((level) => wanted.has(level.id)).map((level) => level.presentationId)
  );
  return preloaded.filter((level) => presentations.has(level.presentationId));
}

/**
 * T3e review 3: how each of `lots` may serve `line`, by THE rule (`saleLineLotFits`),
 * read from the stored levels of every presentation the line and the lots belong to.
 * Read only: it never rewrites a lot.
 */
export async function saleLineLotFitsFor(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId'>,
  line: SaleLineSize,
  lots: readonly { inventoryLotId: string; packLevelId?: string | null; unitsPerPack: number }[],
  at: Date,
  preloadedLevels?: readonly SaleLineLevel[]
): Promise<Map<string, { fit: SaleLineLotFit; misSized: boolean; samePresentation: boolean }>> {
  const ids = [
    ...new Set(
      [line.packLevelId, ...lots.map((lot) => lot.packLevelId)].filter((id): id is string =>
        Boolean(id)
      )
    ),
  ];
  const levels = await levelsForSaleLine(db, scope, ids, preloadedLevels);
  const fits = saleLineLotFits({
    packLevels: levels,
    presentations: new Map(levels.map((level) => [level.presentationId, level.presentation])),
    line,
    lots,
    at,
  });
  // T3g: a mis-sized lot of ANOTHER presentation of the medicine (e.g. syrup, for a tablet
  // line) says nothing about this line's shortfall, so it is not offered as the reason.
  const linePresentation = levels.find((level) => level.id === line.packLevelId)?.presentationId;
  const presentationOf = (id?: string | null) =>
    levels.find((level) => level.id === id)?.presentationId;
  return new Map(
    lots.map((lot, index) => [
      lot.inventoryLotId,
      {
        ...fits[index]!,
        samePresentation:
          linePresentation === undefined ||
          presentationOf(lot.packLevelId) === undefined ||
          presentationOf(lot.packLevelId) === linePresentation,
      },
    ])
  );
}

/**
 * T3e review 3: the buckets of `rows` that may serve `line`. Blocked buckets
 * (`blockReasonFor`) are kept unchanged, so the existing refusal and emergency rules
 * see them first; of the safe ones, a bucket the line may not draw from is dropped and a
 * whole-packs-only bucket offers only its whole sealed packs. `misSized` says whether
 * any safe bucket was a mis-sized lot, which decides the refusal's reason.
 */
export async function saleLineBuckets<
  Row extends {
    inventoryLotId: string;
    stockLocationId: string;
    organizationId: string;
    branchId: string;
    batchState: BatchState;
    disposition: StockDisposition;
    expiresAt: Date | null;
    receivedAt: Date | null;
    availableUnits: number;
    unitsPerPack: number;
    packLevelId?: string | null;
    sealedPacks?: number;
    wholePackOnly?: boolean;
  },
>(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>,
  line: SaleLineSize,
  rows: readonly Row[],
  at: Date,
  preloadedLevels?: readonly SaleLineLevel[]
): Promise<{
  rows: Row[];
  skipped: Set<string>;
  wholePacks: Set<string>;
  misSized: boolean;
}> {
  const fits = await saleLineLotFitsFor(db, scope, line, rows, at, preloadedLevels);
  const allocationScope = { organizationId: scope.organizationId, branchId: scope.branchId, at };
  const skipped = new Set<string>();
  const wholePacks = new Set<string>();
  let misSized = false;
  const kept: Row[] = [];
  for (const row of rows) {
    const candidate = { ...row, availableUnits: Number(row.availableUnits) };
    if (blockReasonFor(candidate, allocationScope) !== null) {
      kept.push(row);
      continue;
    }
    const { fit, misSized: lotMisSized, samePresentation } = fits.get(row.inventoryLotId)!;
    if (lotMisSized && samePresentation) misSized = true;
    if (fit === null) {
      skipped.add(row.inventoryLotId);
    } else if (fit === 'WHOLE_PACKS' || row.wholePackOnly) {
      // The counter reads the current catalogue rule under lock. Exclude existing
      // loose stock before FEFO without treating a valid pack size as a mismatch.
      if (fit === 'WHOLE_PACKS') wholePacks.add(row.inventoryLotId);
      kept.push({
        ...row,
        availableUnits: saleLineServableUnits('WHOLE_PACKS', {
          unitsPerPack: row.unitsPerPack,
          sealedPacks: Number(row.sealedPacks ?? 0),
          availableUnits: candidate.availableUnits,
        }),
      });
    } else kept.push(row);
  }
  return { rows: kept, skipped, wholePacks, misSized };
}

/**
 * T3e review 3: refuse with MIS_SIZED_LOT when the named lot may not serve the line by THE
 * rule (`saleLineLotFits`). An offline counter names its lot; a sale it sealed before this
 * check existed may have sold loose units from a lot received at the wrong pack size, and
 * its replay must say so rather than be billed against another lot. Read only. A lot that
 * is not this medicine's at this branch is left to the caller's own checks.
 */
export async function assertLotServesSaleLine(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>,
  line: SaleLineSize & { inventoryLotId: string; medicineId: string },
  at: Date
): Promise<void> {
  const lot = await db.pharmacyInventoryLot.findFirst({
    where: {
      id: line.inventoryLotId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      batch: { medicineId: line.medicineId },
    },
    select: { id: true, packLevelId: true, unitsPerPack: true },
  });
  if (!lot) return;
  const fits = await saleLineLotFitsFor(
    db,
    scope,
    line,
    [{ inventoryLotId: lot.id, packLevelId: lot.packLevelId, unitsPerPack: lot.unitsPerPack }],
    at
  );
  if ((fits.get(lot.id)?.fit ?? null) === null) throw misSizedLotError();
}

function misSizedLotError() {
  return new PharmacyInventoryError('MIS_SIZED_LOT', MIS_SIZED_LOT_REASON);
}

export type AllocateForSaleResult = {
  allocations: readonly Allocation[];
  recommendedLotId: string | null;
  blocked: ReadonlyArray<{ inventoryLotId: string; stockLocationId: string; reason: BlockReason }>;
  overrideId: string | null;
  discrepancyId: string | null;
  movementIds: string[];
};

/**
 * INV-02 + INV-03: allocate `requiredUnits` by FEFO and post the SALE movements.
 *
 * Must run inside the caller's transaction — the FOR UPDATE locks taken while
 * loading candidates only hold until that transaction ends.
 */
export async function allocateForSale(
  db: ScopedDb,
  scope: LedgerScope,
  input: AllocateForSaleInput
): Promise<AllocateForSaleResult> {
  const holds = await counterSetAsidesInForce(db, scope.organizationId);
  const loaded = await loadCandidates(
    db,
    scope,
    input.medicineId,
    true,
    holds,
    Boolean(input.counterSale)
  );
  // T3e review 3: only lots that may serve this line's level and size, by the one rule
  // (`saleLineLotFits`); a whole-packs-only lot offers only its sealed packs. Skipped lots
  // are never drawn and never rewritten; FEFO runs in expiry order over the rest.
  const sized = await saleLineBuckets(db, scope, saleLineOf(input), loaded, input.at);
  if (
    (input.override && sized.skipped.has(input.override.inventoryLotId)) ||
    (input.expectedInventoryLotId && sized.skipped.has(input.expectedInventoryLotId))
  )
    throw misSizedLotError();
  const rows = sized.rows;
  const byBucket = new Map(
    // Plans debit AVAILABLE only; blocked dispositions remain candidates for refusal evidence.
    // The ledger rows, not the capped plan rows: the arrangement is read from the balance.
    loaded
      .filter((row) => row.disposition === 'AVAILABLE')
      .map((row) => [`${row.inventoryLotId}:${row.stockLocationId}`, row])
  );
  const candidates = rows.map(toCandidate);
  const allocationScope = {
    organizationId: scope.organizationId,
    branchId: scope.branchId,
    at: input.at,
  };

  let plan;
  try {
    plan = planAllocation({
      candidates,
      requiredUnits: input.requiredUnits,
      scope: allocationScope,
      select: input.override && {
        inventoryLotId: input.override.inventoryLotId,
        actorId: scope.actorId,
        reason: input.override.reason,
        approvalPolicy: input.override.approvalPolicy,
      },
    });
  } catch (error) {
    const shortOfStock =
      error instanceof PharmacyInventoryError && error.reason === 'INSUFFICIENT_STOCK';
    const blockReasons = candidates.map((candidate) => blockReasonFor(candidate, allocationScope));
    if (
      shortOfStock &&
      blockReasons.every((reason) => reason !== null) &&
      blockReasons.some((reason) => reason === 'RECALLED' || reason === 'QUARANTINED')
    ) {
      throw new PharmacyInventoryError('BLOCKED_STOCK');
    }
    // T3e review 3: the lots that may serve this line cannot cover it, and a mis-sized lot
    // is on hand: refuse the whole line, never mix it with other lots or loose units.
    if (shortOfStock && !input.emergency && sized.misSized) throw misSizedLotError();
    if (shortOfStock && input.counterSale && !input.emergency) {
      const available = candidates.reduce(
        (sum, c, i) => sum + (blockReasons[i] === null ? c.availableUnits : 0),
        0
      );
      throw new PharmacyInventoryError(
        'INSUFFICIENT_STOCK',
        `There is not enough safe stock on hand for this quantity. ${available} ${available === 1 ? 'unit' : 'units'} available.`
      );
    }
    if (!shortOfStock || !input.emergency) throw error;
    return emergencyShortfall(
      db,
      scope,
      input,
      candidates,
      byBucket,
      input.emergency.reason,
      sized.wholePacks
    );
  }

  // Check under the candidate locks, before writing any movement or override.
  // A stale label selection must be rescanned, never billed against another lot.
  if (
    input.expectedInventoryLotId &&
    plan.allocations.some((part) => part.inventoryLotId !== input.expectedInventoryLotId)
  )
    throw new PharmacyInventoryError('LABEL_LOT_MISMATCH');

  let allocations: readonly Allocation[] = plan.allocations;
  if (
    input.counterSale?.allowPackRebalance &&
    input.counterSale.unit === 'PACK' &&
    input.packLevelId &&
    !input.override &&
    !input.expectedInventoryLotId &&
    !input.emergency &&
    sized.wholePacks.size === 0
  ) {
    allocations = fitCounterPackAllocation(
      plan.allocations,
      input.packLevelId,
      input.counterSale.unitsPerSaleUnit,
      (part) => byBucket.get(`${part.inventoryLotId}:${part.stockLocationId}`)
    );
  } else if (
    input.counterSale &&
    !input.counterSale.offlineReplay &&
    input.counterSale.unit !== 'PACK'
  ) {
    allocations = prioritizeOpenUnits(plan.allocations, rows, allocationScope, sized.wholePacks);
  }

  let overrideId: string | null = null;
  if (plan.override) {
    const override = await db.pharmacyAllocationOverride.create({
      data: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        actorId: plan.override.actorId,
        reason: plan.override.reason,
        approvalPolicy: plan.override.approvalPolicy,
        recommendedLotId: plan.override.recommendedLotId,
        selectedLotId: plan.override.selectedLotId,
      },
    });
    overrideId = override.id;
  }

  return {
    allocations,
    recommendedLotId: plan.recommendedLotId,
    blocked: plan.blocked,
    overrideId,
    discrepancyId: null,
    movementIds: await postSaleMovements(
      db,
      scope,
      input,
      allocations,
      byBucket,
      overrideId,
      sized.wholePacks
    ),
  };
}

function canOpenAtCounter(row: CandidateRow, wholePacks: ReadonlySet<string>) {
  return (
    countableDosageForm(row.packDosageForm) &&
    !row.wholePackOnly &&
    !wholePacks.has(row.inventoryLotId) &&
    row.unitsPerPack > 1
  );
}

/**
 * FEFO exhausts every lot except the last. Within that lot, use the open
 * units across all safe shelves before opening another pack. Keep one debit
 * per location so the allocation and its reversal point to the same balance.
 */
function prioritizeOpenUnits(
  allocations: readonly Allocation[],
  rows: readonly CandidateRow[],
  scope: AllocationScope,
  wholePacks: ReadonlySet<string>
): readonly Allocation[] {
  const lot = allocations.at(-1)?.inventoryLotId;
  if (!lot) return allocations;
  const shelves = rows
    .filter((row) => row.inventoryLotId === lot && blockReasonFor(toCandidate(row), scope) === null)
    .sort((a, b) => a.stockLocationId.localeCompare(b.stockLocationId));
  if (shelves.length < 2 || !canOpenAtCounter(shelves[0]!, wholePacks)) return allocations;

  const start = allocations.findIndex((part) => part.inventoryLotId === lot);
  let remaining = allocations.slice(start).reduce((sum, part) => sum + part.units, 0);
  const take = (capacity: number) => {
    const units = Math.min(remaining, capacity);
    remaining -= units;
    return units;
  };
  const parts = shelves.map((row) => {
    const available = Number(row.availableUnits);
    const loose = Math.min(row.looseUnits, available);
    return { stockLocationId: row.stockLocationId, units: take(loose), sealed: available - loose };
  });

  // Holds can leave only part of a sealed pack available. Exhaust full
  // packs first, then the largest free remainders, to open the fewest packs.
  const size = shelves[0]!.unitsPerPack;
  for (const part of parts) part.units += take(Math.floor(part.sealed / size) * size);
  if (remaining) {
    for (const part of [...parts].sort((a, b) => (b.sealed % size) - (a.sealed % size)))
      part.units += take(part.sealed % size);
  }
  return [
    ...allocations.slice(0, start),
    ...parts
      .filter((part) => part.units > 0)
      .map(({ stockLocationId, units }) => ({
        inventoryLotId: lot,
        stockLocationId,
        units,
      })),
  ];
}

/** The sale line an allocation input describes, for `saleLineLotFits`. */
function saleLineOf(input: AllocateForSaleInput): SaleLineSize {
  return {
    packLevelId: input.packLevelId,
    canonicalUnitsPerSaleUnit: input.canonicalUnitsPerSaleUnit,
    saleUnit: input.saleUnit,
  };
}

/** Internal, already locked customer-order reservation plan; never public counter input. */
export type ReservedSaleAllocation = {
  allocations: readonly Allocation[];
  /** Null once an order has reached handoff and no longer has a reservation deadline. */
  expiresAt: Date | null;
  /**
   * DEV-73: a refill-subscription cycle a pharmacist approved with a fresh PIN may hand
   * over its reserved prescription-only stock. Restricted and controlled stock never.
   */
  pharmacistApprovedRx?: boolean;
  /** Private handoff, scoped to a line in an accepted shop order. */
  shop?: { orderLineId: string; unitPriceMinor: number };
};

export async function allocateReservedForSale(
  db: ScopedDb,
  scope: LedgerScope,
  input: AllocateForSaleInput,
  packLevelId: string,
  reservation: ReservedSaleAllocation
): Promise<AllocateForSaleResult> {
  // Aggregate identical buckets, never distinct locations of the same lot.
  const buckets = new Map<string, Allocation>();
  for (const part of reservation.allocations) {
    if (!Number.isSafeInteger(part.units) || part.units <= 0) {
      throw new PharmacyInventoryError('INVALID_QUANTITY');
    }
    const key = `${part.inventoryLotId}:${part.stockLocationId}`;
    const prior = buckets.get(key);
    buckets.set(key, { ...part, units: part.units + (prior?.units ?? 0) });
  }
  const allocations = [...buckets.values()];
  if (
    !allocations.length ||
    input.override ||
    input.emergency ||
    allocations.reduce((sum, part) => sum + part.units, 0) !== input.requiredUnits
  ) {
    throw new PharmacyInventoryError('INSUFFICIENT_STOCK');
  }
  const reservedBuckets = Prisma.sql`
    ${CANDIDATE_JOINS}
    JOIN "pharmacy_medicines" medicine
      ON medicine.id = batch."medicineId" AND medicine."organizationId" = batch."organizationId"
    WHERE balance."organizationId" = ${scope.organizationId}
      AND balance."branchId" = ${scope.branchId} AND lot."branchId" = ${scope.branchId}
      AND batch."medicineId" = ${input.medicineId} AND lot."packLevelId" = ${packLevelId}
      AND medicine.saleable
      ${
        reservation.shop
          ? Prisma.sql`AND EXISTS (
        SELECT 1 FROM pharmacy_customer_order_lines line
        JOIN pharmacy_shop_orders shop ON shop."organizationId" = line."organizationId"
          AND shop."branchId" = line."branchId" AND shop."orderId" = line."orderId"
        WHERE line."organizationId" = balance."organizationId" AND line."branchId" = balance."branchId"
          AND line.id = ${reservation.shop.orderLineId} AND line."medicineId" = medicine.id
          AND line."packLevelId" = lot."packLevelId" AND line."canonicalUnits" = ${input.requiredUnits}
          AND line."unitPriceMinor" = ${reservation.shop.unitPriceMinor}
          AND shop.status = 'ACCEPTED' AND shop."decidedByUserId" IS NOT NULL
          AND ((NOT medicine.rx AND NOT medicine.restricted AND NOT medicine.controlled)
            OR (shop."prescriptionNeeded" AND shop."prescriptionFileRef" IS NOT NULL))
      )`
          : Prisma.sql`AND ((medicine.otc AND NOT medicine.rx)
        OR (${reservation.pharmacistApprovedRx === true} AND medicine.rx))
      AND NOT medicine.restricted AND NOT medicine.controlled`
      }
      AND balance.disposition = 'AVAILABLE'
      AND (${Prisma.join(
        allocations.map(
          (part) => Prisma.sql`
        (balance."inventoryLotId" = ${part.inventoryLotId} AND balance."stockLocationId" = ${part.stockLocationId})
      `
        ),
        ' OR '
      )})`;
  // DEV-825: batch, medicine, lot, then balance, each class in key order. One
  // joined FOR UPDATE OF statement would lock them row by row instead.
  await lockStockRowsFrom(
    db,
    scope.organizationId,
    Prisma.sql`
    /* reserved_sale_buckets */
    SELECT batch.id AS "batchId", medicine.id AS "medicineId", balance."branchId",
           balance."inventoryLotId", balance."stockLocationId",
           balance."disposition"::text AS "disposition"
    ${reservedBuckets}`
  );
  const holds = await counterSetAsidesInForce(db, scope.organizationId);
  const rows = await db.$queryRaw<CandidateRow[]>(Prisma.sql`
    /* reserved_sale_buckets */
    SELECT ${candidateColumns(holds)}${reservation.shop ? Prisma.sql`, medicine."wholePackOnly"` : Prisma.empty}
    ${reservedBuckets}
    ORDER BY batch.id, lot.id, balance."stockLocationId"`);
  const byBucket = new Map(
    rows.map((row) => [`${row.inventoryLotId}:${row.stockLocationId}`, row])
  );
  const at = new Date();
  if (reservation.expiresAt && reservation.expiresAt.getTime() <= at.getTime()) {
    throw new PharmacyInventoryError('BLOCKED_STOCK');
  }
  for (const part of allocations) {
    const row = byBucket.get(`${part.inventoryLotId}:${part.stockLocationId}`);
    if (
      !row ||
      blockReasonFor(toCandidate(row), { ...scope, at }) ||
      Number(row.availableUnits) < part.units
    ) {
      throw new PharmacyInventoryError('BLOCKED_STOCK');
    }
  }
  // T3e review 3: a reservation hands over only what the same rule lets this line take
  // (`saleLineLotFits`, which reserving also applies): never a lot at another level or
  // size, and from a whole-packs-only lot only whole sealed packs.
  const fits = await saleLineLotFitsFor(db, scope, { ...saleLineOf(input), packLevelId }, rows, at);
  const wholePacks = new Set<string>();
  for (const part of allocations) {
    const row = byBucket.get(`${part.inventoryLotId}:${part.stockLocationId}`)!;
    const fit = fits.get(part.inventoryLotId)?.fit ?? null;
    if (fit === 'WHOLE_PACKS' || row.wholePackOnly) wholePacks.add(part.inventoryLotId);
    if (
      fit === null ||
      (wholePacks.has(part.inventoryLotId) &&
        (part.units % Number(row.unitsPerPack) !== 0 ||
          part.units / Number(row.unitsPerPack) > Number(row.sealedPacks)))
    )
      throw misSizedLotError();
  }
  return {
    allocations,
    recommendedLotId: null,
    blocked: [],
    overrideId: null,
    discrepancyId: null,
    movementIds: await postSaleMovements(
      db,
      scope,
      { ...input, at },
      allocations,
      byBucket,
      null,
      wholePacks
    ),
  };
}

/**
 * §8A invariant 6: sell every safe unit the branch actually holds, then book the
 * unmet remainder as a pending discrepancy. No balance is ever driven negative,
 * and the shortfall is visible rather than hidden.
 */
async function emergencyShortfall(
  db: ScopedDb,
  scope: LedgerScope,
  input: AllocateForSaleInput,
  candidates: readonly AllocationCandidate[],
  byBucket: Map<string, CandidateRow>,
  reason: string,
  wholePacks: ReadonlySet<string>
): Promise<AllocateForSaleResult> {
  const allocationScope = {
    organizationId: scope.organizationId,
    branchId: scope.branchId,
    at: input.at,
  };
  // Everything FEFO would have been allowed to take. Asking for exactly that
  // much reuses the one allocation planner instead of a second, divergent
  // "what is safe" rule.
  const safeUnits = candidates.reduce(
    (total, candidate) =>
      blockReasonFor(candidate, allocationScope) === null
        ? total + candidate.availableUnits
        : total,
    0
  );
  const plan =
    safeUnits > 0
      ? planAllocation({ candidates, requiredUnits: safeUnits, scope: allocationScope })
      : {
          allocations: [] as Allocation[],
          recommendedLotId: null,
          blocked: candidates.map((candidate) => ({
            inventoryLotId: candidate.inventoryLotId,
            stockLocationId: candidate.stockLocationId,
            reason: blockReasonFor(candidate, allocationScope) as BlockReason,
          })),
          override: null,
        };

  const allocatedUnits = plan.allocations.reduce((total, one) => total + one.units, 0);

  const discrepancy = await db.pharmacyStockDiscrepancy.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      inventoryLotId: plan.allocations[0]?.inventoryLotId ?? null,
      stockLocationId: plan.allocations[0]?.stockLocationId ?? null,
      requestedUnits: input.requiredUnits,
      allocatedUnits,
      shortfallUnits: input.requiredUnits - allocatedUnits,
      actorId: scope.actorId,
      reason,
    },
  });

  return {
    allocations: plan.allocations,
    recommendedLotId: plan.recommendedLotId,
    blocked: plan.blocked,
    overrideId: null,
    discrepancyId: discrepancy.id,
    movementIds: await postSaleMovements(
      db,
      scope,
      input,
      plan.allocations,
      byBucket,
      null,
      wholePacks
    ),
  };
}

async function postSaleMovements(
  db: ScopedDb,
  scope: LedgerScope,
  input: AllocateForSaleInput,
  allocations: readonly Allocation[],
  byBucket: Map<string, CandidateRow>,
  overrideId: string | null,
  /** T3e review 3: lots that may give this line only whole sealed packs. */
  wholePacks: ReadonlySet<string> = new Set()
): Promise<string[]> {
  const movementIds: string[] = [];
  for (const [index, allocation] of allocations.entries()) {
    const row = byBucket.get(`${allocation.inventoryLotId}:${allocation.stockLocationId}`);
    if (!row) throw new PharmacyInventoryError('NOT_FOUND');

    // A whole-packs-only lot gives sealed packs alone, never its loose units.
    // T3g: a lot that may give this line only whole sealed packs never gives a part pack
    // (another lot took the rest of the line): that is the typed refusal, not an arrangement fault.
    if (
      wholePacks.has(allocation.inventoryLotId) &&
      (allocation.units % row.unitsPerPack !== 0 ||
        allocation.units / row.unitsPerPack > row.sealedPacks)
    )
      throw misSizedLotError();
    const sale = input.counterSale;
    if (
      sale &&
      row.wholePackOnly &&
      (sale.unitsPerSaleUnit !== row.unitsPerPack || (row.unitsPerPack > 1 && sale.unit !== 'PACK'))
    ) {
      throw new PharmacyInventoryError(
        'INVALID_ARRANGEMENT',
        'This item is sold only as a whole pack.'
      );
    }
    let availableLoose = row.looseUnits;
    let availableSealed = row.sealedPacks;
    if (sale && sale.unit !== 'PACK' && canOpenAtCounter(row, wholePacks)) {
      const plan = planBreakPack({ ...row, requiredLooseUnits: allocation.units });
      for (let pack = 0; pack < plan.packsToBreak; pack++) {
        await postPackOpening(db, scope, {
          inventoryLotId: allocation.inventoryLotId,
          stockLocationId: allocation.stockLocationId,
          sealedPackDelta: -1,
          looseUnitDelta: row.unitsPerPack,
          at: input.at,
          counterSaleId: sale.id,
          reason: 'Pack opened at the counter',
          idempotencyKey: `${input.idempotencyKeyPrefix}:${index}:open:${pack}`,
        });
      }
      availableLoose += plan.looseUnitDelta;
      availableSealed += plan.sealedPackDelta;
    }
    // Keep pack sales and reservations on their existing arrangement; a loose sale
    // now has enough open units in this locked bucket to debit its entire allocation.
    const remainder = allocation.units % row.unitsPerPack;
    const maxLoose =
      wholePacks.has(allocation.inventoryLotId) || (row.wholePackOnly && sale)
        ? 0
        : Math.min(availableLoose, allocation.units);
    if (maxLoose < remainder) throw new PharmacyInventoryError('INVALID_ARRANGEMENT');
    const fromLoose =
      remainder + Math.floor((maxLoose - remainder) / row.unitsPerPack) * row.unitsPerPack;
    const fromSealed = allocation.units - fromLoose;
    if (
      !Number.isInteger(fromLoose) ||
      fromLoose < 0 ||
      !Number.isInteger(fromSealed / row.unitsPerPack) ||
      fromSealed < 0 ||
      fromSealed / row.unitsPerPack > availableSealed
    ) {
      throw new PharmacyInventoryError('INVALID_ARRANGEMENT');
    }

    const movement = await db.pharmacyStockMovement.create({
      data: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        inventoryLotId: allocation.inventoryLotId,
        stockLocationId: allocation.stockLocationId,
        kind: 'SALE',
        counterSaleId: sale?.id,
        disposition: 'AVAILABLE',
        quantityUnits: -allocation.units,
        sealedPackDelta: -(fromSealed / row.unitsPerPack),
        looseUnitDelta: -fromLoose,
        actorId: scope.actorId,
        idempotencyKey: `${input.idempotencyKeyPrefix}:${index}`,
        allocationOverrideId: overrideId,
        occurredAt: input.at,
      },
    });
    movementIds.push(movement.id);
  }
  return movementIds;
}

export type BreakPackInput = {
  inventoryLotId: string;
  stockLocationId: string;
  requiredLooseUnits: number;
  idempotencyKey: string;
  at: Date;
};

/**
 * INV-04: break sealed packs until `requiredLooseUnits` loose units exist.
 *
 * The canonical total does not move — only the arrangement does — so the ledger
 * row carries `quantityUnits = 0` with a negative sealed delta and a positive
 * loose delta that reconcile through the lot's pack size (§8A invariant 17).
 */
export async function breakPack(db: ScopedDb, scope: LedgerScope, input: BreakPackInput) {
  const lot = await db.pharmacyInventoryLot.findFirst({
    where: {
      id: input.inventoryLotId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
    },
  });
  if (!lot) throw new PharmacyInventoryError('CROSS_BRANCH_REFERENCE');

  const balance = await db.pharmacyStockBalance.findFirst({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      inventoryLotId: input.inventoryLotId,
      stockLocationId: input.stockLocationId,
      disposition: 'AVAILABLE',
    },
  });
  if (!balance) throw new PharmacyInventoryError('NOT_FOUND');

  const plan = planBreakPack({
    sealedPacks: balance.sealedPacks,
    looseUnits: balance.looseUnits,
    unitsPerPack: lot.unitsPerPack,
    requiredLooseUnits: input.requiredLooseUnits,
  });
  if (plan.packsToBreak === 0) return { movement: null, ...plan };

  const movement = await postPackOpening(db, scope, { ...input, ...plan });
  return { movement, ...plan };
}

function postPackOpening(
  db: ScopedDb,
  scope: LedgerScope,
  input: Omit<BreakPackInput, 'requiredLooseUnits'> & {
    sealedPackDelta: number;
    looseUnitDelta: number;
    counterSaleId?: string;
    reason?: string;
  }
) {
  return db.pharmacyStockMovement.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      actorId: scope.actorId,
      inventoryLotId: input.inventoryLotId,
      stockLocationId: input.stockLocationId,
      kind: 'BREAK_PACK',
      disposition: 'AVAILABLE',
      quantityUnits: 0,
      sealedPackDelta: input.sealedPackDelta,
      looseUnitDelta: input.looseUnitDelta,
      counterSaleId: input.counterSaleId,
      reason: input.reason,
      idempotencyKey: input.idempotencyKey,
      occurredAt: input.at,
    },
  });
}

export type TransferInput = {
  inventoryLotId: string;
  fromStockLocationId: string;
  toStockLocationId: string;
  units: number;
  at: Date;
  idempotencyKeyPrefix: string;
};

/**
 * Location kinds that hold saleable shelf stock. Sale selection does not read a
 * location's kind, so a plain move must never land AVAILABLE units in a
 * quarantine cage, a returns bay or a transit bay: those take stock through the
 * quarantine, supplier-return and inter-branch flows, which carry their own
 * status change and approvals.
 */
export const SALEABLE_TRANSFER_DESTINATIONS: ReadonlySet<string> = new Set([
  'STORE',
  'RACK_BIN',
  'FRIDGE',
  'SAFE',
]);

type TransferLegs = {
  out: Awaited<ReturnType<ScopedDb['pharmacyStockMovement']['create']>>;
  received: Awaited<ReturnType<ScopedDb['pharmacyStockMovement']['create']>>;
};

/**
 * The legs an earlier call with the same idempotency prefix already posted, or
 * null when the prefix is unused. A prefix reused for a different move is a
 * conflict, never a silent replay of something else.
 */
async function postedTransfer(
  db: ScopedDb,
  scope: LedgerScope,
  input: TransferInput
): Promise<TransferLegs | null> {
  const outKey = `${input.idempotencyKeyPrefix}:out`;
  const inKey = `${input.idempotencyKeyPrefix}:in`;
  const legs = await db.pharmacyStockMovement.findMany({
    where: { organizationId: scope.organizationId, idempotencyKey: { in: [outKey, inKey] } },
  });
  if (legs.length === 0) return null;

  const out = legs.find((leg) => leg.idempotencyKey === outKey);
  const received = legs.find((leg) => leg.idempotencyKey === inKey);
  const sameMove =
    out !== undefined &&
    received !== undefined &&
    out.branchId === scope.branchId &&
    received.branchId === scope.branchId &&
    out.kind === 'TRANSFER_OUT' &&
    received.kind === 'TRANSFER_IN' &&
    out.inventoryLotId === input.inventoryLotId &&
    received.inventoryLotId === input.inventoryLotId &&
    out.stockLocationId === input.fromStockLocationId &&
    received.stockLocationId === input.toStockLocationId &&
    out.quantityUnits === -input.units &&
    received.quantityUnits === input.units;
  if (!sameMove) throw new PharmacyInventoryError('IDEMPOTENCY_CONFLICT');
  return { out, received };
}

/**
 * INV-03 on the transfer path: the hard blocks that stop a sale stop a transfer.
 *
 * DEV-608: a same-branch location move has no dispatch, carrier or receipt
 * step (those belong to the inter-branch transfer header and lines), so the
 * pair of movements lands the units AVAILABLE at the destination in the same
 * transaction that takes them from the source. Writing them IN_TRANSIT here
 * stranded them: no transfer record exists to receive or cancel. The source
 * lock and the single commit still mean the same units are never AVAILABLE in
 * two places at once.
 */
export async function transferStock(
  db: ScopedDb,
  scope: LedgerScope,
  input: TransferInput
): Promise<TransferLegs> {
  // DEV-608: a retry of a move that already committed answers with what it
  // posted instead of failing on the idempotency key or moving the units twice.
  const replay = await postedTransfer(db, scope, input);
  if (replay) return replay;

  // DEV-660: read and lock the source balance only within the acting branch, so a
  // sibling branch's lot or location resolves to nothing rather than answering
  // (and locking) as blocked stock. DEV-825: both balances this transfer writes
  // are locked first, in the global key order, then read in a fresh statement.
  await lockStockBalances(db, scope, [
    {
      inventoryLotId: input.inventoryLotId,
      stockLocationId: input.fromStockLocationId,
      disposition: 'AVAILABLE',
    },
    {
      inventoryLotId: input.inventoryLotId,
      stockLocationId: input.toStockLocationId,
      disposition: 'AVAILABLE',
    },
  ]);
  const holds = await counterSetAsidesInForce(db, scope.organizationId);
  const rows = await db.$queryRaw<CandidateRow[]>(Prisma.sql`
    SELECT ${candidateColumns(holds)}
    ${CANDIDATE_JOINS}
    WHERE balance."organizationId" = ${scope.organizationId}
      AND balance."branchId" = ${scope.branchId}
      AND balance."inventoryLotId" = ${input.inventoryLotId}
      AND balance."stockLocationId" = ${input.fromStockLocationId}
      AND balance."disposition" = 'AVAILABLE'`);

  const source = rows[0];
  if (!source) throw new PharmacyInventoryError('NOT_FOUND');

  // A concurrent call with the same prefix holds this lock until it commits;
  // once it has, this statement sees its legs and replays them.
  const racedReplay = await postedTransfer(db, scope, input);
  if (racedReplay) return racedReplay;

  const blockedBy = blockReasonFor(toCandidate(source), {
    organizationId: scope.organizationId,
    branchId: scope.branchId,
    at: input.at,
  });
  if (blockedBy !== null) throw new PharmacyInventoryError('BLOCKED_STOCK');
  if (Number(source.availableUnits) < input.units) {
    throw new PharmacyInventoryError('INSUFFICIENT_STOCK');
  }

  // DEV-1004: the move takes whole packs and loose units as the balance holds them now: whole
  // packs first, as many as it has, and the rest loose. A bill line changed meanwhile can leave
  // the units loose; a move the balance cannot cover in either form is refused here, never left
  // to the balance's database check.
  const packed = arrangementFor(input.units, source.unitsPerPack);
  const sealedPacks = Math.min(packed.sealedPacks, Number(source.sealedPacks));
  const arrangement = {
    sealedPacks,
    looseUnits: input.units - sealedPacks * source.unitsPerPack,
  };
  if (arrangement.looseUnits > source.looseUnits) {
    throw new PharmacyInventoryError('INVALID_ARRANGEMENT');
  }

  // The destination must be an active location of the acting branch; a sibling
  // branch's or retired location answers as absent, never as a place to put stock.
  const destination = await db.pharmacyStockLocation.findFirst({
    where: {
      id: input.toStockLocationId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      active: true,
    },
    select: { id: true, kind: true, coldChain: true },
  });
  if (!destination) throw new PharmacyInventoryError('NOT_FOUND');
  if (!SALEABLE_TRANSFER_DESTINATIONS.has(destination.kind)) {
    throw new PharmacyInventoryError('UNSALEABLE_DESTINATION');
  }

  // INV-05 on the transfer path: the units arrive AVAILABLE, so cold-chain stock
  // may only move into a validated cold-chain zone. Refuse it here with the
  // domain reason rather than leave it to the storage trigger.
  const lot = await db.pharmacyInventoryLot.findFirst({
    where: {
      id: input.inventoryLotId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
    },
    select: { batch: { select: { medicine: { select: { coldChain: true } } } } },
  });
  if (!lot) throw new PharmacyInventoryError('NOT_FOUND');
  assertColdChainStorage(lot.batch.medicine.coldChain, destination.coldChain);

  const out = await db.pharmacyStockMovement.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      inventoryLotId: input.inventoryLotId,
      stockLocationId: input.fromStockLocationId,
      kind: 'TRANSFER_OUT',
      disposition: 'AVAILABLE',
      quantityUnits: -input.units,
      sealedPackDelta: -arrangement.sealedPacks,
      looseUnitDelta: -arrangement.looseUnits,
      actorId: scope.actorId,
      idempotencyKey: `${input.idempotencyKeyPrefix}:out`,
      occurredAt: input.at,
    },
  });
  const received = await db.pharmacyStockMovement.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      inventoryLotId: input.inventoryLotId,
      stockLocationId: input.toStockLocationId,
      kind: 'TRANSFER_IN',
      disposition: 'AVAILABLE',
      quantityUnits: input.units,
      sealedPackDelta: arrangement.sealedPacks,
      looseUnitDelta: arrangement.looseUnits,
      actorId: scope.actorId,
      idempotencyKey: `${input.idempotencyKeyPrefix}:in`,
      occurredAt: input.at,
    },
  });
  return { out, received };
}

/**
 * The branch's on-hand projection for one medicine, blocked buckets included.
 *
 * Every row is checked against INV-04 before it is returned: the trigger makes
 * a non-reconciling balance unreachable, so a row that fails here means the
 * projection has been corrupted out of band and a count that does not
 * reconcile must not be shown as if it did.
 */
export async function onHand(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>,
  medicineId: string,
  at: Date
) {
  // The projection as counted on the shelf: units set aside for a counter are still
  // there, so they are not taken off here (they are off every sale path above).
  const rows = await loadCandidates(db, scope, medicineId, false, false);
  return rows.map((row) => {
    const bucket = {
      inventoryLotId: row.inventoryLotId,
      stockLocationId: row.stockLocationId,
      disposition: row.disposition,
      onHandUnits: Number(row.availableUnits),
      sealedPacks: Number(row.sealedPacks),
      looseUnits: Number(row.looseUnits),
      unitsPerPack: row.unitsPerPack,
    };
    assertArrangementReconciles(bucket);
    return {
      ...bucket,
      blockedBy: blockReasonFor(toCandidate(row), {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        at,
      }),
    };
  });
}
