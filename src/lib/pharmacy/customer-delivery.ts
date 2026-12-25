import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { currentPharmacyBusinessDate } from './business-day-clock';
import type { LedgerScope } from './stock-ledger';
import { refundPharmacyTenderRouted } from './refund-entry';
import { applyPharmacyTender, saleTotalMinor } from './settlement';
import { pricePrepaidSale } from './prepaid-discount';
import { PREPAID_PROVIDER } from './prepaid-tiers';
import { lockRegister } from './controlled-register';
import { changeSaleStatus, returnSaleLine, prepareOrderReturn } from './sales';
import { quarantinePart } from './inventory-operations';
import { releaseOrderReservations } from './customer-ordering';
import { lockStockBalances } from './stock-lock-order';

export class PharmacyDeliveryError extends Error {}

/**
 * DEV-943: the drawer day a remittance or returned-cash refund books on. Without a client
 * date it is today on the caller's own organisation clock (the day the counter stamps and
 * the close opens on), never the UTC day: 00:00–04:59 PKT is already the next shop day.
 * DEV-958A: on the branch's clock, so a branch whose day ends at 05:00 books 00:30 on the
 * day before, on the drawer opened that day.
 */
async function drawerBusinessDate(
  db: ScopedDb,
  scope: { organizationId: string; branchId: string },
  input: { deviceId?: string; businessDate?: Date }
): Promise<Date | undefined> {
  if (input.businessDate || !input.deviceId) return input.businessDate;
  // DEV-958A: on the branch's clock, whose day ends at its "day ends at" hour.
  return currentPharmacyBusinessDate(db, scope);
}

export const orderWitnessInput = z
  .object({
    staffProfileId: z.string().trim().min(1).max(128),
    pin: z.string().regex(/^\d{4,8}$/),
  })
  .strict();
export const deliveryCommandInput = z
  .object({
    branchId: z.string().min(1).max(128),
    orderId: z.string().min(1).max(128),
    action: z.enum([
      'COLLECT',
      'REMIT',
      'VARIANCE',
      'REFUSED',
      'FAILED',
      'CASH_RETURN',
      'PHYSICAL_RETURN',
    ]),
    amountMinor: z.number().int().positive().safe().optional(),
    reference: z.string().trim().min(1).max(160),
    requestKey: z.string().min(1).max(128),
    deviceId: z.string().min(1).max(128).optional(),
    businessDate: z.date().optional(),
    quarantineLocationId: z.string().min(1).max(128).optional(),
    // DEV-647 / DEV-786: a physical return that refunds cash or returns a completed sale needs
    // the manager's or owner's own PIN.
    controlledWitness: orderWitnessInput.optional(),
    managerPin: z
      .string()
      .regex(/^\d{4,8}$/)
      .optional(),
  })
  .strict();
type Evidence = { action: string; amountMinor: number | null };
type Command = Pick<
  z.infer<typeof deliveryCommandInput>,
  'action' | 'amountMinor' | 'reference' | 'requestKey'
>;
export function deliveryTotals(rows: Evidence[]) {
  const sum = (action: string) =>
    rows
      .filter((row) => row.action === action)
      .reduce((total, row) => total + (row.amountMinor ?? 0), 0);
  const collectedMinor = sum('COLLECT'),
    remittedMinor = sum('REMIT'),
    returnedMinor = sum('CASH_RETURN');
  if (![collectedMinor, remittedMinor, returnedMinor].every(Number.isSafeInteger))
    throw new PharmacyDeliveryError('INVALID_AMOUNT');
  return {
    collectedMinor,
    remittedMinor,
    returnedMinor,
    custodyMinor: collectedMinor - remittedMinor - returnedMinor,
    failed: rows.some((row) => ['REFUSED', 'FAILED'].includes(row.action)),
    physicallyReturned: rows.some((row) => row.action === 'PHYSICAL_RETURN'),
  };
}
function assertDeliveryFulfillment(fulfillment: string, action: Command['action']) {
  if (fulfillment !== 'DELIVER' && ['REFUSED', 'FAILED', 'PHYSICAL_RETURN'].includes(action)) {
    throw new PharmacyDeliveryError('INVALID_FULFILLMENT');
  }
}

export function validateDeliveryCommand(
  order: {
    status: string;
    fulfillment: string;
    intendedPaymentMethod: string;
    runnerUserId: string | null;
    counterSaleId: string | null;
    expectedMinor: number;
  },
  rows: Evidence[],
  input: Command,
  actorId: string
) {
  assertDeliveryFulfillment(order.fulfillment, input.action);
  const totals = deliveryTotals(rows);
  if (
    !['READY_FOR_COLLECTION', 'OUT_FOR_DELIVERY', 'COMPLETED'].includes(order.status) ||
    totals.physicallyReturned
  )
    throw new PharmacyDeliveryError('INVALID_STATE');
  const monetary = ['COLLECT', 'REMIT', 'CASH_RETURN'].includes(input.action);
  if (monetary && (!Number.isSafeInteger(input.amountMinor) || input.amountMinor! <= 0))
    throw new PharmacyDeliveryError('INVALID_AMOUNT');
  if (!monetary && input.amountMinor !== undefined)
    throw new PharmacyDeliveryError('INVALID_AMOUNT');
  if (
    ['COLLECT', 'REMIT', 'CASH_RETURN', 'VARIANCE'].includes(input.action) &&
    (order.fulfillment !== 'DELIVER' ||
      order.intendedPaymentMethod !== 'CASH' ||
      !order.counterSaleId)
  )
    throw new PharmacyDeliveryError('COD_SALE_REQUIRED');
  if (input.action === 'COLLECT') {
    if (actorId !== order.runnerUserId) throw new PharmacyDeliveryError('RUNNER_REQUIRED');
    if (totals.failed || order.status !== 'OUT_FOR_DELIVERY')
      throw new PharmacyDeliveryError('INVALID_STATE');
    if (totals.collectedMinor + input.amountMinor! > order.expectedMinor)
      throw new PharmacyDeliveryError('INVALID_AMOUNT');
  }
  if (input.action === 'REMIT') {
    if (actorId === order.runnerUserId)
      throw new PharmacyDeliveryError('INDEPENDENT_RECEIVER_REQUIRED');
    if (
      input.amountMinor! > totals.custodyMinor ||
      totals.remittedMinor + input.amountMinor! > order.expectedMinor
    )
      throw new PharmacyDeliveryError('INVALID_AMOUNT');
  }
  if (input.action === 'CASH_RETURN') {
    if (actorId !== order.runnerUserId) throw new PharmacyDeliveryError('RUNNER_REQUIRED');
    if (!totals.failed || input.amountMinor! > totals.custodyMinor)
      throw new PharmacyDeliveryError('INVALID_AMOUNT');
  }
  if (
    ['REFUSED', 'FAILED'].includes(input.action) &&
    (totals.failed || order.status === 'COMPLETED')
  )
    throw new PharmacyDeliveryError('INVALID_STATE');
  if (input.action === 'PHYSICAL_RETURN') {
    if (!totals.failed) throw new PharmacyDeliveryError('REFUSAL_REQUIRED');
    if (totals.custodyMinor !== 0) throw new PharmacyDeliveryError('CASH_RECONCILIATION_REQUIRED');
    if (actorId === order.runnerUserId)
      throw new PharmacyDeliveryError('INDEPENDENT_RECEIVER_REQUIRED');
  }
  return totals;
}

// Caller supplies an authenticated tenant transaction. Every command serializes on the order.
export async function recordDeliveryCommand(
  db: ScopedDb,
  scope: LedgerScope,
  input: z.infer<typeof deliveryCommandInput>,
  /**
   * DEV-647 / DEV-786: refunds and returns of a completed sale need a manager or owner.
   * Without an authorizer, neither runs.
   */
  options: {
    authorizeRefund?: () => Promise<void>;
    /** DEV-821: whether the actor is a manager or owner, who may use any open till. */
    actorIsManager?: boolean;
  } = {}
) {
  // DEV-821: a COD remit goes only into a till the actor runs, unless a manager or owner.
  const drawerOperator = {
    kind: 'COUNTER',
    actorIsManager: options.actorIsManager === true,
  } as const;
  deliveryCommandInput.parse(input);
  if (input.branchId !== scope.branchId) throw new PharmacyDeliveryError('ORDER_NOT_FOUND');
  const [restriction] = await db.$queryRaw<{ branchId: string | null }[]>(
    Prisma.sql`SELECT nullif(current_setting('app.current_branch_id', true), '') AS "branchId"`
  );
  if (restriction?.branchId && restriction.branchId !== scope.branchId)
    throw new PharmacyDeliveryError('ORDER_NOT_FOUND');
  await db.$queryRaw(
    Prisma.sql`SELECT set_config('app.current_branch_id', ${scope.branchId}, true)`
  );
  await db.$queryRaw(
    Prisma.sql`SELECT id FROM pharmacy_customer_orders WHERE "organizationId"=${scope.organizationId} AND "branchId"=${scope.branchId} AND id=${input.orderId} FOR UPDATE`
  );
  const order = await db.pharmacyCustomerOrder.findFirst({
    where: { organizationId: scope.organizationId, branchId: scope.branchId, id: input.orderId },
    include: {
      shopOrder: { select: { totalMinor: true } },
      deliveryEvidence: { orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }] },
      counterSale: {
        include: {
          lines: {
            include: {
              medicine: { select: { rx: true, restricted: true, controlled: true } },
              allocations: { include: { lot: { select: { unitCostMinor: true } } } },
              returnLines: true,
            },
          },
          tenders: { include: { refunds: true } },
        },
      },
    },
  });
  if (!order) throw new PharmacyDeliveryError('ORDER_NOT_FOUND');
  assertDeliveryFulfillment(order.fulfillment, input.action);
  const fingerprint = createHash('sha256')
    // The PIN is a credential, not part of the command: replays need not repeat it.
    .update(
      JSON.stringify({
        ...input,
        managerPin: undefined,
        controlledWitness: undefined,
        actorId: scope.actorId,
      })
    )
    .digest('hex');
  const prior = order.deliveryEvidence.find((row) => row.requestKey === input.requestKey);
  if (prior) {
    if (prior.fingerprint !== fingerprint) throw new PharmacyDeliveryError('IDEMPOTENCY_CONFLICT');
    return { evidence: prior, totals: deliveryTotals(order.deliveryEvidence), replayed: true };
  }
  // DEV-863: the rider collects and remits the bill after the customer's prepaid tier discount.
  // The first collection freezes it under the customer lock; from then on nothing reprices the
  // bill, so later prepaid activity cannot make the collected cash wrong.
  const collected = order.deliveryEvidence.some((row) => row.action === 'COLLECT');
  const counterSale =
    order.counterSale && !collected && !order.shopOrder
      ? await pricePrepaidSale(db, order.counterSale, input.action === 'COLLECT')
      : order.counterSale;
  const totals = validateDeliveryCommand(
    { ...order, expectedMinor: counterSale ? saleTotalMinor(counterSale.lines) : 0 },
    order.deliveryEvidence,
    input,
    scope.actorId
  );
  if (input.action === 'REMIT') {
    const businessDate = await drawerBusinessDate(db, scope, input);
    if (!input.deviceId || !businessDate) throw new PharmacyDeliveryError('DRAWER_REQUIRED');
    await applyPharmacyTender(
      db,
      scope,
      {
        saleId: order.counterSaleId!,
        deviceId: input.deviceId,
        businessDate,
        type: 'CASH',
        amountMinor: input.amountMinor!,
        cashReceivedMinor: input.amountMinor!,
        idempotencyKey: `cod:${order.id}:${input.requestKey}`,
      },
      undefined,
      {
        drawerOperator,
        prepaidPricingFrozen: collected,
        ...(order.shopOrder ? { deliveryOrderId: order.id } : {}),
      }
    );
  }
  if (input.action === 'PHYSICAL_RETURN') {
    if (order.counterSaleId) {
      await db.$queryRaw(
        Prisma.sql`SELECT id FROM pharmacy_sales WHERE id=${order.counterSaleId} AND "organizationId"=${scope.organizationId} AND "branchId"=${scope.branchId} FOR UPDATE`
      );
      const sale = await db.pharmacySale.findFirst({
        where: {
          id: order.counterSaleId,
          organizationId: scope.organizationId,
          branchId: scope.branchId,
        },
        include: {
          lines: {
            include: {
              allocations: true,
              returnLines: true,
              medicine: { select: { controlled: true } },
            },
          },
          tenders: { include: { refunds: true } },
        },
      });
      if (!sale) throw new PharmacyDeliveryError('ORDER_NOT_FOUND');
      // Returning custody is not permission to erase tender history. Refund actual cash first.
      if (sale.status === 'OPEN' && sale.tenders.length) {
        // DEV-863: a prepaid wallet tender is restored to the customer's balance below.
        if (
          sale.tenders.some(
            (tender) => tender.type !== 'CASH' && tender.provider !== PREPAID_PROVIDER
          )
        )
          throw new PharmacyDeliveryError('PAYMENT_RECONCILIATION_REQUIRED');
        const businessDate = await drawerBusinessDate(db, scope, input);
        if (!input.deviceId || !businessDate) throw new PharmacyDeliveryError('DRAWER_REQUIRED');
        const refundDue = sale.tenders.some(
          (tender) =>
            tender.amountMinor > tender.refunds.reduce((n, refund) => n + refund.amountMinor, 0)
        );
        if (refundDue) {
          if (!options.authorizeRefund)
            throw new PharmacyDeliveryError('REFUND_AUTHORIZATION_REQUIRED');
          await options.authorizeRefund();
        }
        for (const tender of sale.tenders) {
          const remaining =
            tender.amountMinor - tender.refunds.reduce((n, refund) => n + refund.amountMinor, 0);
          if (remaining > 0)
            await refundPharmacyTenderRouted(
              db,
              scope,
              {
                originalTenderId: tender.id,
                deviceId: input.deviceId,
                businessDate,
                amountMinor: remaining,
                reason: `Physical failed-delivery return: ${input.reference}`,
                idempotencyKey: `delivery-cancel:${order.id}:${tender.id}`,
              },
              // Reached only after the manager/owner refund authorization above.
              {
                drawerOperator: { kind: 'COUNTER', actorIsManager: true },
                ...(order.shopOrder ? { deliveryOrderId: order.id } : {}),
              },
              // Only cash and prepaid tenders get here (any other tender is refused above), so
              // no provider is ever asked.
              null
            );
        }
      }
      if (sale.status === 'COMPLETED') {
        if (!input.quarantineLocationId) throw new PharmacyDeliveryError('QUARANTINE_REQUIRED');
        const unreturned = sale.lines.map((line) => ({
          line,
          units:
            line.canonicalUnits - line.returnLines.reduce((n, row) => n + row.canonicalUnits, 0),
        }));
        // DEV-786: returning a completed sale reverses it like a refund, so it needs the same
        // manager-or-owner PIN before any stock or refund liability moves.
        if (unreturned.some(({ units }) => units)) {
          if (!options.authorizeRefund)
            throw new PharmacyDeliveryError('REFUND_AUTHORIZATION_REQUIRED');
          await options.authorizeRefund();
        }
        const controlled = unreturned.some(({ line, units }) => units && line.medicine?.controlled);
        const restore =
          controlled || order.shopOrder
            ? await prepareOrderReturn(db, scope, controlled, input.controlledWitness)
            : (item: Parameters<typeof returnSaleLine>[2]) => returnSaleLine(db, scope, item);
        for (const { line, units } of unreturned) {
          if (units)
            await restore({
              saleLineId: line.id,
              canonicalUnits: units,
              quarantineLocationId: input.quarantineLocationId,
              disposition: 'QUARANTINE',
              reason: 'Failed delivery physically returned',
              integrityDecision: input.reference,
              idempotencyKey: `delivery-return:${order.id}:${line.id}`,
            });
        }
      } else if (sale.status === 'OPEN') {
        const movements = new Map<string, { stockLocationId: string }>();
        for (const line of sale.lines)
          for (const allocation of line.allocations) {
            const movement = await db.pharmacyStockMovement.findFirst({
              where: {
                id: allocation.stockMovementId,
                organizationId: scope.organizationId,
                branchId: scope.branchId,
              },
            });
            if (!movement) throw new PharmacyDeliveryError('RESERVATION_UNAVAILABLE');
            movements.set(allocation.id, movement);
          }
        if (sale.lines.some((line) => line.medicine?.controlled))
          await lockRegister(db, scope.organizationId, scope.branchId);
        // DEV-825: the void puts the units back AVAILABLE and the quarantine moves
        // them on, so lock every balance both touch first, in the global key order.
        await lockStockBalances(
          db,
          scope,
          sale.lines.flatMap((line) =>
            line.allocations.flatMap((allocation) =>
              (['AVAILABLE', 'QUARANTINE'] as const).map((disposition) => ({
                inventoryLotId: allocation.inventoryLotId,
                stockLocationId: movements.get(allocation.id)!.stockLocationId,
                disposition,
              }))
            )
          )
        );
        await changeSaleStatus(
          db,
          scope,
          sale.id,
          'void',
          { kind: 'FAILED_DELIVERY_RETURN' },
          'Failed delivery physically returned',
          ...(input.controlledWitness ? ([input.controlledWitness] as const) : [])
        );
        for (const line of sale.lines)
          for (const allocation of line.allocations) {
            const movement = movements.get(allocation.id)!;
            await quarantinePart(db, scope, {
              inventoryLotId: allocation.inventoryLotId,
              stockLocationId: movement.stockLocationId,
              units: allocation.canonicalUnits,
              reason: 'Physical delivery return pending inspection',
              idempotencyKeyPrefix: `delivery-quarantine:${order.id}:${allocation.id}`,
              hold: 'DELIVERY_RETURN',
            });
          }
      } else throw new PharmacyDeliveryError('INVALID_STATE');
    } else {
      const reservations = await db.pharmacyRestockReservation.findMany({
        where: {
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          status: 'RESERVED',
          interest: { orderLine: { orderId: order.id } },
        },
        orderBy: [{ inventoryLotId: 'asc' }, { stockLocationId: 'asc' }, { id: 'asc' }],
      });
      if (!reservations.length) throw new PharmacyDeliveryError('RESERVATION_UNAVAILABLE');
      // DEV-825: every balance the quarantine moves touch, locked once in key order.
      await lockStockBalances(
        db,
        scope,
        reservations.flatMap((reservation) =>
          (['AVAILABLE', 'QUARANTINE'] as const).map((disposition) => ({
            inventoryLotId: reservation.inventoryLotId,
            stockLocationId: reservation.stockLocationId,
            disposition,
          }))
        )
      );
      await releaseOrderReservations(db, scope, order.id);
      for (const reservation of reservations)
        await quarantinePart(db, scope, {
          inventoryLotId: reservation.inventoryLotId,
          stockLocationId: reservation.stockLocationId,
          units: reservation.reservedUnits,
          reason: 'Physical delivery return pending inspection',
          idempotencyKeyPrefix: `delivery-quarantine:${order.id}:${reservation.id}`,
          hold: 'DELIVERY_RETURN',
        });
    }
  }
  const evidence = await db.pharmacyOrderDeliveryEvidence.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      orderId: order.id,
      actorUserId: scope.actorId,
      action: input.action,
      amountMinor: input.action === 'VARIANCE' ? totals.custodyMinor : input.amountMinor,
      reference: input.reference,
      requestKey: input.requestKey,
      fingerprint,
    },
  });
  if (input.action === 'PHYSICAL_RETURN')
    await db.pharmacyCustomerOrder.update({
      where: { organizationId_id: { organizationId: scope.organizationId, id: order.id } },
      data: { status: 'RETURNED' },
    });
  return {
    evidence,
    totals: deliveryTotals([...order.deliveryEvidence, evidence]),
    replayed: false,
  };
}
