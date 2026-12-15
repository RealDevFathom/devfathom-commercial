import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { receiveLot } from '@/lib/pharmacy/stock-ledger';
import {
  calls,
  FUTURE,
  PAST,
  fixture,
  writeCount,
  type Fixture,
} from './pharmacy-purchasing.d23.a';

// Keep the first call and its evidence visible across a duplicate-key refusal, like two independent requests.
async function retry<T>(
  db: ScopedDb,
  run: () => Promise<T>,
  read: () => Promise<unknown>,
  code: string,
  message?: string
) {
  const before = await read();
  const result = await run();
  const once = await read();
  expect(once).not.toEqual(before);
  await db.$executeRawUnsafe('SAVEPOINT d23_retry');
  await expect(run()).rejects.toMatchObject({ code, ...(message ? { message } : {}) });
  await db.$executeRawUnsafe('ROLLBACK TO SAVEPOINT d23_retry');
  await db.$executeRawUnsafe('RELEASE SAVEPOINT d23_retry');
  expect(await read()).toEqual(once);
  return result;
}

async function stock(f: Fixture, branchId = f.own.branchId, stockLocationId = f.own.locationId) {
  const batch = await f.db.pharmacyManufacturingBatch.create({
    data: {
      medicineId: f.own.medicineId,
      batchNumber: 'D23-STOCK',
      expiresAt: FUTURE,
      expiryPrecision: 'DAY',
    },
  });
  return (
    await receiveLot(
      f.db,
      { organizationId: f.organizationId, actorId: f.actorId, branchId },
      {
        manufacturingBatchId: batch.id,
        packLevelId: f.own.packId,
        stockLocationId,
        unitsPerPack: 1,
        supplierName: f.own.supplierId,
        supplierInvoiceRef: 'D23-LOT',
        unitCostMinor: 100,
        printedMrpMinor: 1000,
        receivedExpiresAt: FUTURE,
        receivedExpiryPrecision: 'DAY',
        quantityUnits: 20,
        idempotencyKey: 'fixture-opening',
        receivedAt: PAST,
      }
    )
  ).lot;
}

async function destination(f: Fixture) {
  const id = f.own.otherBranchId;
  await f.db.pharmacyBranch.create({
    data: {
      id,
      code: id,
      name: id,
      addressLine: 'Fixture lane',
      city: 'Fixture city',
      provinceCode: 'PB',
    },
  });
  await f.db.pharmacyBranchAssignment.create({ data: { branchId: id, userId: f.actorId } });
  return f.db.pharmacyStockLocation.create({
    data: { branchId: id, code: 'STORE', name: 'Fixture shelf', kind: 'STORE' },
  });
}

export function registerRetryCases() {
  describe('authorized retries', () => {
    it('keeps one supplier, PIN and verifying filing across identical requests', async () => {
      await fixture({}, async ({ caller, db, own }) => {
        const call = calls(own);
        await retry(
          db,
          () => call.createSupplier(caller),
          () => db.pharmacySupplier.findMany(),
          'CONFLICT'
        );
        await retry(
          db,
          () => call.provisionMyPurchasePin(caller),
          () => db.restaurantOperatorCredential.findMany(),
          'CONFLICT'
        );
        await retry(
          db,
          () => call.verifySupplierLicence(caller),
          () => db.pharmacySupplierLicence.findMany(),
          'BAD_REQUEST',
          'INVALID_TRANSITION'
        );
      });
    });
    it('creates and submits one requisition and records one quote', async () => {
      await fixture({}, async ({ db, own, caller }) => {
        const call = calls(own);
        const read = () => db.pharmacyRequisition.findMany({ include: { lines: true } });
        await retry(db, () => call.createRequisition(caller), read, 'CONFLICT');
        await retry(
          db,
          () => call.submitRequisition(caller),
          read,
          'BAD_REQUEST',
          'INVALID_TRANSITION'
        );
        await retry(
          db,
          () => call.recordQuote(caller),
          () => db.pharmacyQuote.findMany({ include: { lines: true } }),
          'CONFLICT'
        );
      });
    });
    it('creates, submits, approves and sends an order once at each transition', async () => {
      await fixture({}, async ({ db, own, caller }) => {
        const call = calls(own);
        const read = () =>
          db.pharmacyPurchaseOrder.findMany({ include: { approvals: true, lines: true } });
        await retry(db, () => call.createPurchaseOrder(caller), read, 'CONFLICT');
        await retry(
          db,
          () => call.submitPurchaseOrder(caller),
          read,
          'BAD_REQUEST',
          'INVALID_TRANSITION'
        );
        await retry(
          db,
          () => call.approvePurchaseOrder(caller),
          read,
          'BAD_REQUEST',
          'INVALID_TRANSITION'
        );
        await retry(
          db,
          () => call.sendPurchaseOrder(caller),
          read,
          'BAD_REQUEST',
          'INVALID_TRANSITION'
        );
        expect(await db.pharmacyPurchaseOrderApproval.count()).toBe(1);
      });
    });
    it('drafts, posts and reverses one receipt, resolving each match exception only once', async () => {
      await fixture({}, async ({ db, caller, own }) => {
        const call = calls(own);
        await calls(own).submitPurchaseOrder(caller);
        await calls(own).approvePurchaseOrder(caller);
        await calls(own).sendPurchaseOrder(caller);
        const read = async () => ({
          receipts: await db.pharmacyGoodsReceipt.findMany({ include: { lines: true } }),
          movements: await db.pharmacyStockMovement.findMany(),
          balances: await db.pharmacyStockBalance.findMany(),
        });
        const receipt = await retry(
          db,
          () => call.createGoodsReceipt(caller),
          read,
          'CONFLICT',
          'Supplier invoice INV-1 is already filed as receipt GR-1. A bill is received once.'
        );
        assert.ok(!('blocked' in receipt), 'Expected an authorized receipt draft');
        const scope = { branchId: own.branchId, goodsReceiptId: receipt.id };
        await retry(
          db,
          () => caller.postGoodsReceipt(scope),
          read,
          'BAD_REQUEST',
          'INVALID_TRANSITION'
        );
        const exception = await db.pharmacyReceivingException.create({
          data: {
            goodsReceiptId: receipt.id,
            goodsReceiptLineId: receipt.lines[0]!.id,
            branchId: own.branchId,
            kind: 'DAMAGE',
            detail: 'Fixture inspection',
          },
        });
        await retry(
          db,
          () =>
            caller.resolveReceivingException({
              branchId: own.branchId,
              receivingExceptionId: exception.id,
              resolutionNote: 'Fixture reviewed',
            }),
          () => db.pharmacyReceivingException.findMany(),
          'BAD_REQUEST',
          'INVALID_TRANSITION'
        );
        const debit = await db.pharmacyReceiptDebitNote.upsert({
          where: {
            organizationId_goodsReceiptId: {
              organizationId: receipt.organizationId,
              goodsReceiptId: receipt.id,
            },
          },
          create: {
            goodsReceiptId: receipt.id,
            branchId: own.branchId,
            supplierId: own.supplierId,
            totalMinor: 100,
          },
          update: {},
        });
        await retry(
          db,
          () =>
            caller.decideReceiptDebitNote({
              branchId: own.branchId,
              debitNoteId: debit.id,
              decision: 'CONFIRMED',
            }),
          () => db.pharmacyReceiptDebitNote.findMany(),
          'BAD_REQUEST',
          'INVALID_TRANSITION'
        );
        await retry(
          db,
          () => caller.reverseGoodsReceipt({ ...scope, reason: 'Fixture correction' }),
          read,
          'BAD_REQUEST',
          'INVALID_TRANSITION'
        );
      });
    });
    it('reserves once, posts one dispatch movement pair per key and settles one debit note', async () => {
      await fixture({}, async (f) => {
        const { caller, own, db } = f;
        const lot = await stock(f);
        const open = () =>
          caller.createPurchaseReturn({
            branchId: own.branchId,
            supplierId: own.supplierId,
            reference: 'D23-RET',
            kind: 'PURCHASE_RETURN',
            lines: [
              {
                inventoryLotId: lot.id,
                stockLocationId: own.locationId,
                quantityUnits: 2,
                reason: 'Fixture return',
                returnWindowEndsAt: FUTURE,
                expectedCreditMinor: 100,
              },
            ],
          });
        const ret = await retry(
          db,
          open,
          () => db.pharmacyPurchaseReturn.findMany({ include: { lines: true } }),
          'CONFLICT'
        );
        const scope = { branchId: own.branchId, purchaseReturnId: ret.id };
        await retry(
          db,
          () => caller.submitPurchaseReturn(scope),
          () => db.pharmacySupplierClaim.findMany(),
          'BAD_REQUEST',
          'INVALID_TRANSITION'
        );
        const dispatch = () =>
          caller.dispatchPurchaseReturn({ ...scope, idempotencyKey: 'd23-dispatch' });
        const ledger = async () => ({
          moves: await db.pharmacyStockMovement.findMany({ orderBy: { id: 'asc' } }),
          balances: await db.pharmacyStockBalance.findMany({ orderBy: { disposition: 'asc' } }),
          claims: await db.pharmacySupplierClaim.findMany(),
        });
        await retry(
          db,
          dispatch,
          ledger,
          'BAD_REQUEST',
          'This return has already been dispatched.'
        );
        expect(
          await db.pharmacyStockMovement.count({
            where: { idempotencyKey: { startsWith: 'd23-dispatch:' } },
          })
        ).toBe(2);
        const debit = await retry(
          db,
          () => caller.issueDebitNote({ ...scope, reference: 'D23-DN' }),
          () => db.pharmacyDebitNote.findMany(),
          'CONFLICT'
        );
        const credit = await retry(
          db,
          () => calls(own).recordSupplierCredit(caller),
          () => db.pharmacySupplierCredit.findMany(),
          'CONFLICT'
        );
        const reviewer = f.actorId + '_review';
        await db.user.create({
          data: {
            id: reviewer,
            email: reviewer + '@fixture.invalid',
            department: 'Pharmacy',
            title: 'Reviewer',
            name: 'Fixture reviewer',
          },
        });
        await db.pharmacyBranchAssignment.create({
          data: { userId: reviewer, branchId: own.branchId },
        });
        await db.userPermissionOverride.createMany({
          data: ['pharmacy:procurement', 'reports:financial'].map((capability) => ({
            userId: reviewer,
            capability,
            reason: 'Fixture settlement',
            effect: 'ALLOW' as const,
          })),
        });
        await db.$queryRaw`SELECT set_config('app.current_user_id',${reviewer},true)`;
        const settle = f.callerWith(db, reviewer);
        await retry(
          db,
          () =>
            settle.allocateSupplierCredit({
              branchId: own.branchId,
              supplierCreditId: credit.id,
              debitNoteId: debit.id,
              amountMinor: 100,
            }),
          () => db.pharmacySupplierCreditAllocation.findMany(),
          'BAD_REQUEST',
          'OVER_ALLOCATION'
        );
      });
    });
    it('limits identical central orders and allocations to one draft and one transfer', async () => {
      await fixture({}, async (f) => {
        const { db, own, caller, actorId } = f;
        await db.pharmacyCentralPurchasingAccess.create({
          data: { userId: actorId, grantedById: actorId, branchId: null },
        });
        await retry(
          db,
          () => calls(own).createCentralPurchaseOrder(caller),
          () => db.pharmacyPurchaseOrder.findMany({ include: { lines: true } }),
          'CONFLICT'
        );
        const dest = await destination(f);
        await calls(own).submitPurchaseOrder(caller);
        await calls(own).approvePurchaseOrder(caller);
        await calls(own).sendPurchaseOrder(caller);
        const receipt = await calls(own).createGoodsReceipt(caller);
        assert.ok(!('blocked' in receipt), 'Expected an authorized receipt draft');
        await caller.postGoodsReceipt({ branchId: own.branchId, goodsReceiptId: receipt.id });
        const allocate = () =>
          caller.allocateCentralReceipt({
            goodsReceiptId: receipt.id,
            allocations: [
              {
                goodsReceiptLineId: receipt.lines[0]!.id,
                destinationBranchId: dest.branchId,
                destinationStockLocationId: dest.id,
                quantityUnits: 1,
              },
            ],
          });
        await retry(
          db,
          allocate,
          async () => ({
            allocations: await db.pharmacyCentralPurchaseAllocation.findMany(),
            transfers: await db.pharmacyInterbranchTransfer.findMany({ include: { lines: true } }),
          }),
          'BAD_REQUEST',
          'INVALID_ALLOCATION'
        );
      });
    });
    it('recomputes transfer advice after the first draft and creates only one order to transfer stock', async () => {
      await fixture({}, async (f) => {
        const { db, own, caller, actorId } = f;
        const donor = await destination(f);
        await stock(f, donor.branchId, donor.id);
        await db.unfulfilledDemandEvent.createMany({
          data: Array.from({ length: 5 }, (_, i) => ({
            branchId: own.branchId,
            requestedMedicineId: own.medicineId,
            saleUnit: 'UNIT' as const,
            quantity: 2,
            reason: 'STOCKOUT' as const,
            inventoryRuleSnapshot: {},
            capturedByUserId: actorId,
            visitId: 'visit_' + i,
            visitType: 'WALK_OUT' as const,
            createdAt: new Date(Date.now() - 60_000),
            estLossPkrMinor: 100000,
          })),
        });
        const request = () =>
          caller.requestLostDemandTransfer({
            branchId: own.branchId,
            fromBranchId: donor.branchId,
            demandKey: 'sku:' + own.medicineId,
          });
        await retry(
          db,
          request,
          async () => ({
            decisions: await db.pharmacyLostDemandAdviceDecision.findMany(),
            drafts: await db.pharmacyInterbranchTransfer.findMany({ include: { lines: true } }),
          }),
          'NOT_FOUND',
          'LOST_DEMAND_ADVICE_NOT_FOUND'
        );
      });
    });
  });

  describe('identical request retries', () => {
    for (const name of [
      'recordSupplierLicence',
      'ignoreLostDemandAdvice',
      'setSupplierAuthorization',
      'setLostDemandTriggerSettings',
    ] as const) {
      it(name + ' returns the same result without a second write', async () => {
        await fixture({}, async ({ db, own, caller }) => {
          if (name === 'setSupplierAuthorization') {
            await db.pharmacySupplier.update({
              where: { id: own.supplierId },
              data: { authorized: false },
            });
          }
          const call = calls(own)[name];
          const before = await writeCount(db);
          const first = await call(caller);
          const once = await writeCount(db);
          expect(once).toBeGreaterThan(before);
          expect(await call(caller)).toEqual(first);
          expect(await writeCount(db)).toBe(once);
          if (name === 'setSupplierAuthorization') {
            expect(
              await caller.setSupplierAuthorization({
                supplierId: own.supplierId,
                authorized: false,
              })
            ).toMatchObject({ authorized: false });
          }
        });
      });
    }

    it('authenticatePack retries one request without suppressing a fresh physical scan', async () => {
      await fixture({}, async ({ db, own, caller }) => {
        const scan = { branchId: own.branchId, payload: '(01)09506000134352(21)D23S1' };
        const request = { ...scan, requestId: randomUUID() };
        const first = await caller.authenticatePack(request);
        const once = await writeCount(db);
        expect(await caller.authenticatePack(request)).toEqual(first);
        await expect(
          caller.authenticatePack({ ...request, payload: 'changed' })
        ).rejects.toMatchObject({ code: 'CONFLICT' });
        expect(await writeCount(db)).toBe(once);
        expect((await caller.authenticatePack({ ...scan, requestId: randomUUID() })).id).not.toBe(
          first.id
        );
        expect((await caller.authenticatePack(scan)).id).not.toBe(first.id);
        expect(await db.pharmacyPackAuthenticationScan.count()).toBe(3);
        expect(await db.pharmacyPackAuthenticationEvent.count({ where: { kind: 'SCANNED' } })).toBe(
          3
        );
      });
    });
  });
}
