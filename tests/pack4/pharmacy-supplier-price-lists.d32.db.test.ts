// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { SUPPORT_SESSION_REFUSED_MESSAGE } from '@/lib/tenancy/support-session-rule';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import type { TRPCContext } from '@/server/trpc';

import { assertDisposableRlsDatabase } from '../disposable-rls-database';

const databaseUrl = process.env.TEST_DATABASE_URL;
type TenantDb = typeof import('@/lib/tenancy/scoped-db');
type Router =
  typeof import('@/server/routers/pharmacy-supplier-price-lists').pharmacySupplierPriceListsRouter;
type Caller = ReturnType<Router['createCaller']>;
type Procedure = keyof Caller;
type Person = { id: string; organizationId: string; role: 'ADMIN' | 'EMPLOYEE' };
type Target = { supplierId: string; priceListId: string; lineId: string };

let tenantDb: TenantDb;
let createCaller: (ctx: TRPCContext) => { pharmacySupplierPriceLists: Caller };
let disconnect: (() => Promise<void>) | undefined;

const PRODUCT = 'Synthetic D32 tablets';
const FORBIDDEN = { code: 'FORBIDDEN', message: 'You do not have permission for this action.' };
const SUPPORT_REFUSED = { code: 'FORBIDDEN', message: SUPPORT_SESSION_REFUSED_MESSAGE };
const upload = (supplierId: string) => ({
  supplierId,
  fileName: 'synthetic-d32.csv',
  content: Buffer.from(`Product,Pack,TP,MRP\n${PRODUCT},BOX,8.00,10.00\n`).toString('base64'),
});
const decide = (lineId: string, decision: 'APPROVE' | 'REJECT' = 'APPROVE') => ({
  lineIds: [lineId],
  decision,
});
const notFound = (message: string) => ({ code: 'NOT_FOUND', message });
const target = (prefix: string): Target => ({
  supplierId: `${prefix}_supplier`,
  priceListId: `${prefix}_list`,
  lineId: `${prefix}_line`,
});

type Case = {
  call: (caller: Caller, row: Target) => Promise<unknown>;
  capability: 'pharmacy:procurement' | 'admin:access';
  foreign: { value: unknown } | { error: { code: string; message: string } };
};
const procedures = {
  options: {
    call: (caller) => caller.options(),
    capability: 'pharmacy:procurement',
    foreign: { value: { suppliers: [] } },
  },
  list: {
    call: (caller) => caller.list(),
    capability: 'pharmacy:procurement',
    foreign: { value: [] },
  },
  review: {
    call: (caller, row) => caller.review({ priceListId: row.priceListId }),
    capability: 'pharmacy:procurement',
    foreign: { error: notFound('Price list not found.') },
  },
  import: {
    call: (caller, row) => caller.import(upload(row.supplierId)),
    capability: 'pharmacy:procurement',
    foreign: { error: notFound('Supplier not found.') },
  },
  decide: {
    call: (caller, row) => caller.decide(decide(row.lineId)),
    capability: 'admin:access',
    foreign: { error: notFound('Price draft not found.') },
  },
} satisfies Record<Procedure, Case>;

async function outcome(call: Promise<unknown>) {
  try {
    return { value: await call };
  } catch (error) {
    if (!(error instanceof TRPCError)) throw error;
    return { error: { code: error.code, message: error.message } };
  }
}

/**
 * Guard-only double: keep real membership/branch lookups, but allow no price-list
 * resolver data access. The distinct sentinel cannot satisfy a refusal assertion.
 * This avoids reading an unassigned branch's data or writing as support, even
 * when the guard under test is absent.
 */
function guardOnly(tx: ScopedDb): ScopedDb {
  const authModels = new Set(['user', 'pharmacyBranch', 'pharmacyBranchAssignment']);
  return new Proxy(tx, {
    get(db, key, receiver) {
      if (key === 'then') return undefined;
      if (typeof key === 'string' && authModels.has(key)) return Reflect.get(db, key, receiver);
      throw new Error('D32 guard-only caller stopped before business-data access');
    },
  });
}

function caller(tx: ScopedDb, user: Person, kind: 'normal' | 'branch' | 'support') {
  const support =
    kind === 'support'
      ? {
          supportSessionId: 'd32-synthetic-support-session',
          platformUserId: 'd32-synthetic-platform-operator',
          tenantUserId: user.id,
          tenantUserRole: user.role,
          organizationId: user.organizationId,
          reason: 'Synthetic D32 fixture',
          expiresAt: new Date(Date.now() + 60_000),
        }
      : null;
  const context: TRPCContext = {
    db: kind === 'normal' ? tx : guardOnly(tx),
    session: {
      expires: new Date(Date.now() + 60_000).toISOString(),
      user: {
        ...user,
        organizationSlug: user.organizationId,
        organizationStatus: 'ACTIVE',
        name: 'Synthetic D32 staff',
        email: `${user.id}@example.test`,
        status: 'ACTIVE',
        department: 'PHARMACY',
        title: 'Fixture staff',
        ...(support
          ? {
              isSupportSession: true,
              supportSessionId: support.supportSessionId,
              platformUserId: support.platformUserId,
            }
          : {}),
      },
    },
    entitlements: {
      organizationId: user.organizationId,
      enabledModules: ['pharmacy-procurement'],
      activeSeats: 4,
      seatLimit: 10,
      modules: [],
      limits: {},
    },
    organization: null,
    support,
    requestMeta: { ip: null, userAgent: null },
    // Both route and business audit rows stay in the rollback-only transaction.
    audit: { db: tx, detail: {} },
  };
  return createCaller(context).pharmacySupplierPriceLists;
}

function snapshot(tx: ScopedDb, organizationId: string) {
  // Exclude generic request/refusal auditing. Those events can legitimately be
  // appended for a denied request. These are explicit business audit actions.
  const actions = [
    'pharmacySupplierPriceLists.import',
    'pharmacySupplierPriceLists.approveDraft',
    'pharmacySupplierPriceLists.rejectDraft',
  ];
  return Promise.all([
    tx.pharmacySupplier.findMany({ orderBy: { id: 'asc' } }),
    tx.pharmacySupplierPriceList.findMany({ orderBy: { id: 'asc' } }),
    tx.pharmacySupplierPriceListLine.findMany({ orderBy: { id: 'asc' } }),
    tx.pharmacyPackPrice.findMany({ orderBy: { id: 'asc' } }),
    tx.auditLog.findMany({
      where: { organizationId, action: { in: actions }, targetId: { not: null } },
      orderBy: { id: 'asc' },
    }),
  ]).then(([suppliers, lists, lines, prices, audit]) => ({
    suppliers,
    lists,
    lines,
    prices,
    audit,
  }));
}

async function seed(tx: ScopedDb) {
  const prefix = `d32_${randomUUID()}`;
  const home = `${prefix}_home`;
  const other = `${prefix}_other`;
  const row = target(home);
  const missing = target(`${prefix}_absent`);
  const branchA = `${home}_a`;
  const branchB = `${home}_b`;
  const people = {
    owner: { id: `${home}_owner`, organizationId: home, role: 'ADMIN' },
    buyer: { id: `${home}_buyer`, organizationId: home, role: 'EMPLOYEE' },
    cashier: { id: `${home}_cashier`, organizationId: home, role: 'EMPLOYEE' },
    branchB: { id: `${home}_branch_b`, organizationId: home, role: 'ADMIN' },
    foreign: { id: `${other}_owner`, organizationId: other, role: 'ADMIN' },
  } satisfies Record<string, Person>;

  for (const organizationId of [home, other]) {
    await tx.organization.create({
      data: {
        id: organizationId,
        slug: organizationId,
        legalName: 'Synthetic D32 pharmacy',
        displayName: 'Synthetic D32 pharmacy',
        status: 'ACTIVE',
        vertical: 'PHARMACY',
      },
    });
    await tenantDb.withOrganizationDefaults(tx, organizationId, async (db) => {
      await db.organizationDepartment.create({
        data: { organizationId, key: 'PHARMACY', name: 'Pharmacy' },
      });
      for (const person of Object.values(people).filter(
        (u) => u.organizationId === organizationId
      )) {
        await db.user.create({
          data: {
            ...person,
            name: 'Synthetic D32 staff',
            email: `${person.id}@example.test`,
            status: 'ACTIVE',
            department: 'PHARMACY',
            title: 'Fixture staff',
          },
        });
      }
    });
  }

  await tenantDb.withOrganizationDefaults(tx, home, async (db) => {
    await db.userPermissionOverride.create({
      data: {
        organizationId: home,
        userId: people.buyer.id,
        capability: 'pharmacy:procurement',
        effect: 'ALLOW',
        reason: 'Synthetic procurement assignment',
      },
    });
    for (const branchId of [branchA, branchB]) {
      await db.pharmacyBranch.create({
        data: {
          organizationId: home,
          id: branchId,
          code: branchId,
          name: 'Synthetic D32 branch',
          addressLine: '1 Synthetic Street',
          city: 'Fixture City',
          provinceCode: 'PB',
        },
      });
    }
    await db.pharmacyBranchAssignment.createMany({
      data: [
        { organizationId: home, userId: people.owner.id, branchId: branchA },
        { organizationId: home, userId: people.buyer.id, branchId: branchA },
        { organizationId: home, userId: people.cashier.id, branchId: branchA },
        { organizationId: home, userId: people.branchB.id, branchId: branchB },
      ],
    });

    await db.pharmacySupplier.create({
      data: { id: row.supplierId, organizationId: home, name: 'Synthetic D32 supplier' },
    });
    const medicine = await db.medicine.create({
      data: {
        organizationId: home,
        productName: PRODUCT,
        productFamily: 'PHARMACEUTICAL',
        presentations: { create: { organizationId: home, presentation: 'Synthetic box' } },
      },
      include: { presentations: true },
    });
    const pack = await db.packLevel.create({
      data: {
        organizationId: home,
        presentationId: medicine.presentations[0]!.id,
        versionGroupId: medicine.id,
        version: 1,
        level: 'BOX',
        unitsPerParent: 1,
        effectiveFrom: new Date('2020-01-01T00:00:00Z'),
      },
    });
    await db.pharmacySupplierPriceList.create({
      data: {
        id: row.priceListId,
        organizationId: home,
        supplierId: row.supplierId,
        importedById: people.buyer.id,
        fileName: 'synthetic-d32-seed.csv',
        sourceHash: createHash('sha256').update('D32 fixture list').digest('hex'),
        rowCount: 1,
      },
    });
    await db.pharmacySupplierPriceListLine.create({
      data: {
        id: row.lineId,
        organizationId: home,
        priceListId: row.priceListId,
        rowNumber: 2,
        productText: PRODUCT,
        matchStatus: 'MATCHED',
        medicineId: medicine.id,
        packLevelId: pack.id,
        listMrpMinor: 1000,
        draftStatus: 'DRAFT',
        draftMrpMinor: 1000,
        draftSellingPriceMinor: 900,
      },
    });
  });
  return { people, row, missing, branchA, branchB };
}

type Fixture = Awaited<ReturnType<typeof seed>>;
const rollback = new Error(
  'Roll back synthetic D32 fixtures, including append-only prices and audit'
);

function withFixture(work: (tx: ScopedDb, fixture: Fixture) => Promise<void>) {
  return tenantDb
    .withPlatformDb(async (tx) => {
      await work(tx, await seed(tx));
      throw rollback;
    })
    .catch((error: unknown) => {
      if (error !== rollback) throw error;
    });
}

function asPerson<T>(tx: ScopedDb, user: Person, work: (db: ScopedDb) => Promise<T>) {
  return tenantDb.withOrganizationDefaults(tx, user.organizationId, async (db) => {
    await db.$queryRawUnsafe("SELECT set_config('app.current_user_id', $1, true)", user.id);
    return work(db);
  });
}

function invoke(
  tx: ScopedDb,
  user: Person,
  procedure: Procedure,
  row: Target,
  kind: 'normal' | 'branch' | 'support' = 'normal'
) {
  const testCase: Case = procedures[procedure];
  return asPerson(tx, user, (db) => outcome(testCase.call(caller(db, user, kind), row)));
}

const store = (tx: ScopedDb, user: Person) =>
  asPerson(tx, user, (db) => snapshot(db, user.organizationId));

describe.skipIf(!databaseUrl)('D32 supplier-price-list router with PostgreSQL RLS', () => {
  beforeAll(async () => {
    assertDisposableRlsDatabase(databaseUrl!);
    process.env.DATABASE_URL = databaseUrl;
    tenantDb = await import('@/lib/tenancy/scoped-db');
    const [{ router }, { pharmacySupplierPriceListsRouter }] = await Promise.all([
      import('@/server/trpc'),
      import('@/server/routers/pharmacy-supplier-price-lists'),
    ]);
    createCaller = router({
      pharmacySupplierPriceLists: pharmacySupplierPriceListsRouter,
    }).createCaller;
    const { db } = await import('@/lib/db');
    disconnect = () => db.$disconnect();
    await assertRlsEnforcingRole(tenantDb.withPlatformDb);
  });

  afterAll(async () => disconnect?.());

  it('uses the real caller with data visible to the assigned buyer, and assigns the restricted actor only to branch B', () =>
    withFixture(async (tx, { people, row, branchA, branchB }) => {
      await asPerson(tx, people.buyer, async (db) => {
        const assigned = await db.pharmacyBranchAssignment.findMany({
          where: { userId: people.buyer.id, active: true },
          select: { branchId: true },
        });
        expect(assigned).toEqual([{ branchId: branchA }]);
        const buyer = caller(db, people.buyer, 'normal');
        expect(await buyer.options()).toEqual({
          suppliers: [{ id: row.supplierId, name: 'Synthetic D32 supplier' }],
        });
        expect(await buyer.list()).toMatchObject([{ id: row.priceListId, drafts: 1 }]);
        expect(await buyer.review({ priceListId: row.priceListId })).toMatchObject({
          id: row.priceListId,
          lines: [{ id: row.lineId, draftStatus: 'DRAFT' }],
        });
      });
      await asPerson(tx, people.branchB, async (db) => {
        expect(
          await db.pharmacyBranchAssignment.findMany({
            where: { userId: people.branchB.id, active: true },
            select: { branchId: true },
          })
        ).toEqual([{ branchId: branchB }]);
      });
    }));

  for (const procedure of Object.keys(procedures) as Procedure[]) {
    const testCase: Case = procedures[procedure];
    it(`${procedure} reveals and changes nothing across businesses`, () =>
      withFixture(async (tx, { people, row, missing }) => {
        const homeBefore = await store(tx, people.owner);
        const foreignBefore = await store(tx, people.foreign);
        expect(await invoke(tx, people.foreign, procedure, row)).toEqual(testCase.foreign);
        expect(await invoke(tx, people.foreign, procedure, missing)).toEqual(testCase.foreign);
        expect(await store(tx, people.owner)).toEqual(homeBefore);
        expect(await store(tx, people.foreign)).toEqual(foreignBefore);
      }));

    it(`${procedure} refuses a same-business user without ${testCase.capability}`, () =>
      withFixture(async (tx, { people, row, missing }) => {
        const denied = testCase.capability === 'admin:access' ? people.buyer : people.cashier;
        const before = await store(tx, people.owner);
        expect(await invoke(tx, denied, procedure, row)).toEqual({ error: FORBIDDEN });
        expect(await invoke(tx, denied, procedure, missing)).toEqual({ error: FORBIDDEN });
        expect(await store(tx, people.owner)).toEqual(before);
      }));

    // The tenant-wide procedure has no branch-assignment check before business-data access.
    it.fails(
      `${procedure} refuses or hides the out-of-branch target from a branch-B-only member`,
      () =>
        withFixture(async (tx, { people, row, missing }) => {
          const before = await store(tx, people.owner);
          const existingResult = await invoke(tx, people.branchB, procedure, row, 'branch');
          const missingResult = await invoke(tx, people.branchB, procedure, missing, 'branch');
          expect(await store(tx, people.owner)).toEqual(before);
          expect(existingResult).toEqual(missingResult);
          expect([{ error: FORBIDDEN }, testCase.foreign]).toContainEqual(existingResult);
        })
    );
  }

  for (const procedure of ['import', 'decide'] as const) {
    // This mutation does not opt into the central support-session refusal.
    it.fails(
      `${procedure} refuses an otherwise authorized support session before accessing business data`,
      () =>
        withFixture(async (tx, { people, row, missing }) => {
          const before = await store(tx, people.owner);
          const existingResult = await invoke(tx, people.owner, procedure, row, 'support');
          const missingResult = await invoke(tx, people.owner, procedure, missing, 'support');
          expect(await store(tx, people.owner)).toEqual(before);
          expect(existingResult).toEqual(missingResult);
          expect(existingResult).toEqual({ error: SUPPORT_REFUSED });
        })
    );
  }

  it('import replays the identical unchanged comparison without another list, row, price, or business audit', () =>
    withFixture(async (tx, { people, row }) => {
      const input = upload(row.supplierId);
      const before = await store(tx, people.owner);
      const send = () =>
        asPerson(tx, people.buyer, (db) => caller(db, people.buyer, 'normal').import(input));

      const first = await send();
      expect(first.replayed).toBe(false);
      const once = await store(tx, people.owner);
      expect(once.lists).toHaveLength(before.lists.length + 1);
      expect(once.lines).toHaveLength(before.lines.length + 1);
      expect(once.lines.find((line) => line.priceListId === first.priceListId)).toMatchObject({
        draftStatus: 'DRAFT',
        listMrpMinor: 1000,
      });
      expect(once.prices).toEqual(before.prices);
      expect(once.audit).toHaveLength(before.audit.length + 1);
      expect(await send()).toEqual({ priceListId: first.priceListId, replayed: true });
      expect(await store(tx, people.owner)).toEqual(once);
    }));

  it.each(['APPROVE', 'REJECT'] as const)(
    'decide %s changes a draft only once when called twice with identical input',
    (decision) =>
      withFixture(async (tx, { people, row }) => {
        const input = decide(row.lineId, decision);
        const before = await store(tx, people.owner);
        const send = () =>
          asPerson(tx, people.owner, (db) => caller(db, people.owner, 'normal').decide(input));

        const first = await send();
        expect(first).toMatchObject([{ id: row.lineId, decision }]);
        const once = await store(tx, people.owner);
        const approved = decision === 'APPROVE';
        expect(once.lines).toMatchObject([
          {
            id: row.lineId,
            draftStatus: approved ? 'APPROVED' : 'REJECTED',
            decidedById: people.owner.id,
            packPriceId: first[0]!.packPriceId,
          },
        ]);
        if (approved) {
          expect(once.prices).toMatchObject([
            {
              id: first[0]!.packPriceId,
              source: 'supplier',
              mrpMinor: 1000,
              sellingPriceMinor: 900,
            },
          ]);
        } else {
          expect(first[0]!.packPriceId).toBeNull();
          expect(once.prices).toEqual(before.prices);
        }
        expect(once.audit).toHaveLength(before.audit.length + 1);
        await expect(send()).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: 'Row 2 has no open price draft.',
        });
        expect(await store(tx, people.owner)).toEqual(once);
      })
  );
});
