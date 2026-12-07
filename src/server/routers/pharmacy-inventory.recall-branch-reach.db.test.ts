/**
 * RC3 — recalls act for the caller's own branches only, through the real router, against
 * PostgreSQL as a NOSUPERUSER NOBYPASSRLS role with forced row-level security.
 *
 * Owner rule: safety staff act for their OWN assigned branches. The organisation owner (all-capability
 * access and role ADMIN) and a holder of the exact grant `pharmacy:all-branches` reach every branch. A
 * recall-wide action (raise, confirm, dismiss, reverse, close, change a batch's state) needs reach over
 * every active branch the recall touches. Recalls are never closed automatically.
 *
 * Skipped unless TEST_DATABASE_URL names that role on a migrated disposable database.
 */
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;
const describeIfDatabase = databaseUrl ? describe : describe.skip;

vi.mock('@/server/audit', async () => {
  const actual = await vi.importActual<typeof import('@/server/audit')>('@/server/audit');
  return { ...actual, recordTrpcAudit: vi.fn() };
});

const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
const ORG = `org_rc3_${suffix}`;
const ids = {
  branchA: `br_rc3_a_${suffix}`,
  branchB: `br_rc3_b_${suffix}`,
  branchC: `br_rc3_c_${suffix}`,
  owner: `user_rc3_owner_${suffix}`,
  safetyA: `user_rc3_sa_${suffix}`,
  safetyB: `user_rc3_sb_${suffix}`,
  nobody: `user_rc3_none_${suffix}`,
  holder: `user_rc3_holder_${suffix}`,
  legacyAdmin: `user_rc3_legacy_${suffix}`,
};

type Person = { id: string; role: 'ADMIN' | 'EMPLOYEE' };
type InventoryCaller = ReturnType<
  (typeof import('./pharmacy-inventory'))['pharmacyInventoryRouter']['createCaller']
>;

const owner: Person = { id: ids.owner, role: 'ADMIN' };
const safetyA: Person = { id: ids.safetyA, role: 'EMPLOYEE' };
const safetyB: Person = { id: ids.safetyB, role: 'EMPLOYEE' };
const nobody: Person = { id: ids.nobody, role: 'EMPLOYEE' };
const holder: Person = { id: ids.holder, role: 'EMPLOYEE' };
// Role ADMIN with no organisation role and no all-capability access: not the owner by the owner rule.
const legacyAdmin: Person = { id: ids.legacyAdmin, role: 'ADMIN' };

let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let withPlatformDb: typeof import('@/lib/tenancy/scoped-db').withPlatformDb;
let inventory: typeof import('./pharmacy-inventory');
let ledger: typeof import('@/lib/pharmacy/stock-ledger');
let drap: typeof import('@/lib/pharmacy/drap-monitoring');
let refusals: typeof import('@/lib/pharmacy/recall-branch-reach');
let staleRefusals: typeof import('@/lib/pharmacy/recall-refusal');
let disconnect: (() => Promise<void>) | null = null;

function context(db: unknown, user: Person) {
  return {
    db,
    entitlements: {
      organizationId: ORG,
      enabledModules: ['pharmacy-inventory'],
      modules: [],
      limits: {},
      seatLimit: 10,
      activeSeats: 1,
    },
    session: {
      expires: 'later',
      user: {
        id: user.id,
        role: user.role,
        department: 'LEADERSHIP',
        status: 'ACTIVE',
        organizationId: ORG,
      },
    },
    organization: { id: ORG, vertical: 'PHARMACY' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as never;
}

/** One request by one person: its own transaction, as /api/trpc runs it. */
function act<T>(user: Person, run: (api: InventoryCaller) => Promise<T>): Promise<T> {
  return withTenantDb(
    ORG,
    (db) =>
      run(inventory.pharmacyInventoryRouter.createCaller(context(db, user)) as InventoryCaller),
    { timeout: 60_000 }
  );
}

/** A refusal aborts the PostgreSQL transaction, so each expected one gets its own request. */
function outcome(user: Person, run: (api: InventoryCaller) => Promise<unknown>) {
  return act(user, run).then(
    () => ({ resolved: true }),
    (error: { code?: string; message?: string }) => ({ code: error.code, message: error.message })
  );
}

let unique = 0;
const tag = (label: string) => `${suffix}-${label}-${(unique += 1)}`;

type Placement = { branchId: string; units: number };
type Seed = {
  medicineId: string;
  batchId: string;
  registration: string;
  lots: Map<string, { lotId: string; locationId: string }>;
};

/** A private medicine with one batch received at each of the given branches. */
async function seed(label: string, placements: Placement[]): Promise<Seed> {
  return withTenantDb(ORG, async (db) => {
    const registration = `DRAP-${tag(label)}`;
    const medicine = await db.medicine.create({
      data: {
        organizationId: ORG,
        productName: `Recall reach ${tag(label)}`,
        productFamily: 'PHARMACEUTICAL',
        drapRegistrationNumber: registration,
        presentations: { create: { organizationId: ORG, presentation: 'Tablet' } },
      },
      include: { presentations: true },
    });
    const packLevel = await db.packLevel.create({
      data: {
        organizationId: ORG,
        presentationId: medicine.presentations[0]!.id,
        versionGroupId: `strip-${tag(label)}`,
        version: 1,
        level: 'STRIP',
        unitsPerParent: 1,
        effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
      },
    });
    const expiresAt = new Date(Date.now() + 90 * 86_400_000);
    const batch = await db.pharmacyManufacturingBatch.create({
      data: {
        organizationId: ORG,
        medicineId: medicine.id,
        batchNumber: `B-${tag(label)}`,
        expiresAt,
        expiryPrecision: 'DAY',
      },
    });
    const lots = new Map<string, { lotId: string; locationId: string }>();
    for (const { branchId, units } of placements) {
      const location = await db.pharmacyStockLocation.create({
        data: {
          organizationId: ORG,
          branchId,
          code: `S-${tag(label)}`,
          name: 'Shelf',
          kind: 'STORE',
        },
      });
      const { lot } = await ledger.receiveLot(
        db,
        { organizationId: ORG, branchId, actorId: ids.owner },
        {
          manufacturingBatchId: batch.id,
          packLevelId: packLevel.id,
          stockLocationId: location.id,
          unitsPerPack: 1,
          supplierName: 'Distributor Ltd',
          supplierInvoiceRef: `INV-${tag(label)}`,
          unitCostMinor: 1200,
          printedMrpMinor: 2000,
          receivedExpiresAt: expiresAt,
          receivedExpiryPrecision: 'DAY',
          quantityUnits: units,
          idempotencyKey: `receipt-${tag(label)}`,
          receivedAt: new Date('2026-02-01T00:00:00.000Z'),
        }
      );
      lots.set(branchId, { lotId: lot.id, locationId: location.id });
    }
    return { medicineId: medicine.id, batchId: batch.id, registration, lots };
  });
}

/** A medicine-wide recall notice raised by the owner. */
async function raise(seeded: Seed) {
  return act(owner, (api) =>
    api.createRecall({
      medicineId: seeded.medicineId,
      reference: tag('recall'),
      reason: 'Contamination',
    })
  );
}

/** A DRAP alert (no batches named: every batch of the medicine) waiting for a person. */
async function draft(seeded: Seed) {
  return withTenantDb(ORG, async (db) => {
    const ingest = await drap.ingestDrapNotice(
      db,
      { organizationId: ORG, actorId: ids.owner },
      'MANUAL',
      {
        kind: 'RECALL',
        sourceReference: tag('alert'),
        drapRegistrationNumber: seeded.registration,
        reason: 'Contamination',
      }
    );
    expect(ingest.matchStatus).toBe('MATCHED');
    return ingest.id;
  });
}

const noticeState = (id: string) =>
  withTenantDb(ORG, (db) =>
    db.pharmacyRecallNotice.findFirstOrThrow({
      where: { organizationId: ORG, id },
      select: { status: true },
    })
  );
const acknowledgements = (noticeId: string) =>
  withTenantDb(ORG, async (db) =>
    (
      await db.pharmacyRecallAcknowledgement.findMany({
        where: { organizationId: ORG, recallNoticeId: noticeId },
        select: { branchId: true },
      })
    )
      .map((row) => row.branchId)
      .sort()
  );
const unitsAt = (at: { lotId: string }, disposition: 'AVAILABLE' | 'QUARANTINE') =>
  withTenantDb(ORG, async (db) => {
    const rows = await db.pharmacyStockBalance.findMany({
      where: { organizationId: ORG, inventoryLotId: at.lotId, disposition },
      select: { onHandUnits: true },
    });
    return rows.reduce((sum, row) => sum + row.onHandUnits, 0);
  });

beforeAll(async () => {
  if (!databaseUrl) return;
  const scoped = await import('@/lib/tenancy/scoped-db');
  const { seedDepartments } = await import('@/lib/test-support/departments');
  const { db } = await import('@/lib/db');
  inventory = await import('./pharmacy-inventory');
  ledger = await import('@/lib/pharmacy/stock-ledger');
  drap = await import('@/lib/pharmacy/drap-monitoring');
  refusals = await import('@/lib/pharmacy/recall-branch-reach');
  staleRefusals = await import('@/lib/pharmacy/recall-refusal');
  withTenantDb = scoped.withTenantDb;
  withPlatformDb = scoped.withPlatformDb;
  disconnect = () => db.$disconnect();

  const [role] = await withPlatformDb((tx) =>
    tx.$queryRawUnsafe<Array<{ rolsuper: boolean; rolbypassrls: boolean }>>(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    )
  );
  expect(role).toEqual({ rolsuper: false, rolbypassrls: false });

  await withPlatformDb(async (tx) => {
    await tx.$executeRawUnsafe(
      `INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
       VALUES ($1, $1, 'Recall reach', 'Recall reach', 'PHARMACY', 'ACTIVE', 'SHARED', now(), now())`,
      ORG
    );
  });

  const address = { addressLine: '1 Road', city: 'Lahore', provinceCode: 'PB' };
  await withTenantDb(ORG, async (db: ScopedDb) => {
    await seedDepartments(db, [ORG], ['LEADERSHIP']);
    await db.pharmacyBranch.createMany({
      data: [
        { id: ids.branchA, code: 'A', name: 'Branch A', ...address },
        { id: ids.branchB, code: 'B', name: 'Branch B', ...address },
        { id: ids.branchC, code: 'C', name: 'Branch C', ...address },
      ],
    });
    const safetyRole = await db.organizationRole.create({
      data: {
        key: `safety-officer-${suffix}`,
        name: 'Safety officer',
        permissions: { create: [{ capability: 'pharmacy:safety', effect: 'ALLOW' as const }] },
      },
      select: { id: true },
    });
    // The built-in Owner role, as a real pharmacy has it.
    const ownerRole = await db.organizationRole.create({
      data: { key: 'owner', name: 'Owner', isSystem: true },
      select: { id: true },
    });
    const person = (id: string, overrides: Array<{ capability: string }>, admin = false) =>
      db.user.create({
        data: {
          id,
          name: `Person ${id}`,
          email: `${id}@example.test`,
          department: 'LEADERSHIP',
          title: 'Pharmacy',
          role: admin ? 'ADMIN' : 'EMPLOYEE',
          organizationRoleId: admin ? ownerRole.id : safetyRole.id,
          permissionOverrides: {
            create: overrides.map(({ capability }) => ({
              capability,
              effect: 'ALLOW' as const,
              reason: 'RC3 test grant',
            })),
          },
        },
      });
    // The owner: role ADMIN with all-capability access. Safety is an exact-grant action, so the
    // owner holds it by name as well.
    await person(ids.owner, [{ capability: '*' }, { capability: 'pharmacy:safety' }], true);
    await person(ids.safetyA, []);
    await person(ids.safetyB, []);
    await person(ids.nobody, []);
    // A holder of the exact personal all-branches grant, with the safety permission, never assigned.
    await person(ids.holder, [{ capability: 'pharmacy:all-branches' }]);
    // A role ADMIN with no organisation role, not assigned anywhere, who holds only the safety
    // permission by name. The owner rule does not make this person an owner.
    await db.user.create({
      data: {
        id: ids.legacyAdmin,
        name: `Person ${ids.legacyAdmin}`,
        email: `${ids.legacyAdmin}@example.test`,
        department: 'LEADERSHIP',
        title: 'Pharmacy',
        role: 'ADMIN',
        permissionOverrides: {
          create: [
            { capability: 'pharmacy:safety', effect: 'ALLOW' as const, reason: 'RC3 test grant' },
          ],
        },
      },
    });
    await db.pharmacyBranchAssignment.createMany({
      data: [
        { userId: ids.safetyA, branchId: ids.branchA },
        { userId: ids.safetyB, branchId: ids.branchB },
      ],
    });
  });
}, 120_000);

afterAll(async () => {
  await disconnect?.();
});

describeIfDatabase('RC3 recalls act for the caller’s own branches', () => {
  it('uses one shared refusal message for acknowledging, in plain words', () => {
    expect(refusals.RECALL_ACKNOWLEDGE_REFUSAL).toMatch(/^You can only acknowledge a recall/);
    expect(refusals.RECALL_ALL_BRANCHES_REFUSAL).toMatch(/^This recall reaches branches/);
  });

  describe('acknowledgeRecall', () => {
    it('refuses a safety holder for a branch they are not assigned to, and writes nothing', async () => {
      const seeded = await seed('ack', [
        { branchId: ids.branchA, units: 10 },
        { branchId: ids.branchB, units: 10 },
      ]);
      const notice = await raise(seeded);
      for (const [person, branchId] of [
        [safetyA, ids.branchB],
        [safetyB, ids.branchA],
        [nobody, ids.branchA],
        [nobody, ids.branchB],
      ] as const) {
        expect(
          await outcome(person, (api) =>
            api.acknowledgeRecall({ branchId, recallNoticeId: notice.id })
          )
        ).toEqual({ code: 'FORBIDDEN', message: refusals.RECALL_ACKNOWLEDGE_REFUSAL });
      }
      expect(await acknowledgements(notice.id)).toEqual([]);
    });

    it('lets a person acknowledge their own branch, and the owner or an all-branches holder any branch', async () => {
      const seeded = await seed('ack-ok', [
        { branchId: ids.branchA, units: 10 },
        { branchId: ids.branchB, units: 10 },
      ]);
      const notice = await raise(seeded);
      const ack = (person: Person, branchId: string) =>
        outcome(person, (api) => api.acknowledgeRecall({ branchId, recallNoticeId: notice.id }));
      expect(await ack(safetyA, ids.branchA)).toEqual({ resolved: true });
      // the owner works at every branch, assigned or not
      expect(await ack(owner, ids.branchB)).toEqual({ resolved: true });
      expect((await acknowledgements(notice.id)).sort()).toEqual([ids.branchA, ids.branchB].sort());
      // and so does the holder of the exact grant
      const second = await raise(await seed('ack-holder', [{ branchId: ids.branchB, units: 5 }]));
      expect(
        await outcome(holder, (api) =>
          api.acknowledgeRecall({ branchId: ids.branchB, recallNoticeId: second.id })
        )
      ).toEqual({ resolved: true });
    });
  });

  describe('a role ADMIN who is not the owner', () => {
    it('reaches no unassigned branch on any recall path', async () => {
      const seeded = await seed('legacy-admin', [
        { branchId: ids.branchA, units: 10 },
        { branchId: ids.branchB, units: 10 },
      ]);
      const notice = await raise(seeded);
      expect(
        await outcome(legacyAdmin, (api) =>
          api.acknowledgeRecall({ branchId: ids.branchA, recallNoticeId: notice.id })
        )
      ).toEqual({ code: 'FORBIDDEN', message: refusals.RECALL_ACKNOWLEDGE_REFUSAL });
      expect(await acknowledgements(notice.id)).toEqual([]);
      expect(
        await outcome(legacyAdmin, (api) => api.closeRecall({ recallNoticeId: notice.id }))
      ).toEqual({ code: 'FORBIDDEN', message: refusals.RECALL_ALL_BRANCHES_REFUSAL });
      expect((await noticeState(notice.id)).status).toBe('OPEN');
    });
  });

  describe('acknowledgeRecall state refusals', () => {
    it('says in plain words why an acknowledgement is refused for state, and names no other branch', async () => {
      const seeded = await seed('ack-state', [{ branchId: ids.branchA, units: 10 }]);
      const notice = await raise(seeded);
      const nothing = await outcome(owner, (api) =>
        api.acknowledgeRecall({ branchId: ids.branchB, recallNoticeId: notice.id })
      );
      expect(nothing).toEqual({
        code: 'BAD_REQUEST',
        message: staleRefusals.RECALL_NOTHING_HERE_REFUSAL,
      });
      await act(owner, (api) =>
        api.acknowledgeRecall({ branchId: ids.branchA, recallNoticeId: notice.id })
      );
      expect(
        await outcome(owner, (api) =>
          api.acknowledgeRecall({ branchId: ids.branchA, recallNoticeId: notice.id })
        )
      ).toEqual({
        code: 'BAD_REQUEST',
        message: staleRefusals.RECALL_ALREADY_ACKNOWLEDGED_REFUSAL,
      });
      expect(await acknowledgements(notice.id)).toHaveLength(1);
    });
  });

  describe('closeRecall', () => {
    it('needs reach over every branch the recall touches, and never closes by itself', async () => {
      const seeded = await seed('close', [
        { branchId: ids.branchA, units: 10 },
        { branchId: ids.branchB, units: 10 },
      ]);
      const notice = await raise(seeded);
      await act(owner, (api) =>
        api.acknowledgeRecall({ branchId: ids.branchA, recallNoticeId: notice.id })
      );
      await act(owner, (api) =>
        api.acknowledgeRecall({ branchId: ids.branchB, recallNoticeId: notice.id })
      );
      // every branch has acknowledged, and the recall is still open
      expect((await noticeState(notice.id)).status).toBe('OPEN');
      for (const person of [safetyA, safetyB, nobody]) {
        expect(
          await outcome(person, (api) => api.closeRecall({ recallNoticeId: notice.id }))
        ).toEqual({ code: 'FORBIDDEN', message: refusals.RECALL_ALL_BRANCHES_REFUSAL });
      }
      expect((await noticeState(notice.id)).status).toBe('OPEN');
      expect(await outcome(owner, (api) => api.closeRecall({ recallNoticeId: notice.id }))).toEqual(
        { resolved: true }
      );
      expect((await noticeState(notice.id)).status).toBe('CLOSED');
    });

    it('lets someone who works at the only branch the recall touches close it', async () => {
      const seeded = await seed('close-own', [{ branchId: ids.branchA, units: 10 }]);
      const notice = await raise(seeded);
      await act(safetyA, (api) =>
        api.acknowledgeRecall({ branchId: ids.branchA, recallNoticeId: notice.id })
      );
      expect(
        await outcome(safetyB, (api) => api.closeRecall({ recallNoticeId: notice.id }))
      ).toEqual({ code: 'FORBIDDEN', message: refusals.RECALL_ALL_BRANCHES_REFUSAL });
      expect(
        await outcome(safetyA, (api) => api.closeRecall({ recallNoticeId: notice.id }))
      ).toEqual({ resolved: true });
    });

    it('lets a holder of the all-branches grant close a recall that touches every branch', async () => {
      const seeded = await seed('close-holder', [
        { branchId: ids.branchA, units: 10 },
        { branchId: ids.branchB, units: 10 },
      ]);
      const notice = await raise(seeded);
      for (const branchId of [ids.branchA, ids.branchB])
        await act(holder, (api) => api.acknowledgeRecall({ branchId, recallNoticeId: notice.id }));
      expect(
        await outcome(holder, (api) => api.closeRecall({ recallNoticeId: notice.id }))
      ).toEqual({ resolved: true });
    });
  });

  describe('closing never deadlocks', () => {
    it('the owner acknowledges for a branch nobody is assigned to, then closes', async () => {
      // Branch C has no one assigned: no safety holder there can ever acknowledge.
      const seeded = await seed('orphan', [
        { branchId: ids.branchA, units: 10 },
        { branchId: ids.branchC, units: 10 },
      ]);
      const notice = await raise(seeded);
      await act(safetyA, (api) =>
        api.acknowledgeRecall({ branchId: ids.branchA, recallNoticeId: notice.id })
      );
      // closing waits for branch C (an active branch holding the stock)
      expect(
        await outcome(owner, (api) => api.closeRecall({ recallNoticeId: notice.id }))
      ).toMatchObject({ code: 'BAD_REQUEST' });
      expect(
        await outcome(safetyA, (api) =>
          api.acknowledgeRecall({ branchId: ids.branchC, recallNoticeId: notice.id })
        )
      ).toEqual({ code: 'FORBIDDEN', message: refusals.RECALL_ACKNOWLEDGE_REFUSAL });
      // the owner can always acknowledge for any branch, so the recall can be closed
      await act(owner, (api) =>
        api.acknowledgeRecall({ branchId: ids.branchC, recallNoticeId: notice.id })
      );
      expect(await outcome(owner, (api) => api.closeRecall({ recallNoticeId: notice.id }))).toEqual(
        { resolved: true }
      );
    });

    it('an inactive branch holding stock does not block closing', async () => {
      const seeded = await seed('inactive', [
        { branchId: ids.branchA, units: 10 },
        { branchId: ids.branchC, units: 10 },
      ]);
      const notice = await raise(seeded);
      await act(safetyA, (api) =>
        api.acknowledgeRecall({ branchId: ids.branchA, recallNoticeId: notice.id })
      );
      await withTenantDb(ORG, (db) =>
        db.pharmacyBranch.updateMany({
          where: { organizationId: ORG, id: ids.branchC },
          data: { active: false },
        })
      );
      try {
        // nobody can acknowledge for it now, and nobody has to: the person who works at the
        // only active branch the recall touches can close it
        expect(
          await outcome(owner, (api) =>
            api.acknowledgeRecall({ branchId: ids.branchC, recallNoticeId: notice.id })
          )
        ).toMatchObject({ code: 'BAD_REQUEST' });
        expect(
          await outcome(safetyA, (api) => api.closeRecall({ recallNoticeId: notice.id }))
        ).toEqual({ resolved: true });
      } finally {
        await withTenantDb(ORG, (db) =>
          db.pharmacyBranch.updateMany({
            where: { organizationId: ORG, id: ids.branchC },
            data: { active: true },
          })
        );
      }
    });
  });

  describe('recallNoticeBranchIdsFor', () => {
    it('answers every notice in one go, the same as one at a time, leaving out inactive branches', async () => {
      const first = await seed('batched-a', [
        { branchId: ids.branchA, units: 10 },
        { branchId: ids.branchC, units: 10 },
      ]);
      const second = await seed('batched-b', [{ branchId: ids.branchB, units: 10 }]);
      const one = await raise(first);
      const two = await raise(second);
      await withTenantDb(ORG, (db) =>
        db.pharmacyBranch.updateMany({
          where: { organizationId: ORG, id: ids.branchC },
          data: { active: false },
        })
      );
      try {
        await withTenantDb(ORG, async (db) => {
          const notices = [one, two].map((notice) => ({
            id: notice.id,
            batchId: notice.batchId ?? null,
            medicineId: notice.medicineId ?? null,
          }));
          const batched = await refusals.recallNoticeBranchIdsFor(db, ORG, notices);
          expect([...(batched.get(one.id) ?? [])]).toEqual([ids.branchA]);
          expect([...(batched.get(two.id) ?? [])]).toEqual([ids.branchB]);
          for (const notice of notices)
            expect(await refusals.recallNoticeBranchIds(db, ORG, notice)).toEqual(
              batched.get(notice.id)
            );
        });
      } finally {
        await withTenantDb(ORG, (db) =>
          db.pharmacyBranch.updateMany({
            where: { organizationId: ORG, id: ids.branchC },
            data: { active: true },
          })
        );
      }
    });
  });

  describe('recallNoticeBranchIdsFor: fixed expectations', () => {
    type Target = { batchId?: string | null; medicineId?: string | null };

    /** A notice written straight to the table, so the expected branches come from the seed alone. */
    const notice = (target: Target) =>
      withTenantDb(ORG, (db) =>
        db.pharmacyRecallNotice.create({
          data: {
            organizationId: ORG,
            batchId: target.batchId ?? null,
            medicineId: target.medicineId ?? null,
            reference: tag('fixed'),
            reason: 'Fixed expectation',
            createdById: ids.owner,
          },
          select: { id: true, batchId: true, medicineId: true },
        })
      );

    /** A quarantine action by this notice at this branch, reversed or not. */
    const quarantined = (
      recallNoticeId: string,
      seeded: Seed,
      branchId: string,
      state: { reversed: boolean } = { reversed: false }
    ) =>
      withTenantDb(ORG, async (db) => {
        const ingest = await db.pharmacyDrapIngest.create({
          data: {
            organizationId: ORG,
            sourceReference: tag('fixed-source'),
            adapter: 'MANUAL',
            kind: 'RECALL',
            payloadHash: tag('fixed-payload'),
            matchStatus: 'MATCHED',
            matchDetails: {},
            recallNoticeId,
            reviewStatus: 'CONFIRMED',
            reviewedById: ids.owner,
            reviewedAt: new Date(),
            ingestedById: ids.owner,
          },
          select: { id: true },
        });
        // The action points at real ledger rows; the receipt movement stands in for both legs.
        const movement = await db.pharmacyStockMovement.findFirstOrThrow({
          where: { organizationId: ORG, inventoryLotId: seeded.lots.get(branchId)!.lotId },
          orderBy: { createdAt: 'asc' },
          select: { id: true },
        });
        await db.pharmacyRecallQuarantineAction.create({
          data: {
            organizationId: ORG,
            ingestId: ingest.id,
            recallNoticeId,
            branchId,
            inventoryLotId: seeded.lots.get(branchId)!.lotId,
            stockLocationId: seeded.lots.get(branchId)!.locationId,
            quantityUnits: 1,
            removedMovementId: movement.id,
            heldMovementId: movement.id,
            ...(state.reversed
              ? { reversedById: ids.owner, reversedAt: new Date(), reversalReason: 'Reversed' }
              : {}),
          },
        });
      });

    const reach = (recall: { id: string; batchId: string | null; medicineId: string | null }) =>
      withTenantDb(ORG, async (db) =>
        [
          ...((await refusals.recallNoticeBranchIdsFor(db, ORG, [recall])).get(recall.id) ?? []),
        ].sort()
      );

    /** The branch still has the lot, but nothing on hand: it counts only through a quarantine action. */
    const emptied = (seeded: Seed, branchId: string) =>
      withTenantDb(ORG, async (db) => {
        const movements = await db.pharmacyStockMovement.findMany({
          where: {
            organizationId: ORG,
            branchId,
            inventoryLotId: seeded.lots.get(branchId)!.lotId,
          },
          select: { id: true },
        });
        await ledger.reverseMovements(
          db,
          { organizationId: ORG, branchId, actorId: ids.owner },
          {
            movementIds: movements.map((m) => m.id),
            reason: 'Test: nothing on hand',
            at: new Date(),
          }
        );
      });

    const setActive = (branchId: string, active: boolean) =>
      withTenantDb(ORG, (db) =>
        db.pharmacyBranch.updateMany({
          where: { organizationId: ORG, id: branchId },
          data: { active },
        })
      );

    it('a medicine-scoped recall reaches every branch holding that medicine, and no other medicine', async () => {
      const recalled = await seed('fx-medicine', [
        { branchId: ids.branchA, units: 5 },
        { branchId: ids.branchB, units: 5 },
      ]);
      await seed('fx-other-medicine', [{ branchId: ids.branchC, units: 5 }]);
      const recall = await notice({ medicineId: recalled.medicineId });
      expect(await reach(recall)).toEqual([ids.branchA, ids.branchB].sort());
    });

    it('a batch recall also reaches untracked stock of its medicine, and not tracked stock of other batches', async () => {
      const seeded = await seed('fx-untracked', [
        { branchId: ids.branchA, units: 5 },
        { branchId: ids.branchB, units: 5 },
      ]);
      // Branch A's stock carries no batch number (untracked); branch B's is an ordinary lot of
      // another batch. The recalled batch has no stock anywhere.
      await withTenantDb(ORG, (db) =>
        db.pharmacyInventoryLot.update({
          where: {
            organizationId_id: { organizationId: ORG, id: seeded.lots.get(ids.branchA)!.lotId },
          },
          data: { untracked: true, receivedExpiresAt: null, receivedExpiryPrecision: null },
        })
      );
      const recalledBatch = await withTenantDb(ORG, (db) =>
        db.pharmacyManufacturingBatch.create({
          data: {
            organizationId: ORG,
            medicineId: seeded.medicineId,
            batchNumber: `B-${tag('fx-empty')}`,
            expiresAt: new Date(Date.now() + 90 * 86_400_000),
            expiryPrecision: 'DAY',
          },
        })
      );
      const recall = await notice({ batchId: recalledBatch.id });
      expect(await reach(recall)).toEqual([ids.branchA]);
    });

    it('a branch with no stock is reached through a quarantine action that is not reversed', async () => {
      const seeded = await seed('fx-quarantine', [
        { branchId: ids.branchA, units: 5 },
        { branchId: ids.branchB, units: 5 },
      ]);
      await emptied(seeded, ids.branchB);
      const recall = await notice({ medicineId: seeded.medicineId });
      expect(await reach(recall)).toEqual([ids.branchA]);
      await quarantined(recall.id, seeded, ids.branchB);
      expect(await reach(recall)).toEqual([ids.branchA, ids.branchB].sort());
    });

    it('a reversed quarantine action does not reach its branch', async () => {
      const seeded = await seed('fx-reversed', [
        { branchId: ids.branchA, units: 5 },
        { branchId: ids.branchB, units: 5 },
      ]);
      await emptied(seeded, ids.branchB);
      const recall = await notice({ medicineId: seeded.medicineId });
      await quarantined(recall.id, seeded, ids.branchB, { reversed: true });
      expect(await reach(recall)).toEqual([ids.branchA]);
    });

    it('an inactive branch is left out, whether it holds stock or only a quarantine action', async () => {
      const seeded = await seed('fx-inactive', [
        { branchId: ids.branchA, units: 5 },
        { branchId: ids.branchB, units: 5 },
        { branchId: ids.branchC, units: 5 },
      ]);
      await emptied(seeded, ids.branchC);
      const recall = await notice({ medicineId: seeded.medicineId });
      await quarantined(recall.id, seeded, ids.branchC);
      expect(await reach(recall)).toEqual([ids.branchA, ids.branchB, ids.branchC].sort());
      await setActive(ids.branchB, false);
      await setActive(ids.branchC, false);
      try {
        expect(await reach(recall)).toEqual([ids.branchA]);
      } finally {
        await setActive(ids.branchB, true);
        await setActive(ids.branchC, true);
      }
    });

    it('another organisation’s branch and stock are never reached', async () => {
      const other = `org_rc5_other_${suffix}`;
      const foreignBranch = `br_rc5_foreign_${suffix}`;
      await withPlatformDb((tx) =>
        tx.$executeRawUnsafe(
          `INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
           VALUES ($1, $1, 'Other', 'Other', 'PHARMACY', 'ACTIVE', 'SHARED', now(), now())`,
          other
        )
      );
      // the other organisation holds stock of its own medicine at its own branch
      const foreign = await withTenantDb(other, async (db) => {
        await db.pharmacyBranch.create({
          data: {
            id: foreignBranch,
            code: 'X',
            name: 'Foreign branch',
            addressLine: '1 Road',
            city: 'Lahore',
            provinceCode: 'PB',
          },
        });
        const medicine = await db.medicine.create({
          data: {
            organizationId: other,
            productName: `Foreign ${suffix}`,
            productFamily: 'PHARMACEUTICAL',
            drapRegistrationNumber: `DRAP-FOREIGN-${suffix}`,
            presentations: { create: { organizationId: other, presentation: 'Tablet' } },
          },
          include: { presentations: true },
        });
        const packLevel = await db.packLevel.create({
          data: {
            organizationId: other,
            presentationId: medicine.presentations[0]!.id,
            versionGroupId: `strip-foreign-${suffix}`,
            version: 1,
            level: 'STRIP',
            unitsPerParent: 1,
            effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
          },
        });
        const expiresAt = new Date(Date.now() + 90 * 86_400_000);
        const batch = await db.pharmacyManufacturingBatch.create({
          data: {
            organizationId: other,
            medicineId: medicine.id,
            batchNumber: `B-FOREIGN-${suffix}`,
            expiresAt,
            expiryPrecision: 'DAY',
          },
        });
        const location = await db.pharmacyStockLocation.create({
          data: {
            organizationId: other,
            branchId: foreignBranch,
            code: 'S-FOREIGN',
            name: 'Shelf',
            kind: 'STORE',
          },
        });
        await ledger.receiveLot(
          db,
          { organizationId: other, branchId: foreignBranch, actorId: ids.owner },
          {
            manufacturingBatchId: batch.id,
            packLevelId: packLevel.id,
            stockLocationId: location.id,
            unitsPerPack: 1,
            supplierName: 'Distributor Ltd',
            supplierInvoiceRef: `INV-FOREIGN-${suffix}`,
            unitCostMinor: 1200,
            printedMrpMinor: 2000,
            receivedExpiresAt: expiresAt,
            receivedExpiryPrecision: 'DAY',
            quantityUnits: 5,
            idempotencyKey: `receipt-foreign-${suffix}`,
            receivedAt: new Date('2026-02-01T00:00:00.000Z'),
          }
        );
        return { medicineId: medicine.id, batchId: batch.id };
      });
      // sanity: from inside the other organisation the stock is there
      await withTenantDb(other, async (db) => {
        expect([
          ...((
            await refusals.recallNoticeBranchIdsFor(db, other, [
              { id: 'n', medicineId: foreign.medicineId, batchId: null },
            ])
          ).get('n') ?? []),
        ]).toEqual([foreignBranch]);
      });
      // from this organisation, neither the foreign medicine nor the foreign batch reaches it
      expect(await reach({ id: 'n1', medicineId: foreign.medicineId, batchId: null })).toEqual([]);
      expect(await reach({ id: 'n2', medicineId: null, batchId: foreign.batchId })).toEqual([]);
      const seeded = await seed('fx-foreign', [{ branchId: ids.branchA, units: 5 }]);
      const recall = await notice({ medicineId: seeded.medicineId });
      expect(await reach(recall)).toEqual([ids.branchA]);
    });
  });

  describe('createRecall and setBatchState', () => {
    it('refuse a person who does not reach every branch holding the stock', async () => {
      const seeded = await seed('raise', [
        { branchId: ids.branchA, units: 10 },
        { branchId: ids.branchB, units: 10 },
      ]);
      expect(
        await outcome(safetyA, (api) =>
          api.createRecall({
            medicineId: seeded.medicineId,
            reference: tag('r'),
            reason: 'Contamination',
          })
        )
      ).toEqual({ code: 'FORBIDDEN', message: refusals.RECALL_ALL_BRANCHES_REFUSAL });
      expect(
        await outcome(safetyA, (api) =>
          api.setBatchState({
            manufacturingBatchId: seeded.batchId,
            state: 'RECALLED',
            reason: 'Contamination',
          })
        )
      ).toEqual({ code: 'FORBIDDEN', message: refusals.RECALL_ALL_BRANCHES_REFUSAL });
      const batch = await withTenantDb(ORG, (db) =>
        db.pharmacyManufacturingBatch.findFirstOrThrow({
          where: { organizationId: ORG, id: seeded.batchId },
          select: { state: true },
        })
      );
      expect(batch.state).toBe('ACTIVE');
      // the same person may recall a batch held only at their own branch
      const own = await seed('raise-own', [{ branchId: ids.branchA, units: 10 }]);
      expect(
        await outcome(safetyA, (api) =>
          api.createRecall({ batchId: own.batchId, reference: tag('r'), reason: 'Mislabelled' })
        )
      ).toEqual({ resolved: true });
    });
  });

  describe('DRAP recall drafts', () => {
    it('confirm refuses a person who does not reach every branch, and quarantines nothing', async () => {
      const seeded = await seed('confirm', [
        { branchId: ids.branchA, units: 10 },
        { branchId: ids.branchB, units: 10 },
      ]);
      const ingestId = await draft(seeded);
      expect(await outcome(safetyA, (api) => api.confirmDrapRecall({ ingestId }))).toEqual({
        code: 'FORBIDDEN',
        message: refusals.RECALL_ALL_BRANCHES_REFUSAL,
      });
      expect(await unitsAt(seeded.lots.get(ids.branchB)!, 'AVAILABLE')).toBe(10);
      expect(await unitsAt(seeded.lots.get(ids.branchB)!, 'QUARANTINE')).toBe(0);
      expect(await outcome(owner, (api) => api.confirmDrapRecall({ ingestId }))).toEqual({
        resolved: true,
      });
      expect(await unitsAt(seeded.lots.get(ids.branchB)!, 'QUARANTINE')).toBe(10);
    });

    it('confirm and dismiss are open to someone who works at the only branch the alert touches', async () => {
      const seeded = await seed('confirm-own', [{ branchId: ids.branchA, units: 10 }]);
      const confirmId = await draft(seeded);
      expect(
        await outcome(safetyB, (api) => api.confirmDrapRecall({ ingestId: confirmId }))
      ).toEqual({ code: 'FORBIDDEN', message: refusals.RECALL_ALL_BRANCHES_REFUSAL });
      expect(
        await outcome(safetyA, (api) => api.confirmDrapRecall({ ingestId: confirmId }))
      ).toEqual({ resolved: true });
      const other = await seed('dismiss-own', [{ branchId: ids.branchA, units: 10 }]);
      const dismissId = await draft(other);
      expect(
        await outcome(safetyB, (api) =>
          api.dismissDrapRecall({ ingestId: dismissId, reason: 'Not ours' })
        )
      ).toEqual({ code: 'FORBIDDEN', message: refusals.RECALL_ALL_BRANCHES_REFUSAL });
      expect(
        await outcome(safetyA, (api) =>
          api.dismissDrapRecall({ ingestId: dismissId, reason: 'Not ours' })
        )
      ).toEqual({ resolved: true });
    });

    it('dismiss refuses a person who does not reach every branch the alert touches', async () => {
      const seeded = await seed('dismiss', [
        { branchId: ids.branchA, units: 10 },
        { branchId: ids.branchB, units: 10 },
      ]);
      const ingestId = await draft(seeded);
      expect(
        await outcome(safetyA, (api) => api.dismissDrapRecall({ ingestId, reason: 'Not ours' }))
      ).toEqual({ code: 'FORBIDDEN', message: refusals.RECALL_ALL_BRANCHES_REFUSAL });
      const row = await withTenantDb(ORG, (db) =>
        db.pharmacyDrapIngest.findFirstOrThrow({
          where: { organizationId: ORG, id: ingestId },
          select: { reviewStatus: true },
        })
      );
      expect(row.reviewStatus).toBe('PENDING_REVIEW');
      expect(
        await outcome(owner, (api) => api.dismissDrapRecall({ ingestId, reason: 'Not ours' }))
      ).toEqual({ resolved: true });
    });

    it('reverse refuses a person who does not reach every branch the recall quarantined', async () => {
      const seeded = await seed('reverse', [
        { branchId: ids.branchA, units: 10 },
        { branchId: ids.branchB, units: 10 },
      ]);
      const ingestId = await draft(seeded);
      await act(owner, (api) => api.confirmDrapRecall({ ingestId }));
      const ingest = await withTenantDb(ORG, (db) =>
        db.pharmacyDrapIngest.findFirstOrThrow({
          where: { organizationId: ORG, id: ingestId },
          select: { recallNoticeId: true },
        })
      );
      const recallNoticeId = ingest.recallNoticeId!;
      expect(
        await outcome(safetyA, (api) =>
          api.reverseDrapRecall({ recallNoticeId, reason: 'Wrong product' })
        )
      ).toEqual({ code: 'FORBIDDEN', message: refusals.RECALL_ALL_BRANCHES_REFUSAL });
      expect((await noticeState(recallNoticeId)).status).toBe('OPEN');
      expect(await unitsAt(seeded.lots.get(ids.branchB)!, 'QUARANTINE')).toBe(10);
      expect(
        await outcome(owner, (api) =>
          api.reverseDrapRecall({ recallNoticeId, reason: 'Wrong product' })
        )
      ).toEqual({ resolved: true });
      expect(await unitsAt(seeded.lots.get(ids.branchB)!, 'AVAILABLE')).toBe(10);
    });
  });

  describe('recall reads', () => {
    it('the action list shows only the caller’s branches, the owner every branch, a stranger nothing', async () => {
      const seeded = await seed('actions', [
        { branchId: ids.branchA, units: 10 },
        { branchId: ids.branchB, units: 10 },
      ]);
      const ingestId = await draft(seeded);
      await act(owner, (api) => api.confirmDrapRecall({ ingestId }));
      const { recallNoticeId } = await withTenantDb(ORG, (db) =>
        db.pharmacyDrapIngest.findFirstOrThrow({
          where: { organizationId: ORG, id: ingestId },
          select: { recallNoticeId: true },
        })
      );
      const branches = async (person: Person) =>
        (await act(person, (api) => api.drapRecallActions({ recallNoticeId: recallNoticeId! })))
          .map((row) => row.branchId)
          .sort();
      expect(await branches(safetyA)).toEqual([ids.branchA]);
      expect(await branches(safetyB)).toEqual([ids.branchB]);
      expect(await branches(nobody)).toEqual([]);
      expect(await branches(owner)).toEqual([ids.branchA, ids.branchB].sort());
    });

    it('the review queue counts only the units at the caller’s branches', async () => {
      const seeded = await seed('queue', [
        { branchId: ids.branchA, units: 7 },
        { branchId: ids.branchB, units: 5 },
      ]);
      const ingestId = await draft(seeded);
      const units = async (person: Person) => {
        const queue = await act(person, (api) => api.drapRecallQueue());
        const row = queue.pending.find((item) => item.id === ingestId)!;
        return row.batches.reduce((sum, batch) => sum + batch.availableUnits, 0);
      };
      expect(await units(safetyA)).toBe(7);
      expect(await units(safetyB)).toBe(5);
      expect(await units(nobody)).toBe(0);
      expect(await units(owner)).toBe(12);
    });
  });
});
