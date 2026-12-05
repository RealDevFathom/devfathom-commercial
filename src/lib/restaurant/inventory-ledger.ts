import 'server-only';

import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

/**
 * M6-L1 / §11.4 / D07 — the inventory ledger primitive. The SINGLE write/read
 * path over `restaurant_stock_movements`, the APPEND-ONLY stock ledger that is
 * the ONLY source of stock truth (DB-enforced SELECT+INSERT RLS; a correction is
 * a NEW movement, never an edit). Every downstream inventory/purchasing lane
 * (receiving, consumption at order close, transfers, counts, wastage) composes
 * `postStockMovements`; every read derives on-hand with `deriveBalances`.
 *
 * D07 conservative defaults this module enforces:
 *   - NO mutable balance is stored. `deriveBalances` folds the signed-quantity
 *     ledger (SUM by stockItem × location, optionally × batch); the result is an
 *     EXACT Prisma.Decimal — no float, no `toBeCloseTo`.
 *   - Negative derived stock is PERMITTED. Consumption never blocks: there is no
 *     balance pre-check at posting, so posting stays append-only and race-free;
 *     a negative balance surfaces in reads (compare against zero) to be flagged.
 *   - Costing is read-time weighted-average from intrinsic-cost movements
 *     (`unitCost` on PURCHASE_RECEIPT / SUPPLIER_RETURN). This module stores the
 *     per-canonical-unit `unitCost` on those movements but computes NO cost
 *     snapshot at post time (avoids racy snapshots under parallel writes).
 *   - A movement `quantity` is expressed in an input unit and CONVERTED to the
 *     stock item's canonical unit here (identity, or one directed
 *     `RestaurantUnitConversion` factor); `unitCost` is converted inversely so
 *     `quantity × unitCost` (total cost) is invariant under the conversion.
 *
 * Money-style plumbing (mirrors drawer-sessions.ts): one tenant-scoped
 * transaction with forced RLS, and an OPTIONAL org-scoped idempotency key
 * (`restaurant_inventory_idempotency_keys`, a SEPARATE replay domain from the M5
 * money keys) so a receiving/transfer/count-post retry creates nothing.
 */

/** The ten canonical §11.4 movement reasons (mirrors the Prisma enum). */
export type StockMovementReason =
  | 'PURCHASE_RECEIPT'
  | 'RECIPE_CONSUMPTION'
  | 'SALE_REVERSAL'
  | 'TRANSFER'
  | 'PHYSICAL_COUNT_ADJUSTMENT'
  | 'WASTAGE'
  | 'SPOILAGE'
  | 'STAFF_MEAL'
  | 'SUPPLIER_RETURN'
  | 'MANUAL_CORRECTION';

export type StockLedgerErrorReason =
  | 'EMPTY_MOVEMENTS'
  | 'STOCK_ITEM_NOT_FOUND'
  | 'NO_UNIT_CONVERSION'
  | 'IDEMPOTENT_REPLAY_MISSING'
  | 'INVALID';

export class StockLedgerError extends Error {
  constructor(
    message: string,
    readonly reason: StockLedgerErrorReason
  ) {
    super(message);
    this.name = 'StockLedgerError';
  }
}

/** Who/what is posting, plus an OPTIONAL org-scoped idempotency key. Attribution
 * is best-effort — system postings (recipe consumption at order close) may carry
 * only the order's operator; back-office postings may carry neither device nor a
 * key. */
export type StockActor = {
  staffProfileId?: string | null;
  deviceId?: string | null;
  idempotencyKey?: string | null;
};

/** One movement to append. `quantity` is SIGNED (positive = in, negative = out)
 * and expressed in `unitId` (defaults to the item's canonical unit when null).
 * `unitCost` is the cost per `unitId` (intrinsic-cost reasons only); both are
 * converted to the canonical unit before persistence. */
export type StockMovementInput = {
  stockItemId: string;
  locationId: string;
  reason: StockMovementReason;
  quantity: Prisma.Decimal | string | number;
  /** Unit the `quantity`/`unitCost` are expressed in; null/omitted = canonical. */
  unitId?: string | null;
  unitCost?: Prisma.Decimal | string | number | null;
  /** Economic time of the movement (backdatable); defaults to the post instant. */
  occurredAt?: Date;
  batchId?: string | null;
  orderId?: string | null;
  receiptId?: string | null;
  transferId?: string | null;
  countId?: string | null;
};

export type PostStockMovementsInput = {
  actor?: StockActor;
  movements: readonly StockMovementInput[];
  /** Command label recorded on the idempotency key (defaults to 'stock.post'). */
  commandType?: string;
  /** Server-authoritative record instant; also the default `occurredAt`. */
  now?: Date;
};

/** A persisted movement (quantity/unitCost already in the canonical unit). */
export type PostedStockMovement = {
  id: string;
  stockItemId: string;
  locationId: string;
  reason: StockMovementReason;
  quantity: Prisma.Decimal;
  unitCost: Prisma.Decimal | null;
  batchId: string | null;
};

export type PostStockMovementsResult = {
  movements: PostedStockMovement[];
  /** True iff this call replayed a prior idempotent post (created nothing). */
  replayed: boolean;
};

/** A derived on-hand balance for a (stockItem, location[, batch]) group. */
export type DerivedBalance = {
  stockItemId: string;
  locationId: string;
  /** Present only when `byBatch` was requested; null for a batch-less fold. */
  batchId: string | null;
  /** The EXACT signed Decimal sum of the group's movement quantities (canonical
   * unit). May be negative — negative stock is permitted and flagged in reads. */
  onHand: Prisma.Decimal;
};

export type DeriveBalancesInput = {
  /** Restrict to these stock items (all items when omitted). */
  stockItemIds?: readonly string[];
  /** Restrict to these locations (all locations when omitted). */
  locationIds?: readonly string[];
  /** Fold by batch as a third dimension (the D07 optional batch seam). */
  byBatch?: boolean;
};

const ZERO = new Prisma.Decimal(0);

/**
 * Open one tenant-scoped interactive transaction. `db` is the request's
 * `createTenantDb` proxy whose `$transaction` sets the RLS tenant GUC and hands
 * the callback a nested `ScopedDb`; Prisma types the callback param as the
 * interactive-transaction client, so we retype it to the `ScopedDb` the proxy
 * passes at runtime (same shape as money's `runMoneyTransaction`).
 */
export function runStockTransaction<T>(
  db: ScopedDb,
  work: (tx: ScopedDb) => Promise<T>
): Promise<T> {
  return (db.$transaction as unknown as (fn: (tx: ScopedDb) => Promise<T>) => Promise<T>)(work);
}

// Two DECIMAL(18,6) operands can produce 36 significant digits before the
// single rounding step at the ledger's six-place storage boundary.
export const StockDecimal = Prisma.Decimal.clone({ precision: 60 });
export function roundStock(value: Prisma.Decimal): Prisma.Decimal {
  return value.toDecimalPlaces(6, Prisma.Decimal.ROUND_HALF_UP);
}

function isFiniteDecimal(value: Prisma.Decimal | string | number): boolean {
  try {
    return new Prisma.Decimal(value).isFinite();
  } catch {
    return false;
  }
}

/**
 * Append one or more stock movements to the ledger atomically and (optionally)
 * idempotently. Quantities are converted to each item's canonical unit; the
 * movements commit together or not at all. When `actor.idempotencyKey` is set,
 * a replay of the same (organization, key) returns the original movements and
 * creates nothing; a concurrent duplicate that loses the unique-index race rolls
 * back (fail-closed) and the retry replays.
 */
export async function postStockMovements(
  db: ScopedDb,
  input: PostStockMovementsInput
): Promise<PostStockMovementsResult> {
  if (input.movements.length === 0) {
    throw new StockLedgerError(
      'postStockMovements requires at least one movement.',
      'EMPTY_MOVEMENTS'
    );
  }
  for (const movement of input.movements) {
    // NaN/±Infinity are valid Decimals and PostgreSQL numeric stores NaN, so a
    // non-finite value would permanently poison every derived balance.
    if (
      !isFiniteDecimal(movement.quantity) ||
      (movement.unitCost != null && !isFiniteDecimal(movement.unitCost))
    ) {
      throw new StockLedgerError(
        'Stock movement quantities and unit costs must be finite decimals.',
        'INVALID'
      );
    }
  }
  const at = input.now ?? new Date();
  const key = input.actor?.idempotencyKey ?? null;
  const commandType = input.commandType ?? 'stock.post';

  return runStockTransaction(db, async (tx) => {
    if (key) {
      const existing = await tx.restaurantInventoryIdempotencyKey.findFirst({
        where: { key },
        select: { resultRef: true, commandType: true },
      });
      if (existing) {
        if (existing.commandType !== commandType) {
          throw new StockLedgerError('This stock key belongs to another operation.', 'INVALID');
        }
        return replayStockMovements(tx, existing.resultRef);
      }
      await tx.restaurantInventoryIdempotencyKey.create({
        data: { key, commandType, deviceId: input.actor?.deviceId ?? null },
      });
    }

    await lockActiveLocations(tx, input.movements);
    const incomingItems = incomingIds(input.movements, 'stockItemId');
    const factorFor = await loadPostingFactors(tx, input.movements, incomingItems);

    // Serialize lot debits before reading any balance. Sorted acquisition also
    // handles overlapping multi-lot returns in opposite input order.
    const lotIds = input.movements.flatMap((movement) =>
      movement.batchId ? [movement.batchId] : []
    );
    if (lotIds.length) {
      const lots = await tx.$queryRaw<
        { id: string; stockItemId: string }[]
      >`SELECT id, "stockItemId" FROM restaurant_stock_batches
        WHERE id IN (${Prisma.join(lotIds)}) ORDER BY id FOR NO KEY UPDATE`;
      const itemsByLot = new Map(lots.map((lot) => [lot.id, lot.stockItemId]));
      for (const movement of input.movements) {
        if (movement.batchId && itemsByLot.get(movement.batchId) !== movement.stockItemId) {
          throw new StockLedgerError(
            'The named batch does not belong to this stock item.',
            'INVALID'
          );
        }
      }
    }
    const created: PostedStockMovement[] = [];
    for (const movement of input.movements) {
      const factor = factorFor(movement.stockItemId, movement.unitId);
      const sourceQuantity = new StockDecimal(movement.quantity);
      const quantity = roundStock(sourceQuantity.times(factor));
      if (!sourceQuantity.isZero() && quantity.isZero()) {
        if (movement.reason === 'PURCHASE_RECEIPT' || movement.reason === 'SUPPLIER_RETURN') {
          throw new StockLedgerError('Movement quantity is below the ledger precision.', 'INVALID');
        }
        // Order close posts recipe leaves as a batch and can omit zero rows.
        // Standalone inventory commands still return their rounded movement.
        if (
          movement.reason === 'RECIPE_CONSUMPTION' ||
          (movement.reason === 'WASTAGE' && movement.orderId)
        ) {
          continue;
        }
      }
      if (movement.reason === 'SUPPLIER_RETURN' && movement.batchId) {
        const balance = await tx.restaurantStockMovement.aggregate({
          where: {
            stockItemId: movement.stockItemId,
            locationId: movement.locationId,
            batchId: movement.batchId,
          },
          _sum: { quantity: true },
        });
        if (quantity.gte(0) || (balance._sum.quantity ?? ZERO).lt(quantity.abs())) {
          throw new StockLedgerError(
            'The named batch has insufficient stock at this location.',
            'INVALID'
          );
        }
      }
      // Inverse-convert the cost so quantity × unitCost (total cost) is invariant.
      const unitCost =
        movement.unitCost === undefined || movement.unitCost === null
          ? null
          : roundStock(new StockDecimal(movement.unitCost).dividedBy(factor));

      const row = await tx.restaurantStockMovement.create({
        data: {
          stockItemId: movement.stockItemId,
          locationId: movement.locationId,
          reason: movement.reason,
          quantity,
          unitCost,
          occurredAt: movement.occurredAt ?? at,
          recordedAt: at,
          batchId: movement.batchId ?? null,
          orderId: movement.orderId ?? null,
          receiptId: movement.receiptId ?? null,
          transferId: movement.transferId ?? null,
          countId: movement.countId ?? null,
          staffProfileId: input.actor?.staffProfileId ?? null,
          deviceId: input.actor?.deviceId ?? null,
        },
        select: {
          id: true,
          stockItemId: true,
          locationId: true,
          reason: true,
          quantity: true,
          unitCost: true,
          batchId: true,
        },
      });
      created.push({
        id: row.id,
        stockItemId: row.stockItemId,
        locationId: row.locationId,
        reason: row.reason as StockMovementReason,
        quantity: row.quantity,
        unitCost: row.unitCost,
        batchId: row.batchId,
      });
    }

    if (key) {
      await tx.restaurantInventoryIdempotencyKey.updateMany({
        where: { key },
        data: { resultRef: created.map((movement) => movement.id).join(',') },
      });
    }
    return { movements: created, replayed: false };
  });
}

/**
 * Derive on-hand balances by folding the signed-quantity ledger. Returns one
 * EXACT Decimal per (stockItem, location[, batch]) group that has movements —
 * a group with no movements is simply absent (its balance is zero). Balances may
 * be negative (permitted; flagged in reads). Read-only; safe to call outside a
 * transaction on the request-scoped db.
 */
export async function deriveBalances(
  db: ScopedDb,
  input: DeriveBalancesInput = {}
): Promise<DerivedBalance[]> {
  const where: Prisma.RestaurantStockMovementWhereInput = {};
  if (input.stockItemIds) where.stockItemId = { in: [...input.stockItemIds] };
  if (input.locationIds) where.locationId = { in: [...input.locationIds] };

  const by: Prisma.RestaurantStockMovementScalarFieldEnum[] = input.byBatch
    ? ['stockItemId', 'locationId', 'batchId']
    : ['stockItemId', 'locationId'];

  const groups = await db.restaurantStockMovement.groupBy({
    by,
    where,
    _sum: { quantity: true },
  });

  return groups.map((group) => ({
    stockItemId: group.stockItemId,
    locationId: group.locationId,
    batchId: input.byBatch ? ((group as { batchId: string | null }).batchId ?? null) : null,
    onHand: group._sum.quantity ?? ZERO,
  }));
}

/**
 * Convenience: the single derived on-hand for one (stockItem, location). Returns
 * the exact Decimal sum (zero when there are no movements).
 */
export async function deriveBalance(
  db: ScopedDb,
  stockItemId: string,
  locationId: string
): Promise<Prisma.Decimal> {
  const aggregate = await db.restaurantStockMovement.aggregate({
    where: { stockItemId, locationId },
    _sum: { quantity: true },
  });
  return aggregate._sum.quantity ?? ZERO;
}

function incomingIds(
  movements: readonly StockMovementInput[],
  field: 'stockItemId' | 'locationId'
): string[] {
  return [
    ...new Set(
      movements.filter((row) => new Prisma.Decimal(row.quantity).gt(0)).map((row) => row[field])
    ),
  ];
}

/** Hold shared locks through posting so a concurrent deactivation cannot
 * invalidate a successful check before the ledger rows commit. */
async function lockActiveLocations(tx: ScopedDb, movements: readonly StockMovementInput[]) {
  const ids = [...new Set(movements.map((movement) => movement.locationId))];
  const incoming = incomingIds(movements, 'locationId');
  const mayPost = await tx.$executeRaw(Prisma.sql`
    SELECT l.id FROM restaurant_stock_locations l
    JOIN restaurant_branches b ON b.id = l."branchId"
    WHERE l.id IN (${Prisma.join(ids)})
      AND (NOT (l.id = ANY(${incoming}::text[])) OR (l."isActive" AND b.active))
    ORDER BY b.id, l.id FOR SHARE OF b, l`);
  if (mayPost !== ids.length) {
    throw new StockLedgerError(
      'Stock coming in requires an active location and branch.',
      'INVALID'
    );
  }
}

/** Read and lock the exact factors used for both pricing and posting. */
export async function loadPostingFactors(
  tx: ScopedDb,
  units: readonly Pick<StockMovementInput, 'stockItemId' | 'unitId'>[],
  incoming?: readonly string[]
) {
  const ids = [...new Set(units.map((unit) => unit.stockItemId))];
  // Locks are acquired in a stable order. Keep model reads on the same
  // transaction so their canonical unit and factor stay valid until commit.
  const active = await tx.$executeRaw(Prisma.sql`
    SELECT id FROM restaurant_stock_items
    WHERE id IN (${Prisma.join(ids)})
      AND (NOT (id = ANY(${incoming ?? ids}::text[])) OR "isActive")
    ORDER BY id FOR SHARE`);
  if (active !== ids.length) {
    throw new StockLedgerError('An active stock item is required.', 'STOCK_ITEM_NOT_FOUND');
  }
  const items = await tx.restaurantStockItem.findMany({
    where: { id: { in: ids } },
    select: { id: true, canonicalUnitId: true },
  });
  const canonicalUnits = new Map(items.map((item) => [item.id, item.canonicalUnitId]));
  const pairs = new Map<string, { from: string; to: string }>();
  for (const { stockItemId, unitId } of units) {
    const to = canonicalUnits.get(stockItemId)!;
    if (unitId && unitId !== to) pairs.set(JSON.stringify([unitId, to]), { from: unitId, to });
  }
  const factors = new Map<string, Prisma.Decimal>();
  if (pairs.size) {
    const tuples = [...pairs.values()].map(({ from, to }) => Prisma.sql`(${from}, ${to})`);
    const count = await tx.$executeRaw(Prisma.sql`
      SELECT id FROM restaurant_unit_conversions
      WHERE ("fromUnitId", "toUnitId") IN (${Prisma.join(tuples)})
      ORDER BY "fromUnitId", "toUnitId" FOR SHARE`);
    if (count !== pairs.size) {
      throw new StockLedgerError(
        'No unit conversion to the canonical stock unit.',
        'NO_UNIT_CONVERSION'
      );
    }
    for (const [key, { from, to }] of pairs) {
      const conversion = await tx.restaurantUnitConversion.findUnique({
        where: { fromUnitId_toUnitId: { fromUnitId: from, toUnitId: to } },
        select: { factor: true },
      });
      factors.set(key, conversion!.factor);
    }
  }
  const one = new Prisma.Decimal(1);
  return (stockItemId: string, unitId?: string | null): Prisma.Decimal => {
    const canonical = canonicalUnits.get(stockItemId)!;
    return !unitId || unitId === canonical
      ? one
      : factors.get(JSON.stringify([unitId, canonical]))!;
  };
}

/** Reconstruct a prior idempotent post from its stored movement-id list. */
export async function replayStockMovements(
  tx: ScopedDb,
  resultRef: string | null
): Promise<PostStockMovementsResult> {
  if (resultRef === null) {
    throw new StockLedgerError(
      'The idempotent result reference is missing.',
      'IDEMPOTENT_REPLAY_MISSING'
    );
  }
  if (resultRef === '') return { movements: [], replayed: true };
  const ids = resultRef.split(',');
  const rows = await tx.restaurantStockMovement.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      stockItemId: true,
      locationId: true,
      reason: true,
      quantity: true,
      unitCost: true,
      batchId: true,
    },
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  const movements: PostedStockMovement[] = ids.map((id) => {
    const row = byId.get(id);
    if (!row) {
      throw new StockLedgerError(
        'A replayed movement no longer exists.',
        'IDEMPOTENT_REPLAY_MISSING'
      );
    }
    return {
      id: row.id,
      stockItemId: row.stockItemId,
      locationId: row.locationId,
      reason: row.reason as StockMovementReason,
      quantity: row.quantity,
      unitCost: row.unitCost,
      batchId: row.batchId,
    };
  });
  return { movements, replayed: true };
}
