// @vitest-environment node
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import * as storage from '@/lib/storage';
import { salesInputs } from './pharmacy-sales.d27.a';
import {
  caller,
  databaseUrl,
  home,
  org,
  staff,
  payer,
  openTill,
  owner,
  request,
  requestId,
  stock,
  verifyRoles,
  type Caller,
} from './pharmacy-sales.d27.b';

vi.mock('@/server/audit', async (original) => {
  const real = await original<typeof import('@/server/audit')>();
  return {
    ...real,
    recordTrpcAudit: vi.fn((args: Parameters<typeof real.recordTrpcAudit>[0]) => {
      if (args.path === 'pharmacySales.acknowledgeDuplicateSalt') return real.recordTrpcAudit(args);
    }),
  };
});

const destinations = {
  applyBillDiscount: 'pharmacySaleLine',
  acknowledgeDuplicateSalt: 'auditLog',
  create: 'pharmacySale',
  createPromotion: 'pharmacyPromotion',
  recordCompetitorPrice: 'pharmacyCompetitorPriceObservation',
  drawerMovement: 'pharmacyDrawerMovement',
  captureDemand: 'unfulfilledDemandEvent',
  declineSubstitute: 'unfulfilledDemandEvent',
  addRestockInterest: 'pharmacyRestockInterest',
  authenticatePack: 'pharmacyPackAuthenticationScan',
  checkBillLinePack: 'pharmacyPackAuthenticationScan',
  counterReceiptBrowserPrintFailed: 'auditLog',
  counterReceiptPrintJob: 'receiptCopy',
  counterReceiptBrowserPrint: 'receiptCopy',
} as const;

type Name = keyof typeof destinations;
// Fixed by the idempotency key: a retry must not insert a second row.
const retrySafe = new Set<Name>(['drawerMovement']);
const repeatAllowed = new Set<Name>([
  'authenticatePack',
  'checkBillLinePack',
  'counterReceiptPrintJob',
  'counterReceiptBrowserPrint',
  'acknowledgeDuplicateSalt',
  'counterReceiptBrowserPrintFailed',
]);
const saleId = home + '_sale';
const inputs = salesInputs(home, saleId, requestId);

// Keep normal reads and authorization on the tenant connection. Stop a repeated insert before
// execution, including the SQL counter increment shared by the two print allocators.
function observe(
  db: ScopedDb,
  destination: (typeof destinations)[Name],
  beforeInsert: () => void
): ScopedDb {
  const scoped = new Proxy(db, {
    get(target, key) {
      if (key === '$transaction') return (run: (tx: ScopedDb) => unknown) => run(scoped);
      if (destination === 'receiptCopy' && key === '$queryRaw')
        return (...args: Parameters<typeof target.$queryRaw>) => {
          const query = args[0];
          const parts = 'strings' in query ? query.strings : query;
          if (Array.from(parts).join(' ').includes('INSERT INTO "pharmacy_receipt_print_states"'))
            beforeInsert();
          return target.$queryRaw(...args);
        };
      const value = Reflect.get(target, key);
      if (key !== destination) return value;
      return new Proxy(value, {
        get(delegate, operation) {
          if (operation !== (destination === 'pharmacySaleLine' ? 'update' : 'create'))
            return Reflect.get(delegate, operation);
          return (...args: unknown[]) => {
            beforeInsert();
            return Reflect.apply(Reflect.get(delegate, operation), delegate, args);
          };
        },
      });
    },
  });
  return scoped;
}

async function operation(
  db: ScopedDb,
  api: Caller,
  name: Name
): Promise<(api: Caller) => Promise<unknown>> {
  if (name === 'drawerMovement' || name === 'create') {
    const { drawer } = await openTill(db, api);
    if (name === 'drawerMovement')
      return (c) => c.drawerMovement({ ...inputs.drawerMovement, drawerSessionId: drawer.id });
    return (c) => c.create(inputs.create);
  }
  if (name === 'createPromotion') return (c) => c.createPromotion(inputs.createPromotion);
  if (name === 'captureDemand') return (c) => c.captureDemand(inputs.captureDemand);
  if (name === 'authenticatePack') return (c) => c.authenticatePack(inputs.authenticatePack);
  if (name === 'addRestockInterest') {
    await db.$queryRaw`SELECT set_config('app.current_branch_id', ${home}, true)`;
    const demand = await api.captureDemand(inputs.captureDemand);
    return (c) => c.addRestockInterest({ ...inputs.addRestockInterest, demandEventId: demand.id });
  }
  const item = await stock(db);
  if (name === 'recordCompetitorPrice')
    return (c) =>
      c.recordCompetitorPrice({
        ...inputs.recordCompetitorPrice,
        medicineId: item.medicineId,
        packLevelId: item.packLevelId,
      });
  if (name === 'declineSubstitute')
    return (c) =>
      c.declineSubstitute({ ...inputs.declineSubstitute, requestedMedicineId: item.medicineId });
  const { businessDate } = await openTill(db, api);
  const line = await api.addLine(item);
  if (!('line' in line)) throw Error('D27 fixture needs an open bill line');
  if (name === 'applyBillDiscount') {
    await db.userPermissionOverride.create({
      data: {
        userId: owner,
        capability: 'pharmacy:discount',
        effect: 'ALLOW',
        reason: 'Synthetic operator discount',
      },
    });
    await db.organization.update({
      where: { id: org },
      data: { pharmacyBillDiscountEnabled: true },
    });
    return (c) => c.applyBillDiscount(inputs.applyBillDiscount);
  }
  if (name === 'acknowledgeDuplicateSalt') {
    const second = await stock(db, 'SECOND');
    await api.addLine(second);
    const ingredient = await db.ingredient.create({ data: { name: 'Synthetic salt' } });
    for (const medicineId of [item.medicineId, second.medicineId])
      await db.medicineStrengthComponent.create({
        data: { medicineId, ingredientId: ingredient.id, value: 1, unit: 'mg' },
      });
    return (c) =>
      c.acknowledgeDuplicateSalt({
        ...inputs.acknowledgeDuplicateSalt,
        ingredientKey: 'synthetic salt',
      });
  }
  if (name === 'checkBillLinePack')
    return (c) => c.checkBillLinePack({ ...inputs.checkBillLinePack, saleLineId: line.line.id });
  await api.tender({ ...inputs.tender, businessDate, amountMinor: 400, cashReceivedMinor: 400 });
  return (c) => c[name](inputs[name]);
}

describe.skipIf(!databaseUrl)('D27 ordinary repeat submissions', () => {
  beforeAll(verifyRoles);
  it('keeps one loss estimate, outcome and alternate recovery across retries', async () => {
    await request(
      staff,
      async (db, api) => {
        const demand = await api.captureDemand({ ...inputs.captureDemand, saleId });
        const setting = { ...inputs.updateLostSalesSettings, unknownLossProbability: 0.75 };
        expect(await api.updateLostSalesSettings(setting)).toEqual(setting);
        expect(await api.updateLostSalesSettings(setting)).toEqual(setting);
        expect(
          Number(
            (await db.pharmacyBranch.findUniqueOrThrow({ where: { id: home } }))
              .lostSalesUnknownLossProbability
          )
        ).toBe(0.75);
        // An earlier estimate awaits reconciliation after the branch changed its probability.
        await db.unfulfilledDemandEvent.update({
          where: { id: demand.id },
          data: { lossProbability: null },
        });
        expect(await api.settleLostSales(inputs.settleLostSales)).toMatchObject({ updated: 1 });
        expect(await api.settleLostSales(inputs.settleLostSales)).toMatchObject({ updated: 0 });
        const edit = { ...inputs.setDemandOutcome, demandId: demand.id };
        const changed = await api.setDemandOutcome(edit);
        expect(changed).toMatchObject({ id: demand.id, outcome: edit.outcome });
        expect(await api.setDemandOutcome(edit)).toEqual(changed);
        await openTill(db, api);
        const line = await api.addLine(await stock(db));
        if (!('line' in line)) throw Error('D27 sale line missing');
        const recover = { ...inputs.recoverDemand, demandId: demand.id, saleLineId: line.line.id };
        const first = await api.recoverDemand(recover);
        expect(first.status).toBe('RECOVERED');
        await expect(api.recoverDemand(recover)).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(
          await db.unfulfilledDemandEvent.findUnique({
            where: { id: demand.id },
            select: { recoveredAt: true, recoveredSaleLineId: true },
          })
        ).toEqual({ recoveredAt: first.recoveredAt, recoveredSaleLineId: line.line.id });
      },
      false,
      true
    );
  });

  it.each(['optOutRestockInterest', 'recoverRestockInterest', 'linkRestockRecoveries'] as const)(
    '%s settles each synthetic restock request once',
    async (name) => {
      await request(
        staff,
        async (db, api) => {
          await db.$queryRaw`SELECT set_config('app.current_branch_id', ${home}, true)`;
          const { businessDate } = await openTill(db, api);
          const item = await stock(db);
          const customer = await payer(db);
          await db.pharmacyPatient.update({
            where: { id: customer.patientId },
            data: { phone: '+12025550100' },
          });
          await db.patientConsent.create({
            data: {
              patientId: customer.patientId,
              purpose: 'REMINDERS',
              channel: 'WHATSAPP',
              version: 1,
              granted: true,
              recordedByUserId: staff,
            },
          });
          const demand = await api.captureDemand({
            ...inputs.captureDemand,
            requestedMedicineId: item.medicineId,
          });
          const interest = await api.addRestockInterest({
            ...inputs.addRestockInterest,
            demandEventId: demand.id,
            patientId: customer.patientId,
            channel: 'WHATSAPP',
            reserveOnArrival: true,
          });
          const lot = await db.pharmacyInventoryLot.findFirstOrThrow({ where: { branchId: home } });
          const arrival = { ...inputs.captureSafeRestockArrival, inventoryLotId: lot.id };
          const captured = await api.captureSafeRestockArrival(arrival);
          expect(captured).toHaveLength(1);
          expect(await api.captureSafeRestockArrival(arrival)).toEqual([]);
          expect(
            await db.pharmacyRestockNotification.count({ where: { interestId: interest.id } })
          ).toBe(1);
          expect(
            await db.pharmacyRestockReservation.count({ where: { interestId: interest.id } })
          ).toBe(1);
          if (name === 'optOutRestockInterest') {
            const opt = { ...inputs.optOutRestockInterest, interestId: interest.id };
            expect(await api.optOutRestockInterest(opt)).toMatchObject({ status: 'OPTED_OUT' });
            expect(await api.optOutRestockInterest(opt)).toMatchObject({ status: 'OPTED_OUT' });
            expect(
              await db.pharmacyRestockReservation.findMany({
                where: { interestId: interest.id },
                select: { status: true },
              })
            ).toEqual([{ status: 'RELEASED' }]);
            return;
          }
          const notice = await db.pharmacyRestockNotification.findFirstOrThrow({
            where: { interestId: interest.id },
          });
          // Synthetic delivery history only. The recovery window starts at accepted delivery.
          await db.pharmacyMessageLog.create({
            data: {
              branchId: home,
              direction: 'OUTBOUND',
              kind: 'BACK_IN_STOCK',
              status: 'SENT',
              dedupeKey: 'back-in-stock:' + notice.id,
              updatedAt: new Date(Date.now() - 60000),
            },
          });
          await api.linkCustomer({ ...inputs.linkCustomer, patientId: customer.patientId });
          const line = await api.addLine(item);
          if (!('line' in line)) throw Error('D27 sale line missing');
          await api.tender({
            ...inputs.tender,
            businessDate,
            amountMinor: 400,
            cashReceivedMinor: 400,
          });
          if (name === 'linkRestockRecoveries') {
            expect(await api.linkRestockRecoveries(inputs.linkRestockRecoveries)).toMatchObject([
              { interestId: interest.id, saleLineId: line.line.id },
            ]);
            expect(await api.linkRestockRecoveries(inputs.linkRestockRecoveries)).toEqual([]);
          } else {
            const recover = {
              ...inputs.recoverRestockInterest,
              interestId: interest.id,
              saleLineId: line.line.id,
            };
            expect(await api.recoverRestockInterest(recover)).toMatchObject({
              id: interest.id,
              status: 'RECOVERED',
            });
            await expect(api.recoverRestockInterest(recover)).rejects.toMatchObject({
              code: 'FORBIDDEN',
            });
          }
          expect(
            await db.pharmacyRestockInterest.findMany({
              where: { recoveredSaleLineId: line.line.id },
              select: { id: true, status: true },
            })
          ).toEqual([{ id: interest.id, status: 'RECOVERED' }]);
        },
        false,
        true
      );
    }
  );

  describe('counterUploadReceiptLogo', () => {
    const storedKeys = new Set<string>();
    beforeAll(async () => {
      // Storage records keys in memory. Identical content must address the same asset on retry.
      const write = vi
        .spyOn(storage, 'putUpload')
        .mockImplementation(async (_organizationId, key) => {
          storedKeys.add(key);
        });
      try {
        await request(owner, async (_db, api) => {
          const input = {
            ...inputs.counterUploadReceiptLogo,
            dataBase64:
              'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNwcHAAAAGEAMGDX2mUAAAAAElFTkSuQmCC',
          };
          await api.counterUploadReceiptLogo(input);
          expect(storedKeys.size).toBe(1);
          await api.counterUploadReceiptLogo(input);
        });
      } finally {
        write.mockRestore();
      }
    });
    // The uploader assigns a fresh asset key to the same image on retry.
    it.fails('creates one stored logo for identical submissions', () =>
      expect(storedKeys.size).toBe(1)
    );
  });
  describe.each(Object.keys(destinations) as Name[])('%s', (name) => {
    let attemptedAgain = false;
    beforeAll(async () => {
      await request(
        owner,
        async (db, api) => {
          const invoke = await operation(db, api, name);
          let inserted = 0;
          await invoke(
            caller(
              observe(db, destinations[name], () => {
                inserted++;
              }),
              owner
            )
          );
          expect(inserted).toBe(1);
          const stop = new Error('D27 stopped a repeated insert');
          try {
            await invoke(
              caller(
                observe(db, destinations[name], () => {
                  attemptedAgain = true;
                  throw stop;
                }),
                owner
              )
            );
          } catch (error) {
            if (
              !attemptedAgain &&
              !(error instanceof Error && 'code' in error && error.code === 'CONFLICT')
            )
              throw error;
          }
        },
        false,
        true
      );
    });
    if (repeatAllowed.has(name))
      // A scan, an audit entry or a print copy is an append-only event: each submission adds one.
      it('adds another record for each repeated submission', () => {
        expect(attemptedAgain).toBe(true);
      });
    else if (retrySafe.has(name))
      it('changes the business record once on retry', () => {
        expect(attemptedAgain).toBe(false);
      });
    // The procedure allocates another row for the same ordinary submission.
    else
      it.fails('changes the business record once on retry', () => {
        expect(attemptedAgain).toBe(false);
      });
  });
});
