/**
 * PH-PUR / PUR-06 — purchase returns and expiry claims against the append-only
 * ledger, with debit notes, supplier credit and settlement allocation.
 *
 * Saleable stock is reserved by the INV-09 claim read by sale allocation.
 * A reviewed warehouse return binds its already-held units to one return line.
 * Its claim posts the same value without reserving saleable units again.
 *
 * WHERE STOCK ACTUALLY MOVES. Only `dispatchPurchaseReturn` posts movements, and
 * it posts a matched pair from the selected source into RETURN_TO_SUPPLIER so units
 * never leave the ledger and the claim stays reconcilable afterwards (§8A
 * invariant 8). A DRAFT return touches neither stock nor a reservation, which is
 * what makes it safe as a PUR-07 one-click action (§8A invariant 29).
 *
 * CONCURRENCY. `submitPurchaseReturn` locks the lot's saleable and held balances
 * FOR UPDATE before it measures what is still claimable, so two clerks claiming
 * the same last units serialize and the loser is refused rather than both
 * succeeding against a stale read. `allocateSupplierCredit` does the same for
 * money: it locks the credit row and then the debit note row FOR UPDATE before
 * it reads what is already allocated against either, so two competing
 * allocations against one note (or from one credit) serialize and only one of
 * them can spend the shared remainder.
 */
import {
  authorizeControlledRestoration,
  type ControlledRestorationPin,
} from './controlled-restoration-authorization';
import { isLiveOrganizationOwner } from './owner-data-export';
import { appendControlledSupplierReturn, lockRegister } from './controlled-register';
import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { eligibleHeldSupplierReturns, normalizeSupplierName } from './warehouse-supplier-returns';
import { manualQuarantineBalance } from './inventory-operations';
import { reconcileQuarantineHolds } from './quarantine-holds';
import { postSupplierClaimEntry } from './finance-postings';
import type { LedgerScope } from './stock-ledger';
import { lockStockBalances, lockStockRowsFrom } from './stock-lock-order';
import {
  assertAllocatable,
  assertClaimable,
  assertPurchaseReturnTransition,
  assertReturnWindowOpen,
  assertSettlementSegregation,
  creditPosition,
  expectedCreditForLines,
  PharmacySupplierReturnError,
} from './supplier-returns';
import type { CreditPosition, PurchaseReturnStatus } from './supplier-returns';

export type PurchaseReturnKind = 'PURCHASE_RETURN' | 'EXPIRY_CLAIM';

export type CreatePurchaseReturnInput = {
  supplierId: string;
  kind: PurchaseReturnKind;
  reference: string;
  note?: string;
  lines: ReadonlyArray<{
    inventoryLotId: string;
    stockLocationId: string;
    quantityUnits: number;
    reason: string;
    returnWindowEndsAt: Date;
    expectedCreditMinor: number;
  }>;
};

type ReturnSupplier = { id: string; name: string };

async function assertLotsFromSupplier(
  db: ScopedDb,
  scope: LedgerScope,
  supplier: ReturnSupplier,
  lotIds: string[]
) {
  const ids = [...new Set(lotIds)];
  if (ids.length === 0) return;
  const lots = await db.pharmacyInventoryLot.findMany({
    where: { id: { in: ids }, organizationId: scope.organizationId, branchId: scope.branchId },
    select: {
      supplierName: true,
      receiptLines: { select: { goodsReceipt: { select: { supplierId: true } } } },
    },
  });
  const name = normalizeSupplierName(supplier.name);
  const matches = lots.every((lot) => {
    // Receipt IDs are authoritative, including across renames. Only direct
    // ledger receipts without that provenance use the captured name.
    if (lot.receiptLines.length > 0) {
      return lot.receiptLines.every(({ goodsReceipt }) => goodsReceipt.supplierId === supplier.id);
    }
    return name !== '' && normalizeSupplierName(lot.supplierName) === name;
  });
  if (lots.length !== ids.length || !matches) {
    throw new PharmacySupplierReturnError('CROSS_BRANCH_REFERENCE');
  }
}

/**
 * Open a DRAFT return or expiry claim. Deliberately does not reserve: a draft is
 * a statement of intent, and PUR-07 must be able to produce one without touching
 * inventory.
 */
export async function createPurchaseReturn(
  db: ScopedDb,
  scope: LedgerScope,
  input: CreatePurchaseReturnInput
) {
  if (input.lines.length === 0) throw new PharmacySupplierReturnError('INVALID_QUANTITY');
  const supplier = await db.pharmacySupplier.findFirst({
    where: { id: input.supplierId, organizationId: scope.organizationId },
  });
  if (!supplier) throw new PharmacySupplierReturnError('CROSS_TENANT_REFERENCE');

  for (const line of input.lines) {
    if (!Number.isSafeInteger(line.quantityUnits) || line.quantityUnits <= 0) {
      throw new PharmacySupplierReturnError('INVALID_QUANTITY');
    }
    const location = await db.pharmacyStockLocation.findFirst({
      where: {
        id: line.stockLocationId,
        organizationId: scope.organizationId,
        branchId: scope.branchId,
      },
    });
    if (!location) throw new PharmacySupplierReturnError('CROSS_BRANCH_REFERENCE');
  }
  await assertLotsFromSupplier(
    db,
    scope,
    supplier,
    input.lines.map((line) => line.inventoryLotId)
  );

  const created = await db.pharmacyPurchaseReturn.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      supplierId: input.supplierId,
      kind: input.kind,
      reference: input.reference,
      note: input.note,
      createdByUserId: scope.actorId,
    },
  });
  await db.pharmacyPurchaseReturnLine.createMany({
    data: input.lines.map((line, index) => ({
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      purchaseReturnId: created.id,
      lineNumber: index + 1,
      inventoryLotId: line.inventoryLotId,
      stockLocationId: line.stockLocationId,
      quantityUnits: line.quantityUnits,
      reason: line.reason,
      returnWindowEndsAt: line.returnWindowEndsAt,
      expectedCreditMinor: line.expectedCreditMinor,
    })),
  });
  return db.pharmacyPurchaseReturn.findFirstOrThrow({
    where: { id: created.id },
    include: { lines: { orderBy: { lineNumber: 'asc' } } },
  });
}

async function loadReturn(
  db: ScopedDb,
  scope: LedgerScope,
  purchaseReturnId: string,
  supplier?: ReturnSupplier
) {
  const found = await db.pharmacyPurchaseReturn.findFirst({
    where: {
      id: purchaseReturnId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
    },
    include: { lines: { orderBy: { lineNumber: 'asc' } } },
  });
  if (!found) throw new PharmacySupplierReturnError('CROSS_BRANCH_REFERENCE');
  if (supplier) {
    await assertLotsFromSupplier(
      db,
      scope,
      supplier,
      found.lines.map((line) => line.inventoryLotId)
    );
  }
  return found;
}

type LockedLotRow = {
  onHandUnits: number;
  reservedUnits: number;
  unitsPerPack: number;
};

/**
 * Lock every AVAILABLE balance row of one lot and return the lot-level on-hand
 * and reserved totals. Lot-level, not location-level, because an INV-09
 * reservation is held against the lot — measuring claimability per location
 * would let the same units be claimed once from each location they sit in.
 */
async function lockLotForClaim(
  db: ScopedDb,
  scope: LedgerScope,
  inventoryLotId: string
): Promise<LockedLotRow | null> {
  const lotBalances = Prisma.sql`
      FROM "pharmacy_stock_balances" balance
      JOIN "pharmacy_inventory_lots" lot
        ON lot."id" = balance."inventoryLotId" AND lot."organizationId" = balance."organizationId"
      WHERE balance."organizationId" = ${scope.organizationId}
        AND balance."branchId" = ${scope.branchId}
        AND balance."inventoryLotId" = ${inventoryLotId}
        AND balance."disposition" = 'AVAILABLE'`;
  // DEV-825: lock through the shared helper in the global balance key order,
  // then read in a fresh statement.
  await lockStockRowsFrom(
    db,
    scope.organizationId,
    Prisma.sql`SELECT balance."branchId", balance."inventoryLotId", balance."stockLocationId",
      balance."disposition"::text AS "disposition" ${lotBalances}`,
    { balance: true }
  );
  const rows = await db.$queryRaw<Array<{ onHandUnits: number; unitsPerPack: number }>>(
    Prisma.sql`
      SELECT balance."onHandUnits" AS "onHandUnits", lot."unitsPerPack" AS "unitsPerPack"
      ${lotBalances}`
  );
  if (rows.length === 0) return null;
  const reserved = await db.pharmacySupplierClaim.aggregate({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      inventoryLotId,
      status: 'RESERVED',
    },
    _sum: { reservedUnits: true },
  });
  return {
    onHandUnits: rows.reduce((total, row) => total + Number(row.onHandUnits), 0),
    reservedUnits: reserved._sum.reservedUnits ?? 0,
    unitsPerPack: Number(rows[0]!.unitsPerPack),
  };
}

/** Pharmacy branches use the organization's calendar time zone. Read it once for all lines. */
async function assertReturnWindowsOpen(
  db: ScopedDb,
  organizationId: string,
  lines: readonly { returnWindowEndsAt: Date }[],
  at: Date
) {
  const [organization] = await db.$queryRaw<
    { timezone: string }[]
  >`SELECT timezone FROM organizations WHERE id = ${organizationId}`;
  for (const line of lines) {
    assertReturnWindowOpen({
      returnWindowEndsAt: line.returnWindowEndsAt,
      at,
      timeZone: organization?.timezone,
    });
  }
}

/**
 * Reserve saleable units or bind the whole reviewed hold, then submit the return.
 * From here the claimed quantity is invisible to sale allocation and to any
 * further claim.
 */
export async function submitPurchaseReturn(
  db: ScopedDb,
  scope: LedgerScope,
  input: { purchaseReturnId: string; at: Date }
) {
  const [supplier] = await db.$queryRaw<ReturnSupplier[]>`
    SELECT supplier.id, supplier.name FROM pharmacy_purchase_returns ret
    JOIN pharmacy_suppliers supplier ON supplier."organizationId" = ret."organizationId"
      AND supplier.id = ret."supplierId"
    WHERE ret."organizationId" = ${scope.organizationId} AND ret."branchId" = ${scope.branchId}
      AND ret.id = ${input.purchaseReturnId} FOR UPDATE OF ret`;
  if (!supplier) throw new PharmacySupplierReturnError('CROSS_BRANCH_REFERENCE');
  const found = await loadReturn(db, scope, input.purchaseReturnId, supplier);
  assertPurchaseReturnTransition(found.status as PurchaseReturnStatus, 'SUBMITTED');

  await assertReturnWindowsOpen(db, scope.organizationId, found.lines, input.at);

  // Take the incident document locks before stock, as quality review does.
  const lotIds = [...new Set(found.lines.map((line) => line.inventoryLotId))];
  if (lotIds.length) {
    await db.$queryRaw`SELECT id FROM pharmacy_warehouse_quality_incidents
      WHERE "organizationId" = ${scope.organizationId} AND "branchId" = ${scope.branchId}
        AND "inventoryLotId" IN (${Prisma.join(lotIds)})
        AND status = 'RETURN' AND "supplierReturnLineId" IS NULL
      ORDER BY id COLLATE "C" FOR UPDATE`;
  }
  // DEV-825: lock every line's lot balances in the global key order first, so
  // the per-line claim checks below only re-enter locks this return holds.
  await lockStockRowsFrom(
    db,
    scope.organizationId,
    Prisma.sql`SELECT balance."branchId", balance."inventoryLotId", balance."stockLocationId",
      balance."disposition"::text AS "disposition"
      FROM "pharmacy_stock_balances" balance
      WHERE balance."organizationId" = ${scope.organizationId}
        AND balance."branchId" = ${scope.branchId}
        AND balance."disposition" IN ('AVAILABLE', 'QUARANTINE', 'DAMAGED')
        AND balance."inventoryLotId" IN (${Prisma.join(lotIds.length ? lotIds : [''])})`,
    { balance: true }
  );
  const quality = await eligibleHeldSupplierReturns(db, scope, lotIds);
  const heldLines = new Set<string>();
  for (const line of found.lines) {
    const index = quality.findIndex(
      (q) =>
        q.supplierId === found.supplierId &&
        q.inventoryLotId === line.inventoryLotId &&
        q.stockLocationId === line.stockLocationId &&
        q.quantityUnits === line.quantityUnits
    );
    if (index < 0) continue;
    const [incident] = quality.splice(index, 1);
    const assigned = await db.pharmacyWarehouseQualityIncident.updateMany({
      where: {
        id: incident!.id,
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        inventoryLotId: line.inventoryLotId,
        stockLocationId: line.stockLocationId,
        status: 'RETURN',
        supplierReturnLineId: null,
      },
      data: { supplierReturnLineId: line.id },
    });
    if (assigned.count !== 1) throw new PharmacySupplierReturnError('ALREADY_CLAIMED');
    heldLines.add(line.id);
  }

  for (const line of found.lines) {
    if (!heldLines.has(line.id)) {
      const locked = await lockLotForClaim(db, scope, line.inventoryLotId);
      if (!locked) throw new PharmacySupplierReturnError('ALREADY_CLAIMED');
      assertClaimable({
        onHandUnits: locked.onHandUnits,
        reservedUnits: locked.reservedUnits,
        requestedUnits: line.quantityUnits,
      });
    }
    const claim = await db.pharmacySupplierClaim.create({
      data: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        inventoryLotId: line.inventoryLotId,
        reservedUnits: line.quantityUnits,
        // A quality return already owns physical held stock, so it must not reserve saleable units again.
        ...(heldLines.has(line.id) ? { status: 'SUBMITTED' as const } : {}),
        returnBy: line.returnWindowEndsAt,
        createdById: scope.actorId,
      },
    });
    await postSupplierClaimEntry(db, scope, {
      supplierClaimId: claim.id,
      at: input.at,
    });
    await db.pharmacyPurchaseReturnLine.update({
      where: { id: line.id },
      data: { supplierClaimId: claim.id },
    });
  }

  return db.pharmacyPurchaseReturn.update({
    where: { id: found.id },
    data: {
      status: 'SUBMITTED',
      submittedAt: input.at,
      submittedByUserId: scope.actorId,
    },
    include: { lines: { orderBy: { lineNumber: 'asc' } } },
  });
}

/**
 * The physical arrangement to remove from one location. Loose units go first so
 * a sealed pack is never notionally broken by a removal that did not break one
 * (§8A invariant 17).
 */
async function removalArrangement(
  db: ScopedDb,
  scope: LedgerScope,
  inventoryLotId: string,
  stockLocationId: string,
  units: number,
  unitsPerPack: number,
  disposition: 'AVAILABLE' | 'DAMAGED' | 'QUARANTINE' = 'AVAILABLE'
) {
  // A DRAP reversal needs its original sealed packs and loose units intact.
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
  if (!balance || balance.onHandUnits < units) {
    throw new PharmacySupplierReturnError('INVALID_QUANTITY');
  }
  const looseUnits = Math.min(balance.looseUnits, units);
  const sealedUnits = units - looseUnits;
  if (sealedUnits % unitsPerPack !== 0) throw new PharmacySupplierReturnError('INVALID_QUANTITY');
  return { sealedPacks: sealedUnits / unitsPerPack, looseUnits };
}

type LegacySupplierDispatch = {
  lineId: string;
  purchaseReturnId: string;
  batch: string | null;
  quantity: number;
  supplier: string;
  dispatchedAt: Date;
  sender: string;
};

function pendingSupplierDispatches(scope: LedgerScope) {
  return Prisma.sql`
    FROM pharmacy_purchase_returns d
    JOIN pharmacy_purchase_return_lines l ON l."organizationId" = d."organizationId" AND l."purchaseReturnId" = d.id
    JOIN pharmacy_inventory_lots lot ON lot."organizationId" = l."organizationId" AND lot.id = l."inventoryLotId"
    JOIN pharmacy_manufacturing_batches b ON b."organizationId" = lot."organizationId" AND b.id = lot."manufacturingBatchId"
    JOIN pharmacy_medicines m ON m."organizationId" = b."organizationId" AND m.id = b."medicineId"
    JOIN pharmacy_suppliers s ON s."organizationId" = d."organizationId" AND s.id = d."supplierId"
    LEFT JOIN users u ON u."organizationId" = d."organizationId" AND u.id = d."dispatchedByUserId"
    WHERE d."organizationId" = ${scope.organizationId} AND d."branchId" = ${scope.branchId}
      AND l."legacyOutgoingMovementId" IS NOT NULL
      AND NOT d."dispatchedWithRegisterPolicy" AND d.status IN ('DISPATCHED','SETTLED') AND (
        m.controlled OR EXISTS (SELECT FROM pharmacy_controlled_register_entries purchase
          JOIN pharmacy_stock_movements receipt ON receipt."organizationId" = purchase."organizationId" AND receipt.id = purchase."stockMovementId"
          WHERE purchase."organizationId" = l."organizationId" AND purchase."inventoryLotId" = l."inventoryLotId"
            AND purchase."entryKind" = 'PURCHASE' AND receipt."occurredAt" <= d."dispatchedAt")
      )
      AND NOT EXISTS (SELECT FROM pharmacy_controlled_register_entries e
        WHERE e."organizationId" = l."organizationId" AND e."supplierReturnLineId" = l.id)`;
}

/** Count the admitted branch's unsigned legacy entries without reading every page of evidence. */
export async function countLegacySupplierDispatches(db: ScopedDb, scope: LedgerScope) {
  if (!(await isLiveOrganizationOwner(db, scope.organizationId, scope.actorId))) return null;
  const [row] = await db.$queryRaw<
    { count: number }[]
  >`SELECT COUNT(*)::int AS count ${pendingSupplierDispatches(scope)}`;
  return row.count;
}

/** New controlled dispatches cannot reach DISPATCHED without a register row.
 * This read never signs evidence, consumes a credential or posts stock.
 */
export async function legacySupplierDispatches(db: ScopedDb, scope: LedgerScope, after?: string) {
  if (!(await isLiveOrganizationOwner(db, scope.organizationId, scope.actorId))) return null;
  const rows = await db.$queryRaw<LegacySupplierDispatch[]>`
    SELECT l.id AS "lineId", d.id AS "purchaseReturnId", b."batchNumber" AS batch,
           l."quantityUnits" AS quantity, s.name AS supplier, d."dispatchedAt",
           COALESCE(u.name, d."dispatchedByUserId") AS sender
    ${pendingSupplierDispatches(scope)} AND l.id > ${after ?? ''}
    ORDER BY l.id LIMIT 51`;
  return { rows: rows.slice(0, 50), next: rows.length > 50 ? rows[49]!.lineId : null };
}

/**
 * Post the return. Each line becomes a matched movement pair in the same lot and
 * location, from AVAILABLE or its reviewed hold into RETURN_TO_SUPPLIER.
 * After dispatch no claim may still subtract units from saleable stock.
 */
export async function dispatchPurchaseReturn(
  db: ScopedDb,
  scope: LedgerScope,
  input: {
    purchaseReturnId: string;
    at: Date;
    idempotencyKeyPrefix: string;
    controlledWitness?: ControlledRestorationPin;
    recordLateLineId?: string;
    approvalReason?: string;
  }
) {
  await db.$queryRaw`SELECT id FROM pharmacy_purchase_returns WHERE "organizationId"=${scope.organizationId}
    AND "branchId"=${scope.branchId} AND id=${input.purchaseReturnId} FOR UPDATE`;
  const found = await db.pharmacyPurchaseReturn.findFirst({
    where: {
      id: input.purchaseReturnId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
    },
    include: {
      supplier: { select: { name: true } },
      lines: {
        orderBy: { lineNumber: 'asc' },
        include: {
          supplierClaim: { select: { status: true } },
          lot: {
            select: {
              unitsPerPack: true,
              batch: { select: { medicine: { select: { controlled: true } } } },
            },
          },
        },
      },
    },
  });
  if (!found) throw new PharmacySupplierReturnError('CROSS_BRANCH_REFERENCE');
  const sent = found.status === 'DISPATCHED' || found.status === 'SETTLED';
  const lateLine = input.recordLateLineId
    ? found.lines.find((line) => line.id === input.recordLateLineId)
    : null;
  if (input.recordLateLineId) {
    if (!(await isLiveOrganizationOwner(db, scope.organizationId, scope.actorId))) {
      throw new PharmacySupplierReturnError('LATE_OWNER_REQUIRED');
    }
    if (
      !sent ||
      found.dispatchedWithRegisterPolicy ||
      !found.dispatchedAt ||
      !lateLine ||
      (await db.pharmacyControlledRegisterEntry.findFirst({
        where: { organizationId: scope.organizationId, supplierReturnLineId: lateLine.id },
        select: { id: true },
      }))
    ) {
      throw new PharmacySupplierReturnError('LATE_DISPATCH_UNAVAILABLE');
    }
    if (!lateLine.legacyOutgoingMovementId)
      throw new PharmacySupplierReturnError('LATE_MOVEMENT_UNCLEAR');
  } else {
    if (sent) throw new PharmacySupplierReturnError('ALREADY_DISPATCHED');
    assertPurchaseReturnTransition(found.status as PurchaseReturnStatus, 'DISPATCHED');
    await assertReturnWindowsOpen(db, scope.organizationId, found.lines, input.at);
  }
  const controlled =
    Boolean(lateLine) || found.lines.some((line) => line.lot.batch.medicine.controlled);
  const witness = controlled
    ? await authorizeControlledRestoration(
        db,
        scope,
        input.controlledWitness,
        'pharmacy:dispense',
        {
          supplierDispatch: true,
          allowSoloSelfWitness: true,
          lateOwnerApproval: Boolean(lateLine),
          approvalReason: input.approvalReason,
        }
      )
    : undefined;
  if (controlled) await lockRegister(db, scope.organizationId, scope.branchId);

  if (input.recordLateLineId) {
    if (!lateLine?.legacyOutgoingMovementId || !found.dispatchedAt || !witness)
      throw new PharmacySupplierReturnError('LATE_DISPATCH_UNAVAILABLE');
    await appendControlledSupplierReturn(db, scope, {
      supplierId: found.supplierId,
      supplierName: found.supplier.name,
      lineId: lateLine.id,
      inventoryLotId: lateLine.inventoryLotId,
      movementId: lateLine.legacyOutgoingMovementId,
      quantity: lateLine.quantityUnits,
      lateDispatchAt: found.dispatchedAt,
      approvalReason: input.approvalReason,
      witness,
    });
    return loadReturn(db, scope, found.id);
  }

  const decisions = await db.pharmacyWarehouseQualityIncident.findMany({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      supplierReturnLineId: { in: found.lines.map((line) => line.id) },
    },
    select: {
      supplierReturnLineId: true,
      sourceKey: true,
      status: true,
      inventoryLotId: true,
      stockLocationId: true,
      quantityUnits: true,
      quarantineUnits: true,
    },
  });
  const heldSources = new Map(decisions.map((q) => [q.supplierReturnLineId, q]));
  const allocations = found.lines.map((line) => {
    const incident = heldSources.get(line.id);
    // Before dispatch a SUBMITTED claim represents held stock. Never silently
    // debit AVAILABLE when the reviewed source is missing or no longer matches.
    if (!incident) {
      if (line.supplierClaim?.status === 'SUBMITTED')
        throw new PharmacySupplierReturnError('ALREADY_CLAIMED');
      return { line, disposition: 'AVAILABLE' as const };
    }
    const damaged = incident.sourceKey.startsWith('damage:');
    if (
      incident.status !== 'RETURN' ||
      line.supplierClaim?.status !== 'SUBMITTED' ||
      incident.inventoryLotId !== line.inventoryLotId ||
      incident.stockLocationId !== line.stockLocationId ||
      (damaged ? incident.quantityUnits : incident.quarantineUnits) !== line.quantityUnits
    )
      throw new PharmacySupplierReturnError('ALREADY_CLAIMED');
    if (line.lot.batch.medicine.controlled)
      throw new PharmacySupplierReturnError('REGISTER_REFUSED');
    return { line, disposition: damaged ? ('DAMAGED' as const) : ('QUARANTINE' as const) };
  });
  // DEV-825: take all movement balances in global order before reading any arrangements.
  await lockStockBalances(
    db,
    scope,
    allocations.flatMap(({ line, disposition }) =>
      [disposition, 'RETURN_TO_SUPPLIER'].map((source) => ({
        inventoryLotId: line.inventoryLotId,
        stockLocationId: line.stockLocationId,
        disposition: source,
      }))
    )
  );
  for (const [index, { line, disposition }] of allocations.entries()) {
    const arrangement = await removalArrangement(
      db,
      scope,
      line.inventoryLotId,
      line.stockLocationId,
      line.quantityUnits,
      line.lot.unitsPerPack,
      disposition
    );
    // ADJUSTMENT on both legs, exactly as `quarantinePart` does: this is a
    // disposition move within one lot and location, and the ledger's direction
    // CHECK requires a RETURN movement to be positive, so the outgoing leg could
    // not be a RETURN even though that is what the document is called. The
    // meaning lives in the disposition, which is where every reader of the
    // balance projection looks for it.
    const common = {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      inventoryLotId: line.inventoryLotId,
      stockLocationId: line.stockLocationId,
      kind: 'ADJUSTMENT' as const,
      actorId: scope.actorId,
      reason: line.reason,
      occurredAt: input.at,
    };
    const outgoing = await db.pharmacyStockMovement.create({
      data: {
        ...common,
        disposition,
        quantityUnits: -line.quantityUnits,
        sealedPackDelta: -arrangement.sealedPacks,
        looseUnitDelta: -arrangement.looseUnits,
        idempotencyKey: line.lot.batch.medicine.controlled
          ? `supplier-return:${line.id}:out`
          : `${input.idempotencyKeyPrefix}:${index}:out`,
      },
    });
    await db.pharmacyStockMovement.create({
      data: {
        ...common,
        disposition: 'RETURN_TO_SUPPLIER',
        quantityUnits: line.quantityUnits,
        sealedPackDelta: arrangement.sealedPacks,
        looseUnitDelta: arrangement.looseUnits,
        idempotencyKey: `${input.idempotencyKeyPrefix}:${index}:returned`,
      },
    });
    if (disposition === 'QUARANTINE') {
      await reconcileQuarantineHolds(db, scope, line, {
        movementId: outgoing.id,
        reason: line.reason,
      });
    }
    if (witness && line.lot.batch.medicine.controlled) {
      await appendControlledSupplierReturn(db, scope, {
        supplierId: found.supplierId,
        supplierName: found.supplier.name,
        lineId: line.id,
        inventoryLotId: line.inventoryLotId,
        movementId: outgoing.id,
        approvalReason: witness.soloSelfWitness ? input.approvalReason : undefined,
        quantity: line.quantityUnits,
        witness,
      });
    }
    if (line.supplierClaimId) {
      await db.pharmacySupplierClaim.update({
        where: { id: line.supplierClaimId },
        data: { status: 'SUBMITTED' },
      });
    }
  }

  return db.pharmacyPurchaseReturn.update({
    where: { id: found.id },
    data: {
      status: 'DISPATCHED',
      dispatchedAt: input.at,
      dispatchedByUserId: scope.actorId,
    },
    include: { lines: { orderBy: { lineNumber: 'asc' } } },
  });
}

/**
 * Raise the debit note for a dispatched return. Its expected credit is frozen
 * from the return lines, so what the pharmacy claimed stays legible even after
 * the supplier has paid something different.
 */
export async function issueDebitNote(
  db: ScopedDb,
  scope: LedgerScope,
  input: { purchaseReturnId: string; reference: string; at: Date }
) {
  const found = await loadReturn(db, scope, input.purchaseReturnId);
  if (found.status !== 'DISPATCHED') throw new PharmacySupplierReturnError('INVALID_TRANSITION');
  return db.pharmacyDebitNote.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      supplierId: found.supplierId,
      purchaseReturnId: found.id,
      reference: input.reference,
      expectedCreditMinor: expectedCreditForLines(found.lines),
      issuedByUserId: scope.actorId,
      issuedAt: input.at,
    },
  });
}

/** Record a credit note the supplier actually issued. Append-only from here. */
export async function recordSupplierCredit(
  db: ScopedDb,
  scope: LedgerScope,
  input: { supplierId: string; reference: string; amountMinor: number; receivedAt: Date }
) {
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
    throw new PharmacySupplierReturnError('INVALID_MONEY');
  }
  const supplier = await db.pharmacySupplier.findFirst({
    where: { id: input.supplierId, organizationId: scope.organizationId },
  });
  if (!supplier) throw new PharmacySupplierReturnError('CROSS_TENANT_REFERENCE');
  return db.pharmacySupplierCredit.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      supplierId: input.supplierId,
      reference: input.reference,
      amountMinor: input.amountMinor,
      receivedAt: input.receivedAt,
      recordedByUserId: scope.actorId,
    },
  });
}

/**
 * Lock the supplier credit row, then the debit note row, FOR UPDATE. Every
 * allocation takes them in that order, so two allocations never wait on each
 * other in opposite order. Under READ COMMITTED the reads that follow the locks
 * see every allocation a competing transaction committed while this one waited,
 * so both ceilings are measured against the true remainder. A missing row
 * simply locks nothing; the reads below still refuse it as NOT_FOUND.
 */
async function lockAllocationPair(
  db: ScopedDb,
  scope: LedgerScope,
  input: { supplierCreditId: string; debitNoteId: string }
): Promise<void> {
  await db.$queryRaw(
    Prisma.sql`
      SELECT credit."id"
      FROM "pharmacy_supplier_credits" credit
      WHERE credit."organizationId" = ${scope.organizationId}
        AND credit."branchId" = ${scope.branchId}
        AND credit."id" = ${input.supplierCreditId}
      FOR UPDATE`
  );
  await db.$queryRaw(
    Prisma.sql`
      SELECT note."id"
      FROM "pharmacy_debit_notes" note
      WHERE note."organizationId" = ${scope.organizationId}
        AND note."branchId" = ${scope.branchId}
        AND note."id" = ${input.debitNoteId}
      FOR UPDATE`
  );
}

/**
 * Settle part or all of a debit note from a recorded credit. The two ceilings —
 * the credit's unallocated remainder and the note's outstanding balance — are
 * both enforced, and the actor who submitted the return may not be the one
 * closing the money on it (§8A invariant 26).
 */
export async function allocateSupplierCredit(
  db: ScopedDb,
  scope: LedgerScope,
  input: { supplierCreditId: string; debitNoteId: string; amountMinor: number; at: Date }
) {
  await lockAllocationPair(db, scope, input);
  const [credit, note] = await Promise.all([
    db.pharmacySupplierCredit.findFirst({
      where: {
        id: input.supplierCreditId,
        organizationId: scope.organizationId,
        branchId: scope.branchId,
      },
    }),
    db.pharmacyDebitNote.findFirst({
      where: {
        id: input.debitNoteId,
        organizationId: scope.organizationId,
        branchId: scope.branchId,
      },
      include: { allocations: true, purchaseReturn: true },
    }),
  ]);
  if (!credit || !note) throw new PharmacySupplierReturnError('NOT_FOUND');
  if (credit.supplierId !== note.supplierId) {
    throw new PharmacySupplierReturnError('CROSS_TENANT_REFERENCE');
  }
  if (note.status === 'CANCELLED') throw new PharmacySupplierReturnError('INVALID_TRANSITION');
  if (note.purchaseReturn.submittedByUserId) {
    assertSettlementSegregation({
      submittedByUserId: note.purchaseReturn.submittedByUserId,
      allocatedByUserId: scope.actorId,
    });
  }

  const [creditAllocated, creditSetOff] = await Promise.all([
    db.pharmacySupplierCreditAllocation.aggregate({
      where: { organizationId: scope.organizationId, supplierCreditId: credit.id },
      _sum: { amountMinor: true },
    }),
    // DEV-694: a credit already set off (or awaiting approval to be set off)
    // against an AP bill cannot also settle a debit note.
    db.pharmacyApCreditSetOff.aggregate({
      where: {
        organizationId: scope.organizationId,
        supplierCreditId: credit.id,
        status: { in: ['APPROVED', 'PENDING'] },
      },
      _sum: { amountMinor: true },
    }),
  ]);
  const position = creditPosition({
    expectedCreditMinor: note.expectedCreditMinor,
    allocations: note.allocations,
  });
  assertAllocatable({
    amountMinor: input.amountMinor,
    creditAmountMinor: credit.amountMinor,
    creditAlreadyAllocatedMinor:
      (creditAllocated._sum.amountMinor ?? 0) + (creditSetOff._sum.amountMinor ?? 0),
    noteExpectedCreditMinor: note.expectedCreditMinor,
    noteAlreadyReceivedMinor: position.receivedCreditMinor,
  });

  const allocation = await db.pharmacySupplierCreditAllocation.create({
    data: {
      organizationId: scope.organizationId,
      supplierCreditId: credit.id,
      debitNoteId: note.id,
      amountMinor: input.amountMinor,
      allocatedByUserId: scope.actorId,
    },
  });
  const settled = creditPosition({
    expectedCreditMinor: note.expectedCreditMinor,
    allocations: [...note.allocations, allocation],
  });
  const updatedNote = await db.pharmacyDebitNote.update({
    where: { id: note.id },
    data: { status: settled.status },
  });
  if (settled.status === 'SETTLED') {
    assertPurchaseReturnTransition(note.purchaseReturn.status as PurchaseReturnStatus, 'SETTLED');
    await db.pharmacyPurchaseReturn.update({
      where: { id: note.purchaseReturnId },
      data: { status: 'SETTLED', settledAt: input.at },
    });
  }
  return { allocation, debitNote: updatedNote, position: settled };
}

export type DebitNotePosition = CreditPosition & {
  debitNoteId: string;
  reference: string;
  supplierId: string;
  purchaseReturnId: string;
};

/**
 * PUR-06 acceptance: expected vs received credit, visible side by side. The two
 * figures come from different tables — the frozen claim on the note, the sum of
 * what the supplier allocated beneath it — so neither can silently become the
 * other.
 */
export async function debitNotePositions(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>,
  filter: { supplierId?: string } = {}
): Promise<DebitNotePosition[]> {
  const notes = await db.pharmacyDebitNote.findMany({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      ...(filter.supplierId ? { supplierId: filter.supplierId } : {}),
    },
    include: { allocations: true },
    orderBy: { issuedAt: 'asc' },
  });
  return notes.map((note) => ({
    debitNoteId: note.id,
    reference: note.reference,
    supplierId: note.supplierId,
    purchaseReturnId: note.purchaseReturnId,
    ...creditPosition({
      expectedCreditMinor: note.expectedCreditMinor,
      allocations: note.allocations,
      cancelled: note.status === 'CANCELLED',
    }),
  }));
}
