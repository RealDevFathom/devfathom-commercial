/**
 * @vitest-environment node
 *
 * Hotel MVP (PR #964) against a REAL migrated PostgreSQL, as the restricted
 * runtime role: forced RLS on every new table, cross-tenant invisibility,
 * reservation idempotency (exact replay and payload conflict), the last room
 * sold exactly once under two concurrent bookings, prices marked used, and the
 * folio ledger's append-only, single-reversal, open-folio and currency rules.
 *
 * Requires TEST_DATABASE_URL (a disposable, migrated, local database reached as
 * a role that is neither SUPERUSER nor BYPASSRLS — asserted first). Without the
 * URL this suite fails because the required isolation checks cannot run. The
 * tenant-level SQL probes (purge path, refund cap, org-B inserts) live in
 * `scripts/verify-tenant-isolation.ts`.
 */
import { randomBytes, randomUUID } from 'node:crypto';

import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PrismaClient, Prisma } from '@/generated/prisma/client';

vi.mock('server-only', () => ({}));

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
if (!TEST_DATABASE_URL)
  throw new Error('Hotel integration tests require a local disposable TEST_DATABASE_URL.');
process.env.DATABASE_URL = TEST_DATABASE_URL;

// See jobs.purge.db.test.ts: a connection string avoids the cross-realm pg.Pool
// instanceof failure the shared client hits under Vitest.
vi.mock('@/lib/db', () => ({
  db: new PrismaClient({
    adapter: new PrismaPg({ connectionString: TEST_DATABASE_URL, max: 10 }),
    log: ['error'],
  }),
}));

const suffix = randomBytes(6).toString('hex');

type Scope = { organizationId: string; branchId: string; userId: string };
const scope: Scope = { organizationId: `hotel_mvp_a_${suffix}`, branchId: '', userId: '' };
const other: Scope = { organizationId: `hotel_mvp_b_${suffix}`, branchId: '', userId: '' };

const TABLES = [
  'hotel_guests',
  'hotel_waitlist_entries',
  'hotel_confirmation_sequences',
  'hotel_rate_plans',
  'hotel_rate_plan_prices',
  'hotel_reservations',
  'hotel_reservation_stay_units',
  'hotel_folios',
  'hotel_folio_entries',
  'hotel_folio_payments',
  'hotel_operation_idempotency_keys',
  'hotel_housekeeping_tasks',
];

type Db = PrismaClient;
let db: PrismaClient;
let withTenantDb: (typeof import('@/lib/tenancy/scoped-db'))['withTenantDb'];
let service: typeof import('@/server/hotel-reservation-service');
let store: typeof import('@/server/hotel-reservation-store');
let ledger: typeof import('@/lib/hotel/folio-ledger');
let ledgerStore: typeof import('@/lib/hotel/folio-ledger-store');
let reservations: typeof import('@/lib/hotel/reservations');

const fixture = { roomTypeId: '', ratePlanId: '', priceId: '', extraId: '' };

function within<T>(s: Scope, run: (tx: Db) => Promise<T>) {
  return withTenantDb(s.organizationId, run, { userId: s.userId });
}

/** One sellable ROOM type with `rooms` rooms, a plan in PKR and a published price. */
async function seedInventory(s: Scope, rooms: number, kind: 'ROOM' | 'BED' | 'UNIT' = 'ROOM') {
  const {
    createInventoryRoom,
    hotelRoomCreateInput,
    hotelRoomTypeCreateInput,
    withHotelInventory,
  } = await import('@/lib/hotel/inventory');
  const inventoryScope = {
    organizationId: s.organizationId,
    branchId: s.branchId,
    actorId: s.userId,
  };
  const type = await within(s, (tx) =>
    withHotelInventory(tx, inventoryScope, 'Hotel MVP fixture', (inner) =>
      inner.hotelRoomType.create({
        data: {
          ...hotelRoomTypeCreateInput.parse({
            code: `T${randomBytes(4).toString('hex')}`.toUpperCase(),
            name: 'Fixture',
            inventoryKind: kind,
            bedsPerRoom: kind === 'BED' ? 2 : undefined,
            baseAdults: 1,
            maxAdults: 2,
            maxChildren: 0,
          }),
          organizationId: s.organizationId,
          branchId: s.branchId,
        },
      })
    )
  );
  for (let index = 0; index < rooms; index += 1) {
    await within(s, (tx) =>
      withHotelInventory(tx, inventoryScope, 'Hotel MVP fixture', (inner) =>
        createInventoryRoom(
          inner,
          inventoryScope,
          hotelRoomCreateInput.parse({
            roomTypeId: type.id,
            number: randomBytes(4).toString('hex'),
            reason: 'Commissioned',
            genderPolicy: kind === 'BED' ? 'FEMALE' : 'ANY',
          })
        )
      )
    );
  }
  const ratePlanId = `plan_${randomBytes(6).toString('hex')}`;
  const priceId = `price_${randomBytes(6).toString('hex')}`;
  await within(s, async (tx) => {
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO hotel_rate_plans
        (id, "organizationId", "branchId", "roomTypeId", code, name, currency, "taxBasisPoints", "createdById","billingCycle")
      VALUES (${ratePlanId}, ${s.organizationId}, ${s.branchId}, ${type.id},
        ${`P${randomBytes(4).toString('hex')}`.toUpperCase()}, 'Best available', 'PKR', 1600, ${s.userId},${kind === 'UNIT' ? 'WEEKLY' : 'NIGHTLY'})`);
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO hotel_rate_plan_prices
        (id, "organizationId", "branchId", "roomTypeId", "ratePlanId", "validFrom", "validTo", "netMinor", published, "createdById")
      VALUES (${priceId}, ${s.organizationId}, ${s.branchId}, ${type.id}, ${ratePlanId},
        DATE '2024-01-01', DATE '2031-12-31', 10000, true, ${s.userId})`);
  });
  return { roomTypeId: type.id, ratePlanId, priceId };
}

function seedNightlyService(tenant: Scope) {
  const { organizationId, branchId } = tenant;
  return within(tenant, async (tx) => {
    await tx.hotelProperty.updateMany({
      where: { organizationId, branchId },
      data: { modeOverrides: { recurringExtras: true } },
    });
    return tx.hotelExtra.create({
      data: {
        organizationId,
        branchId,
        code: 'NIGHTLY',
        name: 'Nightly service',
        taxClass: 'SERVICES',
        department: 'LAUNDRY',
        priceMinor: 500,
        postingRule: { taxBasisPoints: 1600 },
        recurring: 'PER_NIGHT',
      },
    });
  });
}

function bookingInput(key: string, roomTypeId: string, ratePlanId: string, lastName = 'Guest') {
  return reservations.reservationCreateInput.parse({
    branchId: scope.branchId,
    idempotencyKey: key,
    source: 'DIRECT',
    arrivalDate: '2031-03-02',
    departureDate: '2031-03-04',
    roomTypeId,
    ratePlanId,
    adults: 1,
    guest: { firstName: 'Isolation', lastName },
  });
}

/** The router's shape: property row locked first, then the whole command in one transaction. */
function book(s: Scope, input: ReturnType<typeof bookingInput>) {
  return within(s, async (tx) => {
    await tx.$queryRaw`SELECT "branchId" FROM "hotel_properties"
      WHERE "organizationId" = ${s.organizationId} AND "branchId" = ${s.branchId} FOR UPDATE`;
    return service.createReservation(
      store.createPrismaReservationStore(tx),
      { organizationId: s.organizationId, branchId: s.branchId },
      s.userId,
      input
    );
  });
}

function folioLedger(tx: Db, s: Scope) {
  return ledger.createFolioLedgerService(
    ledgerStore.createPrismaFolioLedgerStore(tx, s.userId),
    async () => undefined
  );
}

async function scopedCaller(scope: Scope, packageKey = 'hotel-essentials') {
  const { router } = await import('./trpc');
  const { hotelReservationsRouter } = await import('./routers/hotel-reservations');
  const { hotelFrontDeskRouter } = await import('./routers/hotel-front-desk');
  const { hotelNightAuditRouter } = await import('./routers/hotel-night-audit');
  const { hotelChannelsRouter, hotelAgentsRouter, hotelCentralRouter, hotelApiRouter } =
    await import('./routers/hotel-distribution');
  const { hotelReportsRouter } = await import('./routers/hotel-night-audit');
  const { hotelMaintenanceRouter } = await import('./routers/hotel-maintenance');
  const { hotelFoliosRouter } = await import('./routers/hotel-folios');
  const { hotelPaymentsRouter } = await import('./routers/hotel-payments');
  const { hotelPackageEntitlements } = await import('@/lib/hotel/features');
  const api = router({
    hotelReservations: hotelReservationsRouter,
    hotelFrontDesk: hotelFrontDeskRouter,
    hotelNightAudit: hotelNightAuditRouter,
    hotelPayments: hotelPaymentsRouter,
    hotelReports: hotelReportsRouter,
    hotelFolios: hotelFoliosRouter,
    hotelMaintenance: hotelMaintenanceRouter,
    hotelAgents: hotelAgentsRouter,
    hotelApi: hotelApiRouter,
    hotelCentral: hotelCentralRouter,
    hotelChannels: hotelChannelsRouter,
  });
  const { organizationId, userId } = scope;
  const run = <T>(act: (caller: ReturnType<typeof api.createCaller>) => Promise<T>) =>
    within(scope, (tx) =>
      act(
        api.createCaller({
          db: tx,
          entitlements: {
            organizationId,
            vertical: 'HOSPITALITY',
            modules: [],
            ...hotelPackageEntitlements(packageKey),
          },
          organization: { id: organizationId, status: 'ACTIVE', vertical: 'HOSPITALITY' },
          session: { user: { id: userId, organizationId, role: 'ADMIN', status: 'ACTIVE' } },
          requestMeta: { ip: null, userAgent: null },
          audit: { db: tx, detail: {} },
        } as never)
      )
    );
  return run;
}

describe('hotel MVP with restricted runtime and forced RLS', () => {
  beforeAll(async () => {
    const client = new pg.Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    try {
      if (
        !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(new URL(TEST_DATABASE_URL!).hostname)
      ) {
        throw new Error('Hotel MVP tests require a local disposable database');
      }
      const posture = await client.query(
        'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
      );
      expect(posture.rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
    } finally {
      await client.end();
    }
    ({ withTenantDb } = await import('@/lib/tenancy/scoped-db'));
    const { withPlatformDb } = await import('@/lib/tenancy/scoped-db');
    ({ db } = await import('@/lib/db'));
    service = await import('@/server/hotel-reservation-service');
    store = await import('@/server/hotel-reservation-store');
    ledger = await import('@/lib/hotel/folio-ledger');
    ledgerStore = await import('@/lib/hotel/folio-ledger-store');
    reservations = await import('@/lib/hotel/reservations');
    const { seedHotelTenant } = await import('@/lib/testing/hotel-tenant-fixture');

    const tenantA = await seedHotelTenant(withPlatformDb, {
      organizationId: scope.organizationId,
      properties: [{ name: 'Main property' }],
    });
    const tenantB = await seedHotelTenant(withPlatformDb, {
      organizationId: other.organizationId,
      properties: [{ name: 'Other property' }],
    });
    Object.assign(scope, { branchId: tenantA.branchIds[0], userId: tenantA.userId });
    Object.assign(other, { branchId: tenantB.branchIds[0], userId: tenantB.userId });

    for (const tenant of [scope, other]) {
      await within(tenant, (tx) =>
        tx.hotelProperty.updateMany({
          where: { organizationId: tenant.organizationId, branchId: tenant.branchId },
          data: {
            businessDatePolicy: { rollover: 'audit' },
            businessDate: new Date('2024-03-02T00:00:00Z'),
            taxProfileId: 'test-rate',
            taxConfiguration: {
              productClass: 'HOTEL',
              province: 'PUNJAB',
              roomServicesTaxBps: 1600,
              priceMode: 'EXCLUSIVE',
              levies: [],
            },
          },
        })
      );
    }
    Object.assign(fixture, await seedInventory(scope, 3));
    fixture.extraId = `extra_${randomBytes(6).toString('hex')}`;
    await within(scope, (tx) =>
      tx.$executeRaw(Prisma.sql`
        INSERT INTO hotel_extras
          (id, "organizationId", "branchId", code, name, "priceMinor", "taxClass", department, "postingRule", "updatedAt")
        VALUES (${fixture.extraId}, ${scope.organizationId}, ${scope.branchId}, 'LAUNDRY', 'Laundry', 500,
          'SERVICES', 'LAUNDRY', '{"taxBasisPoints": 1600}'::jsonb, CURRENT_TIMESTAMP)`)
    );
    // Tenant B holds a reservation of its own, so isolation is not vacuous.
    const otherInventory = await seedInventory(other, 1);
    await book(other, {
      ...bookingInput(`other-${suffix}`, otherInventory.roomTypeId, otherInventory.ratePlanId),
      branchId: other.branchId,
    });
  }, 120_000);

  afterAll(async () => {
    if (db) await db.$disconnect();
  });

  it('enables and forces RLS on every new table, and no housekeeping status table remains', async () => {
    const rows = await within(
      scope,
      (tx) =>
        tx.$queryRaw<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
        SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relname = ANY(${TABLES}) AND relkind = 'r' ORDER BY relname`
    );
    expect(rows).toEqual(
      TABLES.toSorted().map((relname) => ({
        relname,
        relrowsecurity: true,
        relforcerowsecurity: true,
      }))
    );
    const parallel = await within(
      scope,
      (tx) =>
        tx.$queryRaw<{ count: number }[]>`
        SELECT COUNT(*)::int AS count FROM pg_class WHERE relname = 'hotel_room_housekeeping'`
    );
    expect(parallel).toEqual([{ count: 0 }]);
  });

  it('replays an exact retry, refuses a reused key, and marks the snapshotted price used', async () => {
    const input = bookingInput(`replay-${suffix}`, fixture.roomTypeId, fixture.ratePlanId);
    const first = await book(scope, input);
    const again = await book(scope, input);
    expect(again).toEqual(first);
    await expect(
      book(scope, { ...input, guest: { ...input.guest, lastName: 'Someone else' } })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const counted = await within(
      scope,
      (tx) =>
        tx.$queryRaw<{ count: number }[]>`
        SELECT COUNT(*)::int AS count FROM hotel_reservations
        WHERE "organizationId" = ${scope.organizationId} AND "branchId" = ${scope.branchId} AND id = ${first.id}`
    );
    expect(counted).toEqual([{ count: 1 }]);
    const used = await within(
      scope,
      (tx) =>
        tx.$queryRaw<{ used: boolean }[]>`
        SELECT "usedAt" IS NOT NULL AS used FROM hotel_rate_plan_prices WHERE id = ${fixture.priceId}`
    );
    expect(used).toEqual([{ used: true }]);
  });

  it('hides every new row of another tenant without a query filter', async () => {
    for (const table of TABLES) {
      const rows = await within(scope, (tx) =>
        tx.$queryRawUnsafe<{ organizationId: string }[]>(`SELECT "organizationId" FROM "${table}"`)
      );
      expect(rows.every((row) => row.organizationId === scope.organizationId)).toBe(true);
    }
    const foreign = await within(
      other,
      (tx) =>
        tx.$queryRaw<{ count: number }[]>`
        SELECT COUNT(*)::int AS count FROM hotel_reservations WHERE "organizationId" = ${scope.organizationId}`
    );
    expect(foreign).toEqual([{ count: 0 }]);
  });

  it('sells the last room exactly once under two concurrent bookings', async () => {
    const lastRoom = await seedInventory(scope, 1);
    const results = await Promise.allSettled([
      book(
        scope,
        bookingInput(`race-a-${suffix}`, lastRoom.roomTypeId, lastRoom.ratePlanId, 'Racer A')
      ),
      book(
        scope,
        bookingInput(`race-b-${suffix}`, lastRoom.roomTypeId, lastRoom.ratePlanId, 'Racer B')
      ),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const refused = results.filter((result) => result.status === 'rejected');
    expect(refused).toHaveLength(1);
    expect((refused[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'CONFLICT' });
    const sold = await within(
      scope,
      (tx) =>
        tx.$queryRaw<{ count: number }[]>`
        SELECT COUNT(*)::int AS count FROM hotel_reservation_stay_units
        WHERE "organizationId" = ${scope.organizationId} AND "branchId" = ${scope.branchId}
          AND "roomTypeId" = ${lastRoom.roomTypeId}`
    );
    expect(sold).toEqual([{ count: 1 }]);
  });

  it('keeps the folio ledger append-only, reversed once, open-only and single-currency', async () => {
    const created = await book(
      scope,
      bookingInput(`folio-${suffix}`, fixture.roomTypeId, fixture.ratePlanId, 'Folio')
    );
    const keys = { organizationId: scope.organizationId, branchId: scope.branchId };
    // A temporary hold can expire without desk intervention. It cannot
    // carry financial activity that would outlive the reservation.
    await expect(
      within(scope, (tx) =>
        folioLedger(tx, scope).post(keys, {
          folioId: created.folioId,
          catalogItemId: fixture.extraId,
          quantity: 2,
        })
      )
    ).rejects.toThrow(/unavailable/);
    const run = await scopedCaller(scope);
    await run((c) =>
      c.hotelReservations.confirm({ branchId: scope.branchId, id: created.id, version: 1 })
    );
    const entry = await within(scope, (tx) =>
      folioLedger(tx, scope).post(keys, {
        folioId: created.folioId,
        catalogItemId: fixture.extraId,
        quantity: 2,
      })
    );
    // 2 × 500 net, 16% tax, priced by the server from the catalog.
    expect(entry).toMatchObject({
      netMinor: BigInt(1_000),
      taxMinor: BigInt(160),
      grossMinor: BigInt(1_160),
    });
    const entryId = String(entry.id);

    await expect(
      within(
        scope,
        (tx) =>
          tx.$executeRaw`UPDATE hotel_folio_entries SET description = 'rewritten' WHERE id = ${entryId}`
      )
    ).rejects.toThrow();
    await expect(
      within(scope, (tx) => tx.$executeRaw`DELETE FROM hotel_folio_entries WHERE id = ${entryId}`)
    ).rejects.toThrow();

    await within(scope, (tx) => folioLedger(tx, scope).reverse(keys, entryId, 'Posted twice'));
    await expect(
      within(scope, (tx) => folioLedger(tx, scope).reverse(keys, entryId, 'Again'))
    ).rejects.toThrow();

    // A foreign-currency entry is refused by the folio guard.
    await expect(
      within(scope, (tx) =>
        tx.$executeRaw(Prisma.sql`
          INSERT INTO hotel_folio_entries
            (id, "organizationId", "branchId", "folioId", kind, "catalogItemId", description, quantity,
             "unitMinor", "netMinor", "taxMinor", "grossMinor", currency, "createdById")
          VALUES (${`usd_${suffix}`}, ${scope.organizationId}, ${scope.branchId}, ${created.folioId}, 'EXTRA',
            ${fixture.extraId}, 'Laundry', 1, 500, 500, 0, 500, 'USD', ${scope.userId})`)
      )
    ).rejects.toThrow();

    // Once the folio is closed, neither a posting nor a correction moves it.
    await within(
      scope,
      (tx) =>
        tx.$executeRaw`UPDATE hotel_folios SET status = 'CLOSED' WHERE id = ${created.folioId}`
    );
    await expect(
      within(scope, (tx) =>
        folioLedger(tx, scope).post(keys, {
          folioId: created.folioId,
          catalogItemId: fixture.extraId,
          quantity: 1,
        })
      )
    ).rejects.toThrow(/unavailable/);
    const second = await within(
      scope,
      (tx) =>
        tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM hotel_folio_entries WHERE "folioId" = ${created.folioId} AND "reversesEntryId" IS NULL`
    );
    expect(second).toHaveLength(1);

    const balance = await within(scope, (tx) => store.readFolioEvidence(tx, keys, created.id));
    expect(balance?.balanceMinor).toBe(BigInt(0));
  });

  it('refuses a rate plan in a currency other than the property’s', async () => {
    await expect(
      within(scope, (tx) =>
        tx.$executeRaw(Prisma.sql`
          INSERT INTO hotel_rate_plans
            (id, "organizationId", "branchId", "roomTypeId", code, name, currency, "taxBasisPoints", "createdById")
          VALUES (${`usd_plan_${suffix}`}, ${scope.organizationId}, ${scope.branchId}, ${fixture.roomTypeId},
            'USDPLAN', 'Dollar plan', 'USD', 0, ${scope.userId})`)
      )
    ).rejects.toThrow();
  });

  it('charges exactly one night before a same-day departure from a two-night stay', async () => {
    const run = await scopedCaller(other);
    const { branchId, organizationId, userId } = other;
    const { roomTypeId, ratePlanId } = await seedInventory(other, 1);
    const arrivalDate = '2024-03-02';
    const { id } = await run((c) =>
      c.hotelReservations.create({
        ...bookingInput(randomUUID(), roomTypeId, ratePlanId),
        branchId,
        arrivalDate,
        departureDate: '2024-03-04',
      })
    );
    await run((c) => c.hotelReservations.confirm({ branchId, id, version: 1 }));
    const roomId = await within(other, async (tx) => {
      const { applyInventoryActor } = await import('@/lib/hotel/inventory');
      await applyInventoryActor(tx, { organizationId, branchId, actorId: userId }, 'Ready');
      const room = await tx.hotelRoom.findFirstOrThrow({
        where: { organizationId, branchId, roomTypeId },
      });
      await tx.hotelRoom.update({
        where: { id: room.id, organizationId, branchId },
        data: { status: 'VACANT_CLEAN' },
      });
      return room.id;
    });
    const { version } = await run((c) =>
      c.hotelFrontDesk.checkIn({ branchId, id, version: 2, roomId })
    );
    const checkout = () => run((c) => c.hotelFrontDesk.checkOut({ branchId, id, version }));
    const input = { branchId, reservationId: id };
    const statement = () => run((c) => c.hotelFolios.statement(input));
    await expect(checkout()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    const unpaid = await statement();
    expect(unpaid.folio).toMatchObject({ status: 'OPEN', reservation: { status: 'CHECKED_IN' } });
    expect(unpaid.pending).toMatchObject([{ date: arrivalDate, totalMinor: BigInt(11600) }]);
    await run((c) => c.hotelFolios.postNights(input));
    await run((c) => c.hotelFolios.postNights(input));
    const posted = await statement();
    expect(posted.pending).toEqual([]);
    expect(posted.balanceMinor).toBe(BigInt(11600));
    // A scheduled service attached after the room posting is still due on departure.
    const serviceItem = await seedNightlyService(other);
    await run((c) =>
      c.hotelFolios.attachExtra({
        branchId,
        folioId: posted.folio.id,
        catalogItemId: serviceItem.id,
      })
    );
    expect((await statement()).pending).toMatchObject([
      { kind: 'EXTRA', date: arrivalDate, totalMinor: BigInt(580) },
    ]);
    await run((c) => c.hotelFolios.postNights(input));
    const billed = await statement();
    expect(billed.pending).toEqual([]);
    expect(billed.balanceMinor).toBe(BigInt(12180));
    await run((c) =>
      c.hotelPayments.collect({
        branchId,
        folioId: posted.folio.id,
        tender: 'CASH',
        amountMinor: 12180,
        idempotencyKey: randomUUID(),
      })
    );
    await checkout();
    const closed = await statement();
    expect(closed.balanceMinor).toBe(BigInt(0));
    expect(closed.folio).toMatchObject({
      status: 'CLOSED',
      reservation: { status: 'CHECKED_OUT' },
      entries: [
        { kind: 'ROOM_NIGHT', grossMinor: BigInt(11600), serviceDate: new Date(arrivalDate) },
        { kind: 'EXTRA', grossMinor: BigInt(580), serviceDate: new Date(arrivalDate) },
      ],
    });
    const report = await run((c) => c.hotelReports.daily({ branchId, day: arrivalDate }));
    expect(report.summary).toMatchObject({
      occupied: 0,
      adrMinor: '10000',
      departments: { ROOMS: '10000', LAUNDRY: '500' },
    });
  }, 30000);

  it('operates an authorized stay through the real routers, journal and audit day', async () => {
    const run = await scopedCaller(scope);
    const { organizationId, branchId, userId } = scope;
    const inventory = await seedInventory(scope, 2);
    const input = {
      ...bookingInput(randomUUID(), inventory.roomTypeId, inventory.ratePlanId),
      arrivalDate: '2024-03-02',
      departureDate: '2024-03-04',
    };
    const { roomTypeId, ratePlanId, arrivalDate, departureDate, adults } = input;
    const quote = await run((c) =>
      c.hotelReservations.quote({
        roomTypeId,
        ratePlanId,
        arrivalDate,
        departureDate,
        adults,
        branchId,
      })
    );
    expect(quote).toMatchObject({ available: 2, totalMinor: '23200' });
    const booking = await run((c) => c.hotelReservations.create(input));
    const { id } = booking;
    expect(booking).not.toHaveProperty('folioId');
    await expect(
      run((c) => c.hotelReservations.confirm({ branchId: other.branchId, id, version: 1 }))
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await run((c) => c.hotelReservations.confirm({ branchId, id, version: 1 }));
    await expect(
      run((c) => c.hotelReservations.cancel({ branchId, id, version: 1, reason: 'Stale' }))
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const chain = await scopedCaller(scope, 'hotel-chain');
    const partner = await chain((c) =>
      c.hotelAgents.register({ branchId, name: 'Agency', commissionBps: 750 })
    );
    const attribution = {
      branchId,
      partnerId: partner.id,
      confirmation: booking.confirmationNumber,
      reference: 'TEST-42',
    };
    const referral = await chain((c) => c.hotelAgents.refer(attribution));
    expect(await chain((c) => c.hotelAgents.refer(attribution))).toEqual(referral);
    await expect(
      chain((c) => c.hotelAgents.refer({ ...attribution, reference: 'TEST-43' }))
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      chain((c) =>
        c.hotelCentral.search({
          branchIds: [branchId, other.branchId],
          from: arrivalDate,
          to: departureDate,
        })
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(
      await chain((c) =>
        c.hotelCentral.search({ branchIds: [branchId], from: arrivalDate, to: departureDate })
      )
    ).toHaveLength(1);
    const pendingFolio = await within(scope, (tx) =>
      tx.hotelFolio.findFirstOrThrow({ where: { organizationId, branchId, reservationId: id } })
    );
    const advance = await run((c) =>
      c.hotelPayments.collect({
        branchId,
        folioId: pendingFolio.id,
        tender: 'CASH',
        deposit: true,
        idempotencyKey: randomUUID(),
        amountMinor: 1000,
      })
    );
    const preview = await run((c) => c.hotelNightAudit.preview({ branchId }));
    expect(preview.blockers).toContain(booking.confirmationNumber);
    await expect(
      run((c) => c.hotelNightAudit.close({ branchId, day: arrivalDate }))
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    const board = await run((c) => c.hotelFrontDesk.board({ branchId, id }));
    expect(board.reservations[0]).toMatchObject({
      id,
      status: 'CONFIRMED',
      version: 2,
      firstName: 'Isolation',
    });
    const roomId = board.reservations[0].roomId!;
    await expect(
      run((c) => c.hotelFrontDesk.checkIn({ branchId, id, version: 2, roomId }))
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await within(scope, async (tx) => {
      const { applyInventoryActor } = await import('@/lib/hotel/inventory');
      await applyInventoryActor(
        tx,
        { organizationId, branchId, actorId: userId },
        'Ready for test'
      );
      await tx.hotelRoom.updateMany({
        where: { organizationId, branchId, roomTypeId },
        data: { status: 'VACANT_CLEAN' },
      });
    });
    vi.stubEnv('PLATFORM_ENCRYPTION_KEY', randomBytes(32).toString('hex'));
    try {
      await run((c) =>
        c.hotelFrontDesk.captureIdentity({
          branchId,
          id,
          version: 2,
          documentType: 'PASSPORT',
          documentNumber: 'F1234567',
        })
      );
      const guest = await within(scope, (tx) =>
        tx.hotelGuest.findFirstOrThrow({
          where: { organizationId, branchId, reservations: { some: { id } } },
        })
      );
      expect(guest.identityCiphertext).toMatch(/^v1\./);
      expect(guest.identityLast4).toBe('4567');
      const audit = await within(scope, (tx) =>
        tx.auditLog.findMany({ where: { organizationId, targetId: id } })
      );
      expect(audit.some((event) => event.action === 'hotel.reservation.captureIdentity')).toBe(
        true
      );
      expect(JSON.stringify(audit)).not.toContain('F1234567');
    } finally {
      vi.unstubAllEnvs();
    }
    await run((c) => c.hotelFrontDesk.checkIn({ branchId, id, version: 3, roomId }));
    const [next] = await run((c) => c.hotelFrontDesk.units({ branchId, id }));
    expect(next.roomId).not.toEqual(roomId);
    await run((c) =>
      c.hotelFrontDesk.move({ branchId, id, version: 4, roomId: next.roomId, reason: 'Quiet room' })
    );
    await run((c) =>
      c.hotelFrontDesk.extend({ branchId, id, version: 5, departureDate: '2024-03-05' })
    );
    const history = await within(scope, (tx) =>
      tx.hotelRoom.findMany({ where: { organizationId, branchId, roomTypeId } })
    );
    expect(history.find((r) => r.id === roomId)?.status).toBe('VACANT_DIRTY');
    expect(history.find((r) => r.id === next.roomId)?.status).toBe('OCCUPIED');
    const serviceItem = await seedNightlyService(scope);
    const scheduled = { branchId, folioId: pendingFolio.id, catalogItemId: serviceItem.id };
    const attachment = await run((c) => c.hotelFolios.attachExtra(scheduled));
    expect(await run((c) => c.hotelFolios.attachExtra(scheduled))).toEqual(attachment);
    await within(scope, (tx) =>
      tx.hotelExtra.updateMany({
        where: { organizationId, branchId, id: serviceItem.id },
        data: { priceMinor: 800 },
      })
    );
    const first = await run((c) => c.hotelNightAudit.close({ branchId, day: arrivalDate }));
    expect(await run((c) => c.hotelNightAudit.close({ branchId, day: arrivalDate }))).toEqual(
      first
    );
    await expect(
      run((c) => c.hotelFrontDesk.checkOut({ branchId, id, version: 6 }))
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    const folio = await within(scope, (tx) =>
      tx.hotelFolio.findFirstOrThrow({
        where: { organizationId, branchId, reservationId: id },
        include: { entries: true },
      })
    );
    expect(folio.entries).toHaveLength(2);
    const accommodation = folio.entries.find((e) => e.kind === 'ROOM_NIGHT')!;
    expect(accommodation.grossMinor).toEqual(BigInt(11600));
    const serviceCharge = folio.entries.find((e) => e.catalogItemId === serviceItem.id)!;
    expect(serviceCharge.grossMinor).toEqual(BigInt(580));
    await run((c) =>
      c.hotelFolios.stopExtra({ branchId, folioId: pendingFolio.id, id: attachment.id })
    );
    await run((c) =>
      c.hotelFolios.reverse({ branchId, entryId: serviceCharge.id, reason: 'Service unavailable' })
    );
    const snapshot = await run((c) => c.hotelReports.daily({ branchId, day: arrivalDate }));
    expect(snapshot.closed).toBe(true);
    expect(snapshot.summary).toMatchObject({ occupied: 1, adrMinor: '10000' });
    const extra = {
      branchId,
      folioId: folio.id,
      catalogItemId: fixture.extraId,
      quantity: 2,
      idempotencyKey: randomUUID(),
    };
    const posted = await run((c) => c.hotelFolios.postExtra(extra));
    expect(String(posted.grossMinor)).toBe('1160');
    expect(await run((c) => c.hotelFolios.postExtra(extra))).toEqual(posted);
    await run((c) =>
      c.hotelFolios.reverse({ branchId, entryId: String(posted.id), reason: 'Duplicate order' })
    );
    const payment = {
      branchId,
      folioId: folio.id,
      tender: 'CASH' as const,
      idempotencyKey: randomUUID(),
      amountMinor: 10600,
    };
    const sensitive = '4111111111111111';
    await expect(
      run((c) =>
        c.hotelPayments.collect({ ...payment, tender: 'EXTERNAL_CARD', reference: sensitive })
      )
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    const logs = await within(scope, (tx) => tx.auditLog.findMany({ where: { organizationId } }));
    expect(JSON.stringify(logs)).not.toContain(sensitive);
    const paid = await run((c) => c.hotelPayments.collect(payment));
    expect(await run((c) => c.hotelPayments.collect(payment))).toEqual(paid);
    const refund = {
      branchId,
      folioId: folio.id,
      refundsPaymentId: paid.id,
      amountMinor: 1000,
      reason: 'Reallocate tender',
      idempotencyKey: randomUUID(),
    };
    await expect(
      run((c) => c.hotelPayments.refund({ ...refund, amountMinor: 11601 }))
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    const result = await run((c) => c.hotelPayments.refund(refund));
    expect(await run((c) => c.hotelPayments.refund(refund))).toEqual(result);
    await run((c) =>
      c.hotelPayments.collect({
        ...payment,
        amountMinor: 1000,
        tender: 'BANK',
        reference: 'REF-04',
        idempotencyKey: randomUUID(),
      })
    );
    expect(
      (await run((c) => c.hotelReports.daily({ branchId, day: arrivalDate }))).summary
    ).toEqual(snapshot.summary);
    await run((c) => c.hotelFrontDesk.checkOut({ branchId, id, version: 6 }));
    const final = await within(scope, (tx) =>
      tx.hotelReservation.findFirstOrThrow({
        where: { organizationId, branchId, id },
        include: { room: true, folio: true, stayUnits: true },
      })
    );
    expect(final).toMatchObject({
      status: 'CHECKED_OUT',
      room: { status: 'VACANT_DIRTY' },
      folio: { status: 'CLOSED' },
    });
    expect(final.stayUnits).toHaveLength(2);
    expect((await chain((c) => c.hotelAgents.list({ branchId }))).referrals[0].earned).toBe(
      BigInt(750)
    );
    const journal = await within(scope, (tx) =>
      tx.financeJournalEntry.findMany({
        where: { organizationId, branchId, sourceId: { in: [paid.id, accommodation.id] } },
      })
    );
    const credits = await within(scope, (tx) =>
      tx.financeJournalLine.findMany({
        where: {
          organizationId,
          branchId,
          accountCode: 'CUSTOMER_PREPAID',
          entry: { sourceId: { in: ['credit:' + advance.id, 'credit:' + accommodation.id] } },
        },
        select: { side: true, amountMinor: true },
        orderBy: { side: 'asc' },
      })
    );
    expect(credits).toHaveLength(2);
    expect(credits).toEqual(
      expect.arrayContaining([
        { side: 'DEBIT', amountMinor: 1000 },
        { side: 'CREDIT', amountMinor: 1000 },
      ])
    );
    expect(journal).toHaveLength(2);
    expect(
      await within(scope, (tx) =>
        tx.hotelHousekeepingTask.count({
          where: { organizationId, branchId, roomId: { in: [roomId, next.roomId] } },
        })
      )
    ).toBe(2);
  }, 30000);

  it('isolates partner keys and service orders and checks the purchased package', async () => {
    const { branchId, organizationId } = scope;
    const run = await scopedCaller(scope, 'hotel-chain');
    const basic = await scopedCaller(scope);
    await expect(basic((c) => c.hotelApi.list({ branchId }))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const access = await run((c) => c.hotelApi.issue({ branchId, name: 'Read-only inventory' }));
    const { keys } = await run((c) => c.hotelApi.list({ branchId }));
    expect(keys).toHaveLength(1);
    expect(keys[0]).not.toHaveProperty('keyHash');
    expect(
      JSON.stringify(
        await within(scope, (tx) =>
          tx.auditLog.findMany({ where: { organizationId, targetId: keys[0].id } })
        )
      )
    ).not.toContain(access.token);
    const { GET } = await import('@/app/api/hotel/availability/route');
    const tenancy = await import('@/lib/tenancy/host');
    const entitlements = await import('@/lib/entitlements');
    const { hotelPackageEntitlements } = await import('@/lib/hotel/features');
    const org = await tenancy.resolveOrganizationById(organizationId);
    const host = vi.spyOn(tenancy, 'resolveExplicitOrganizationByHost').mockResolvedValue(org);
    const grants = vi.spyOn(entitlements, 'resolveOrganizationEntitlements').mockResolvedValue({
      ...hotelPackageEntitlements('hotel-chain'),
      organizationId,
      vertical: 'HOSPITALITY',
      modules: [],
      seatLimit: 500,
      activeSeats: 1,
    });
    const read = () =>
      GET(
        new Request(
          'https://local.example.test/api/hotel/availability?from=2031-03-02&to=2031-03-03',
          { headers: { authorization: 'Bearer ' + access.token } }
        )
      );
    try {
      const response = await read();
      expect(response.status).toBe(200);
      const inventory = await response.json();
      expect(inventory.inventory.length).toBeGreaterThan(0);
      expect(Object.keys(inventory.inventory[0].days[0]).sort()).toEqual(['available', 'date']);
      await run((c) => c.hotelApi.revoke({ branchId, id: keys[0].id }));
      expect((await read()).status).toBe(401);
    } finally {
      host.mockRestore();
      grants.mockRestore();
    }

    expect((await run((c) => c.hotelApi.list({ branchId }))).keys[0].active).toBe(false);
    const task = await run((c) =>
      c.hotelMaintenance.create({ branchId, title: 'Inspect air conditioning', category: 'REPAIR' })
    );
    await expect(
      run((c) => c.hotelMaintenance.progress({ branchId: other.branchId, id: task.id }))
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await run((c) => c.hotelMaintenance.progress({ branchId, id: task.id }));
    await run((c) =>
      c.hotelMaintenance.progress({ branchId, id: task.id, resolution: 'Filter replaced' })
    );
    expect((await run((c) => c.hotelMaintenance.list({ branchId }))).orders[0].status).toBe(
      'RESOLVED'
    );
  }, 30000);

  it('blocks groups atomically, releases all members and promotes a waitlist entry exactly once', async () => {
    const run = await scopedCaller(scope);
    const { organizationId, branchId } = scope;
    const inventory = await seedInventory(scope, 2);
    const input = {
      ...bookingInput(randomUUID(), inventory.roomTypeId, inventory.ratePlanId),
      quantity: 2,
    };
    await expect(
      run((c) => c.hotelReservations.create({ ...input, quantity: 3 }))
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const group = await run((c) => c.hotelReservations.create(input));
    expect(group.groupId).toBe(group.confirmationNumber);
    const read = await run((c) =>
      c.hotelReservations.list({ branchId, query: group.confirmationNumber })
    );
    expect(read.reservations).toHaveLength(2);
    expect(read.reservations.every((r) => r.groupSize === 2)).toBe(true);
    expect(new Set(read.reservations.map((r) => r.roomId)).size).toBe(2);
    expect(
      await run((c) => c.hotelReservations.confirmGroup({ branchId, groupId: group.groupId! }))
    ).toEqual({ count: 2 });
    const waiting = { ...input, idempotencyKey: randomUUID() };
    const wait = await run((c) => c.hotelReservations.waitlist(waiting));
    expect(await run((c) => c.hotelReservations.waitlist(waiting))).toEqual(wait);
    expect(await run((c) => c.hotelReservations.waitlistQueue({ branchId }))).toHaveLength(1);
    expect(
      await within(other, (tx) => tx.hotelWaitlistEntry.count({ where: { id: wait.id } }))
    ).toBe(0);
    await expect(
      run((c) => c.hotelReservations.promoteWaitlist({ branchId, id: wait.id }))
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await run((c) =>
      c.hotelReservations.cancelGroup({
        branchId,
        groupId: group.groupId!,
        reason: 'Group postponed',
      })
    );
    const promote = () =>
      run((c) => c.hotelReservations.promoteWaitlist({ branchId, id: wait.id }));
    const [a, b] = await Promise.all([promote(), promote()]);
    expect(a).toEqual(b);
    expect(await run((c) => c.hotelReservations.waitlistQueue({ branchId }))).toEqual([]);
    expect(
      await within(scope, (tx) =>
        tx.hotelReservation.count({ where: { organizationId, branchId, groupId: a.groupId } })
      )
    ).toBe(2);
  }, 30000);

  it('allows adjacent day-use windows yet refuses any slot overlapping a sold night', async () => {
    const run = await scopedCaller(scope);
    const { organizationId, branchId, userId } = scope;
    const { roomTypeId, ratePlanId } = await seedInventory(scope, 1);
    const slot = await within(scope, (tx) =>
      tx.hotelRatePlan.create({
        data: {
          organizationId,
          branchId,
          roomTypeId,
          code: 'DAY' + suffix,
          name: 'Day use',
          currency: 'PKR',
          billingCycle: 'SLOT',
          taxBasisPoints: 1600,
          createdById: userId,
        },
      })
    );
    await within(scope, (tx) =>
      tx.hotelRatePlanPrice.create({
        data: {
          organizationId,
          branchId,
          roomTypeId,
          ratePlanId: slot.id,
          validFrom: new Date('2031-01-01'),
          validTo: new Date('2031-12-31'),
          netMinor: BigInt(4000),
          published: true,
          createdById: userId,
        },
      })
    );
    const bookSlot = (slotStart: string, slotEnd: string) =>
      run((c) =>
        c.hotelReservations.create({
          ...bookingInput(randomUUID(), roomTypeId, slot.id),
          departureDate: '2031-03-03',
          slotStart,
          slotEnd,
        })
      );
    await bookSlot('09:00', '11:00');
    await bookSlot('11:00', '13:00');
    const grid = async () =>
      (
        await run((c) =>
          c.hotelReservations.availability({
            branchId,
            arrivalDate: '2031-03-02',
            departureDate: '2031-03-03',
          })
        )
      ).find((day) => day.roomTypeId === roomTypeId);
    expect(await grid()).toMatchObject({ available: 1, supply: 1, demand: 0 });
    await expect(bookSlot('10:00', '12:00')).rejects.toMatchObject({ code: 'CONFLICT' });
    await run((c) =>
      c.hotelReservations.create(bookingInput(randomUUID(), roomTypeId, ratePlanId))
    );
    expect(await grid()).toMatchObject({ available: 0, supply: 1, demand: 1 });
    await expect(bookSlot('14:00', '15:00')).rejects.toMatchObject({ code: 'CONFLICT' });
  }, 30000);

  it('sells a specific compatible berth and a prorated weekly apartment', async () => {
    const run = await scopedCaller(scope);
    const { branchId, organizationId } = scope;
    await within(scope, (tx) =>
      tx.hotelProperty.updateMany({
        where: { branchId, organizationId },
        data: {
          modeOverrides: {
            inventoryKinds: ['ROOM', 'BED', 'UNIT'],
            billingCycles: ['NIGHTLY', 'SLOT', 'WEEKLY'],
            dormPolicies: true,
          },
        },
      })
    );
    const bed = await seedInventory(scope, 1, 'BED');
    const quote = {
      branchId,
      arrivalDate: '2031-03-03',
      departureDate: '2031-03-10',
      adults: 1,
      roomTypeId: bed.roomTypeId,
      ratePlanId: bed.ratePlanId,
    };
    expect(
      (await run((c) => c.hotelReservations.quote({ ...quote, gender: 'MALE' }))).available
    ).toBe(0);
    expect(
      (await run((c) => c.hotelReservations.quote({ ...quote, gender: 'FEMALE' }))).available
    ).toBe(2);
    const held = await run((c) =>
      c.hotelReservations.create({
        ...bookingInput(randomUUID(), bed.roomTypeId, bed.ratePlanId),
        ...quote,
        gender: 'FEMALE',
      })
    );
    const row = await within(scope, (tx) =>
      tx.hotelReservation.findFirstOrThrow({ where: { id: held.id, branchId, organizationId } })
    );
    expect(row.bedId).not.toBeNull();
    expect(
      (await run((c) => c.hotelReservations.quote({ ...quote, gender: 'FEMALE' }))).available
    ).toBe(1);
    await run((c) =>
      c.hotelReservations.cancel({ branchId, id: held.id, version: 1, reason: 'Dates changed' })
    );
    expect(
      (await run((c) => c.hotelReservations.quote({ ...quote, gender: 'FEMALE' }))).available
    ).toBe(2);
    const apt = await seedInventory(scope, 1, 'UNIT');
    const priced = await run((c) =>
      c.hotelReservations.quote({
        ...quote,
        roomTypeId: apt.roomTypeId,
        ratePlanId: apt.ratePlanId,
      })
    );
    expect(priced.netMinor).toEqual('10000');
    expect(priced.available).toBe(1);
  }, 30000);

  it('publishes selected direct rates only, handles one private stay and rejects revoked or cross-property links', async () => {
    const { publicBooking, publicBookingAction } = await import('./hotel-direct-booking');
    const { hotelPackageEntitlements } = await import('@/lib/hotel/features');
    const { resolveOrganizationById } = await import('@/lib/tenancy/host');
    const entitlements = await import('@/lib/entitlements');
    const { organizationId, branchId } = scope;
    const organization = await resolveOrganizationById(organizationId);
    const second = await resolveOrganizationById(other.organizationId);
    const run = await scopedCaller(scope, 'hotel-pro');
    const inventory = await seedInventory(scope, 1);
    const settings = await run((c) => c.hotelReservations.directBooking({ branchId }));
    const slug = settings.slug;
    expect(settings.enabled).toBe(false);
    await expect(publicBooking(organization!, slug, { action: 'property' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    const ids = [inventory.ratePlanId];
    await run((c) =>
      c.hotelReservations.setDirectBooking({ branchId, enabled: true, ratePlanIds: ids })
    );
    // The disposable tenant has no catalog package. Publication alone cannot grant access.
    await expect(publicBooking(organization!, slug, { action: 'property' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const snapshot = vi
      .spyOn(entitlements, 'resolvePlatformOrganizationEntitlements')
      .mockResolvedValue({
        ...hotelPackageEntitlements('hotel-pro'),
        seatLimit: 75,
        activeSeats: 1,
        organizationId,
        vertical: 'HOSPITALITY',
        modules: [],
      });
    try {
      const page = await publicBooking(organization!, slug, { action: 'property' });
      if (page.kind !== 'property') throw new Error('Expected property');
      expect(page.rates.map((r) => r.id)).toEqual(ids);
      expect(JSON.stringify(page)).not.toContain(branchId);
      const selection = {
        ratePlanId: inventory.ratePlanId,
        adults: 1,
        children: 0,
        arrivalDate: '2031-09-07',
        departureDate: '2031-09-08',
      };
      await expect(
        publicBooking(organization!, slug, {
          action: 'quote',
          selection: { ...selection, ratePlanId: fixture.ratePlanId },
        })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      const quote = await publicBooking(organization!, slug, { action: 'quote', selection });
      if (quote.kind !== 'quote') throw new Error('Expected quote');
      expect(quote).toMatchObject({ available: true, totalMinor: '11600', taxMinor: '1600' });
      const token = randomBytes(32).toString('hex');
      const hold = {
        action: 'hold' as const,
        selection,
        token,
        quoteId: quote.quoteId,
        guest: { firstName: 'Private', lastName: 'Name', email: 'guest@example.test' },
      };
      expect(publicBookingAction.safeParse({ ...hold, branchId }).success).toBe(false);
      expect(
        publicBookingAction.safeParse({ ...hold, guest: { ...hold.guest, id: scope.userId } })
          .success
      ).toBe(false);
      await expect(
        publicBooking(organization!, slug, { ...hold, quoteId: 'a'.repeat(64) })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      const first = await publicBooking(organization!, slug, hold);
      if (first.kind !== 'stay') throw new Error('Expected stay');
      expect(first.status).toBe('HOLD');
      expect(JSON.stringify(first)).not.toMatch(/Private|guest@example.test|folio|guestId/);
      expect(JSON.stringify(first)).not.toContain(token);
      expect(await publicBooking(organization!, slug, hold)).toEqual(first);
      await expect(publicBooking(second!, slug, { action: 'stay', token })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      const confirmed = await publicBooking(organization!, slug, { action: 'confirm', token });
      expect(confirmed).toMatchObject({ status: 'CONFIRMED' });
      const stored = await within(scope, (tx) =>
        tx.hotelReservation.findFirstOrThrow({
          where: { organizationId, branchId, confirmationNumber: first.confirmationNumber },
        })
      );
      expect(stored.guestTokenHash).not.toEqual(token);
      const identity = { branchId, id: stored.id };
      const issued = await run((c) => c.hotelReservations.guestLink(identity));
      const rotated = issued.path.split('#token=')[1];
      await expect(
        publicBooking(organization!, slug, { action: 'stay', token })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(publicBooking(organization!, slug, hold)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      await run((c) => c.hotelReservations.revokeGuestLink(identity));
      await expect(
        publicBooking(organization!, slug, { action: 'stay', token: rotated })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      const replacement = await run((c) => c.hotelReservations.guestLink(identity));
      const replacementToken = replacement.path.split('#token=')[1];
      const cancelled = await publicBooking(organization!, slug, {
        action: 'cancel',
        token: replacementToken,
      });
      expect(cancelled).toMatchObject({ status: 'CANCELLED' });
      const readStay = () =>
        publicBooking(organization!, slug, { action: 'stay', token: replacementToken });
      await expect(readStay()).resolves.toMatchObject({ status: 'CANCELLED' });
      const storedStay = () =>
        within(scope, (tx) =>
          tx.hotelReservation.findFirstOrThrow({ where: { organizationId, ...identity } })
        );
      const beforeRevocation = await storedStay();
      const staffStay = async () =>
        (await run((c) => c.hotelReservations.list(identity))).reservations[0];
      const visible = await staffStay();
      expect(visible.hasGuestLink).toBe(true);
      expect(visible).not.toHaveProperty('guestTokenHash');
      expect(visible).not.toHaveProperty('guestTokenExpiresAt');
      const foreign = await scopedCaller(other, 'hotel-pro');
      await expect(
        foreign((c) =>
          c.hotelReservations.revokeGuestLink({ ...identity, branchId: other.branchId })
        )
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(run((c) => c.hotelReservations.guestLink(identity))).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      // Clearing access cannot be combined with a change to a closed stay.
      await expect(
        within(scope, (tx) =>
          tx.hotelReservation.update({
            where: { organizationId, ...identity },
            data: {
              guestTokenHash: null,
              guestTokenExpiresAt: null,
              version: { increment: 1 },
              adults: 2,
            },
          })
        )
      ).rejects.toThrow(/Invalid reservation change/);
      const revoke = () => run((c) => c.hotelReservations.revokeGuestLink(identity));
      await expect(revoke()).resolves.toEqual({ revoked: true });
      await expect(readStay()).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect((await staffStay()).hasGuestLink).toBe(false);
      await expect(revoke()).resolves.toEqual({ revoked: true });
      expect(await storedStay()).toEqual({
        ...beforeRevocation,
        guestTokenHash: null,
        guestTokenExpiresAt: null,
        version: beforeRevocation.version + 1,
        updatedAt: expect.any(Date),
      });
      expect(
        await publicBooking(organization!, slug, { action: 'quote', selection })
      ).toMatchObject({ available: true });
      await run((c) => c.hotelReservations.setDirectBooking({ branchId, enabled: false }));
      await expect(
        publicBooking(organization!, slug, { action: 'property' })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    } finally {
      snapshot.mockRestore();
    }
  }, 90000);
});
