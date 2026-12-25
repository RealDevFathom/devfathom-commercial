import assert from 'node:assert/strict';

import { createFolioLedgerService } from '@/lib/hotel/folio-ledger';
import { createPrismaFolioLedgerStore } from '@/lib/hotel/folio-ledger-store';
import { calculateFolioBalance } from '@/lib/hotel/folios';
import {
  applyInventoryActor,
  createInventoryBlock,
  createInventoryRoom,
  hotelRoomCreateInput,
  setInventoryStatus,
} from '@/lib/hotel/inventory';
import { reservationCreateInput } from '@/lib/hotel/reservations';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  assertSettled,
  iso,
  journalCharge,
  journalPayment,
  postDueCharges,
  type AccountingScope,
} from '@/server/hotel-accounting';
import { closeHotelDay } from '@/server/hotel-close';
import { createReservation } from '@/server/hotel-reservation-service';
import { createPrismaReservationStore, readFolioEvidence } from '@/server/hotel-reservation-store';

const types = [
  ['STD', 'Standard Queen', 2, 18000, 101, 106],
  ['DLX', 'Deluxe Twin', 3, 25000, 201, 203],
  ['STE', 'Harbour Suite', 4, 42000, 301, 301],
] as const;
const extras = [
  ['BREAKFAST', 'Breakfast', 1500, 'FOOD_BEVERAGE'],
  ['TRANSFER', 'Airport transfer', 3500, 'TRANSPORT'],
  ['LAUNDRY', 'Laundry', 600, 'LAUNDRY'],
  ['MINIBAR', 'Minibar', 800, 'MINIBAR'],
] as const;
const reason = 'Synthetic hotel training scenario';
const prefix = 'HLH-DEMO-';
const taxBasisPoints = 1000;

export async function seedHotelScenarios(tx: ScopedDb, scope: AccountingScope, today: string) {
  const { organizationId, branchId, actorId } = scope;
  const where = { organizationId, branchId };
  const day = (offset: number) => iso(new Date(Date.parse(today) + 86_400_000 * offset));
  const date = (offset: number) => new Date(day(offset));
  await tx.$queryRaw`SELECT "branchId" FROM hotel_properties WHERE "organizationId"=${organizationId} AND "branchId"=${branchId} FOR UPDATE`;
  const assignment = await tx.hotelPropertyAssignment.findFirstOrThrow({
    where: { ...where, userId: actorId, active: true, role: { key: 'owner' } },
  });
  // Never reset a ledger or overwrite a room after somebody has used the demo.
  // All operational fixtures are one transaction, so there is no partial set.
  if (await tx.hotelReservation.count({ where })) {
    await reconcile(tx, scope);
    return;
  }
  assert.equal(await tx.hotelRoom.count({ where }), 0, 'Expected a fresh demo property.');
  await applyInventoryActor(tx, scope, reason);
  const property = await tx.hotelProperty.update({ where, data: { businessDate: date(-1) } });
  const roomOnly = await tx.hotelMealPlan.create({
    data: { ...where, code: 'RO', name: 'Room only', meals: [], active: true },
  });
  await tx.hotelMealPlan.create({
    data: {
      ...where,
      code: 'BB',
      name: 'Bed and breakfast',
      meals: [
        { meal: 'BREAKFAST', outlets: ['Dining room'], cutoff_time: '10:00', per_person: true },
      ],
      active: true,
    },
  });
  const catalog = new Map<string, string>();
  for (const [code, name, price, department] of extras) {
    const extra = await tx.hotelExtra.create({
      data: {
        ...where,
        code,
        name: name + ' (demo)',
        department,
        priceMinor: price * 100,
        taxClass: 'DEMO',
        upsellable: code === 'TRANSFER' || code === 'BREAKFAST',
        postingRule: { taxBasisPoints },
      },
    });
    catalog.set(code, extra.id);
  }
  const plans = new Map<string, { roomTypeId: string; ratePlanId: string }>();
  for (const [code, name, maxAdults, price, first, last] of types) {
    const { id: roomTypeId } = await tx.hotelRoomType.create({
      data: { ...where, code, name, maxAdults, baseAdults: 2 },
    });
    const { id: ratePlanId } = await tx.hotelRatePlan.create({
      data: {
        ...where,
        code: code + '-RO',
        name: name + ' · demo rate',
        roomTypeId,
        currency: 'PKR',
        taxBasisPoints,
        mealPlanId: roomOnly.id,
        createdById: actorId,
      },
    });
    plans.set(code, { roomTypeId, ratePlanId });
    await tx.hotelRatePlanPrice.create({
      data: {
        ...where,
        roomTypeId,
        ratePlanId,
        validFrom: date(-30),
        validTo: date(365),
        netMinor: price * 100,
        published: true,
        createdById: actorId,
      },
    });
    for (let n: number = first; n <= last; n++) {
      const { id } = await createInventoryRoom(
        tx,
        scope,
        hotelRoomCreateInput.parse({
          roomTypeId,
          number: String(n),
          floor: String(Math.floor(n / 100)),
          reason,
        })
      );
      if (n === 105) continue;
      await setInventoryStatus(tx, scope, 'room', {
        id,
        expectedStatus: 'VACANT_DIRTY',
        status: n === 106 ? 'OUT_OF_ORDER' : 'VACANT_CLEAN',
        reason,
      });
      if (n === 104)
        await setInventoryStatus(tx, scope, 'room', {
          id,
          expectedStatus: 'VACANT_CLEAN',
          status: 'INSPECTED',
          reason,
        });
      if (n === 106)
        await createInventoryBlock(tx, scope, {
          roomId: id,
          kind: 'OUT_OF_ORDER',
          startDate: day(-1),
          endDate: day(4),
          reason: 'Demo bathroom repairs',
          workOrderRef: 'HLH-MAINT-106',
        });
    }
  }
  const store = createPrismaReservationStore(tx);
  async function book(
    key: string,
    firstName: string,
    lastName: string,
    code: string,
    from: number,
    to: number
  ) {
    const confirmationNumber = prefix + key;
    const created = await createReservation(
      store,
      where,
      actorId,
      reservationCreateInput.parse({
        branchId,
        idempotencyKey: confirmationNumber,
        source: 'DIRECT',
        arrivalDate: day(from),
        departureDate: day(to),
        ...plans.get(code),
        adults: 2,
        guest: { firstName, lastName },
      })
    );
    const stay = await tx.hotelReservation.update({
      where: { ...where, id: created.id },
      data: { confirmationNumber, status: 'CONFIRMED', version: { increment: 1 } },
    });
    await tx.auditLog.create({
      data: {
        organizationId,
        actorId,
        source: 'SYSTEM',
        category: 'HOTEL',
        action: 'hotel.reservation.confirm',
        targetType: 'HotelReservation',
        targetId: stay.id,
        targetLabel: confirmationNumber,
        metadata: { branchId, demo: true },
      },
    });
    return { ...created, ...stay };
  }
  type Stay = Awaited<ReturnType<typeof book>>;
  async function checkIn(stay: Stay) {
    await tx.hotelReservation.update({
      where: { ...where, id: stay.id },
      data: {
        status: 'CHECKED_IN',
        checkedInAt: new Date(iso(stay.arrivalDate) + 'T14:00:00+05:00'),
        version: { increment: 1 },
      },
    });
    await postDueCharges(tx, scope, stay.id, { day: day(-1), nightEndExclusive: today });
  }
  async function collect(stay: Stay, tender: 'CASH' | 'EXTERNAL_CARD', partial?: number) {
    const evidence = await readFolioEvidence(tx, where, stay.id);
    assert(evidence?.balanceMinor);
    const row = await tx.hotelFolioPayment.create({
      data: {
        ...where,
        folioId: stay.folioId,
        direction: 'COLLECTION',
        currency: 'PKR',
        amountMinor: partial ?? evidence.balanceMinor,
        tender,
        reference: 'Demo ' + stay.confirmationNumber,
        createdById: actorId,
      },
    });
    await journalPayment(tx, scope, row);
  }
  async function finish(stay: Stay, status: 'CANCELLED' | 'CHECKED_OUT') {
    await assertSettled(tx, scope, stay.id);
    await tx.hotelFolio.update({
      where: { ...where, id: stay.folioId },
      data: { status: 'CLOSED', version: { increment: 1 } },
    });
    await tx.hotelReservation.update({
      where: { ...where, id: stay.id },
      data: {
        status,
        version: { increment: 1 },
        ...(status === 'CHECKED_OUT'
          ? { checkedOutAt: new Date(iso(stay.departureDate) + 'T11:00:00+05:00') }
          : {}),
      },
    });
  }
  await finish(await book('CANCELLED', 'Faraz', 'Siddiqui', 'STD', -5, -4), 'CANCELLED');
  const past = await book('HISTORY', 'Abeer', 'Bukhari', 'STD', -2, -1);
  await checkIn(past);
  await collect(past, 'EXTERNAL_CARD');
  await finish(past, 'CHECKED_OUT');
  await setInventoryStatus(tx, scope, 'room', {
    id: past.roomId!,
    expectedStatus: 'VACANT_DIRTY',
    status: 'VACANT_CLEAN',
    reason,
  });
  const inHouse = await book('INHOUSE', 'Mina', 'Qureshi', 'DLX', -1, 1);
  await checkIn(inHouse);
  const ledger = createFolioLedgerService(
    createPrismaFolioLedgerStore(tx, actorId),
    async (ref) => {
      assert.equal(ref.organizationId, assignment.organizationId);
      assert.equal(ref.branchId, assignment.branchId);
    }
  );
  const breakfast = await ledger.post(where, {
    catalogItemId: catalog.get('BREAKFAST'),
    quantity: 1,
    folioId: inHouse.folioId,
  });
  assert(typeof breakfast.id === 'string');
  await journalCharge(tx, scope, breakfast.id);
  await collect(inHouse, 'CASH', 10000 * 100);
  const due = await book('DUEOUT', 'Malik', 'Shah', 'DLX', -1, 0);
  await checkIn(due);
  await collect(due, 'CASH');
  await book('NOSHOW', 'Imran', 'Saeed', 'STD', -1, 0);
  await closeHotelDay(tx, property, scope, day(-1));
  await book('ARRIVAL', 'Ayla', 'Khan', 'STD', 0, 2);
  // Every hold reserves a physical room, so the second arrival can be moved
  // at the desk but cannot be inserted as a fictitious unallocated stay.
  await book('SECONDARY', 'Noor', 'Hussain', 'STD', 0, 1);
  await book('FUTURE', 'Samina', 'Iqbal', 'STE', 3, 5);
  await reconcile(tx, scope);
}

async function reconcile(tx: ScopedDb, { organizationId, branchId }: AccountingScope) {
  const where = { organizationId, branchId };
  const stays = await tx.hotelReservation.findMany({
    where: { ...where, confirmationNumber: { startsWith: prefix } },
    include: { room: true, folio: { include: { entries: true, payments: true } } },
  });
  assert.equal(stays.length, 8);
  for (const stay of stays) {
    const f = stay.folio;
    assert(f);
    const balance = calculateFolioBalance(f.currency, f.entries, f.payments);
    if (f.status === 'CLOSED') assert.equal(balance, BigInt(0));
    if (stay.status === 'CHECKED_IN') assert.equal(stay.room?.status, 'OCCUPIED');
    if (stay.confirmationNumber === prefix + 'DUEOUT') assert.equal(balance, BigInt(0));
    if (stay.confirmationNumber === prefix + 'INHOUSE') assert(balance > BigInt(0));
  }
  assert.equal(await tx.hotelRoom.count({ where }), 10);
  assert.equal(await tx.hotelAuditClose.count({ where }), 1);
}
