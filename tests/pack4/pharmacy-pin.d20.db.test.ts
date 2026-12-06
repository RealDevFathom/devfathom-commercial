// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { hash } from 'bcryptjs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Prisma } from '@/generated/prisma/client';
import * as ownPin from '@/lib/pharmacy/own-pin';
import * as lifecycle from '@/lib/restaurant/credential-lifecycle';
import { createTenantDb, withTenantDb, type ScopedDb } from '@/lib/tenancy/scoped-db';
import { pharmacyPinRouter } from '@/server/routers/pharmacy-pin';
import { router, type TRPCContext } from '@/server/trpc';
import { assertDisposableRlsDatabase } from '../disposable-rls-database';

// Request audit logs are retention-locked. Keep the real authorization middleware and
// credential store, and omit only the request log sink so every fixture can be removed.
vi.mock('@/server/audit', async (original) => ({
  ...(await original<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

const app = router({ pharmacyPin: pharmacyPinRouter });
const url = process.env.TEST_DATABASE_URL;
const password = 'D20 synthetic fixture passphrase';
const save = { currentPassword: password, pin: '583917', confirmPin: '583917' };
const missing = { code: 'NOT_FOUND', message: 'Staff member not found.' };
const scopeStop = new Error('D20 stopped at the protected data boundary');
const managementRefusal = {
  code: 'FORBIDDEN',
  message: 'Only the owner or a manager who manages staff can reset a PIN.',
};

type Member = 'manager' | 'worker' | 'self';
const user = (org: string, member: Member) => `${org}_${member}`;
const reset = (userId: string) => ({ userId, currentPassword: password });

function caller(
  org: string,
  member: Member,
  options: { db?: ScopedDb; support?: boolean; anonymous?: boolean } = {}
) {
  const id = user(org, member);
  const ctx: TRPCContext = {
    db: options.db ?? createTenantDb(org, id),
    organization: {
      id: org,
      slug: org,
      legalName: org,
      displayName: org,
      vertical: 'PHARMACY',
      status: 'ACTIVE',
      deploymentMode: 'SHARED',
      timezone: 'UTC',
      locale: 'en',
      currency: 'PKR',
      seatLimit: 8,
      isDemo: false,
    },
    entitlements: {
      organizationId: org,
      vertical: 'PHARMACY',
      enabledModules: ['pharmacy-core'],
      seatLimit: 8,
      activeSeats: 3,
      modules: [],
      limits: {},
    },
    session: options.anonymous
      ? null
      : {
          expires: '2099-01-01T00:00:00Z',
          user: {
            id,
            organizationId: org,
            organizationSlug: org,
            organizationStatus: 'ACTIVE',
            name: id,
            email: `${id}@example.invalid`,
            department: 'Pharmacy',
            title: 'D20',
            role: 'EMPLOYEE',
            status: 'ACTIVE',
          },
        },
    support: options.support
      ? {
          organizationId: org,
          supportSessionId: `${org}_session`,
          platformUserId: `${org}_support`,
          tenantUserId: id,
          tenantUserRole: 'EMPLOYEE',
          expiresAt: new Date('2099-01-01'),
          reason: 'D20 support fixture',
        }
      : null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  };
  return app.createCaller(ctx).pharmacyPin;
}

async function seed(org: string, passwordHash: string, pinHash: string) {
  await withTenantDb(org, async (db) => {
    await db.organization.create({
      data: {
        id: org,
        slug: org,
        legalName: org,
        displayName: org,
        vertical: 'PHARMACY',
      },
    });
    await db.organizationDepartment.create({ data: { key: 'Pharmacy', name: 'Pharmacy' } });
    for (const code of ['MAIN', 'SECOND']) {
      await db.pharmacyBranch.create({
        data: {
          id: `${org}_${code}`,
          code,
          name: code,
          addressLine: 'Fixture street',
          city: 'Fixture city',
          provinceCode: 'PB',
        },
      });
    }
    for (const member of ['manager', 'worker', 'self'] as const) {
      const id = user(org, member);
      await db.user.create({
        data: {
          id,
          name: id,
          email: `${id}@example.invalid`,
          department: 'Pharmacy',
          title: 'D20',
          password: passwordHash,
          status: 'ACTIVE',
          role: 'EMPLOYEE',
        },
      });
      await db.pharmacyBranchAssignment.create({ data: { userId: id, branchId: `${org}_MAIN` } });
    }
    await db.userPermissionOverride.create({
      data: {
        userId: user(org, 'manager'),
        capability: 'staff:manage',
        effect: 'ALLOW',
        reason: 'D20 fixture',
      },
    });
    const profile = await db.restaurantStaffProfile.create({
      data: {
        displayName: 'D20 staff',
        userId: user(org, 'worker'),
      },
    });
    await db.restaurantOperatorCredential.create({
      data: {
        staffProfileId: profile.id,
        type: 'PIN',
        credentialHash: pinHash,
      },
    });
  });
}

async function moveWorkerToSecondBranch(org: string) {
  await withTenantDb(org, async (db) => {
    const moved = await db.pharmacyBranchAssignment.updateMany({
      where: { userId: user(org, 'worker'), branchId: `${org}_MAIN`, active: true },
      data: { branchId: `${org}_SECOND` },
    });
    expect(moved.count).toBe(1);
  });
}

// Observe state as the fixture's own tenant. Include revoked rows, hashes, timestamps
// and strike counts so an in-place rotation or a second revocation cannot look like a no-op.
const pinRows = (org: string, member?: Member) =>
  withTenantDb(org, (db) =>
    db.restaurantStaffProfile.findMany({
      where: member ? { userId: user(org, member) } : {},
      include: { credentials: { orderBy: { id: 'asc' } } },
      orderBy: { id: 'asc' },
    })
  );

function refusal(error: unknown) {
  if (!(error instanceof TRPCError)) throw error;
  return { code: error.code, message: error.message };
}

describe.skipIf(!url)('D20 pharmacy PIN boundaries under PostgreSQL RLS', () => {
  let a: string;
  let b: string;
  let passwordHash: string;
  let pinHash: string;
  let seeded: string[] = [];

  beforeAll(async () => {
    assertDisposableRlsDatabase(url!);
    vi.stubEnv('DATABASE_URL', url!);
    const db = createTenantDb('d20_role_check');
    const posture = await db.$queryRaw`
      SELECT current_setting('server_version_num')::int / 10000 AS major,
             runtime.rolsuper OR runtime.rolbypassrls AS "runtimeElevated",
             owner.rolsuper OR owner.rolbypassrls AS "ownerElevated",
             runtime.oid <> owner.oid AS "separateRoles",
             current_setting('app.is_platform_admin') AS platform,
             current_setting('row_security') AS rls
      FROM pg_database d JOIN pg_roles owner ON owner.oid = d.datdba
      JOIN pg_roles runtime ON runtime.rolname = current_user WHERE d.datname = current_database()`;
    expect(posture).toEqual([
      {
        major: 16,
        runtimeElevated: false,
        ownerElevated: false,
        separateRoles: true,
        platform: 'false',
        rls: 'on',
      },
    ]);
    passwordHash = await hash(password, 4);
    pinHash = await hash('496183', 4);
  });
  afterAll(() => vi.unstubAllEnvs());

  beforeEach(async () => {
    const prefix = `d20_${randomUUID()}`;
    a = `${prefix}_a`;
    b = `${prefix}_b`;
    seeded = [];
    for (const org of [a, b]) {
      await seed(org, passwordHash, pinHash);
      seeded.push(org);
    }
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const org of seeded) {
      await withTenantDb(org, async (db) => {
        await db.restaurantOperatorCredential.deleteMany({ where: { organizationId: org } });
        await db.restaurantStaffProfile.deleteMany({ where: { organizationId: org } });
        await db.userPermissionOverride.deleteMany({ where: { organizationId: org } });
        await db.pharmacyBranchAssignment.deleteMany({ where: { organizationId: org } });
        await db.user.deleteMany({ where: { organizationId: org } });
        await db.pharmacyBranch.deleteMany({ where: { organizationId: org } });
        await db.organizationDepartment.deleteMany({ where: { organizationId: org } });
        await db.organization.delete({ where: { id: org } });
      });
    }
  });

  it('status and setMine apply only to the signed-in member, including one without staff:manage', async () => {
    await moveWorkerToSecondBranch(a);
    const foreign = await pinRows(b);
    const otherBranch = await pinRows(a, 'worker');
    expect(foreign[0]?.credentials).toHaveLength(1);
    expect(otherBranch[0]?.credentials).toHaveLength(1);
    const me = caller(a, 'self');
    const state = {
      state: 'NOT_SET',
      locked: false,
      lockedUntil: null,
      supportSession: false,
      canResetOthers: false,
    };
    await expect(me.status()).resolves.toEqual(state);
    await expect(caller(b, 'worker').status()).resolves.toEqual({ ...state, state: 'SET' });
    await expect(caller(a, 'worker').status()).resolves.toEqual({ ...state, state: 'SET' });
    await expect(me.setMine(save)).resolves.toEqual({ action: 'created', state: 'SET' });
    await expect(me.status()).resolves.toEqual({ ...state, state: 'SET' });
    const mine = await pinRows(a, 'self');
    expect(mine).toHaveLength(1);
    expect(mine[0]?.credentials).toHaveLength(1);
    expect(await pinRows(a, 'worker')).toEqual(otherBranch);
    expect(await pinRows(b)).toEqual(foreign);
  });

  it('status and setMine require a signed-in session', async () => {
    const before = await pinRows(a);
    const guest = caller(a, 'self', { anonymous: true });
    await expect(guest.status()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(guest.setMine(save)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(await pinRows(a)).toEqual(before);
  });

  it('members returns exactly the managing caller’s local roster and PIN flags', async () => {
    const foreign = await pinRows(a);
    const roster = await caller(b, 'manager').members();
    expect(roster).toEqual(
      (['self', 'worker'] as const).map((member) => ({
        id: user(b, member),
        name: user(b, member),
        hasPin: member === 'worker',
        canReset: true,
      }))
    );
    expect(await pinRows(a)).toEqual(foreign);
  });

  it('resetForMember gives identical refusals for a foreign member and an absent member', async () => {
    const before = await Promise.all([pinRows(a), pinRows(b)]);
    for (const target of [user(a, 'worker'), `${a}_absent`]) {
      await expect(caller(b, 'manager').resetForMember(reset(target))).rejects.toMatchObject(
        missing
      );
    }
    expect(await Promise.all([pinRows(a), pinRows(b)])).toEqual(before);
  });

  it('members and resetForMember refuse an assigned employee without staff:manage', async () => {
    const before = await pinRows(a);
    const employee = caller(a, 'self');
    await expect(employee.members()).rejects.toMatchObject(managementRefusal);
    await expect(employee.resetForMember(reset(user(a, 'worker')))).rejects.toMatchObject(
      managementRefusal
    );
    expect(await pinRows(a)).toEqual(before);
  });

  it('both mutations require the current account password even with the staff-management grant', async () => {
    const before = await pinRows(a);
    const manager = caller(a, 'manager');
    const currentPassword = 'D20 different fixture passphrase';
    const denied = { code: 'FORBIDDEN', message: 'Your current password is incorrect.' };
    await expect(manager.setMine({ ...save, currentPassword })).rejects.toMatchObject(denied);
    await expect(
      manager.resetForMember({ userId: user(a, 'worker'), currentPassword })
    ).rejects.toMatchObject(denied);
    expect(await pinRows(a)).toEqual(before);
  });

  it('a support session cannot create its own PIN or revoke an active member PIN', async () => {
    const before = await pinRows(a);
    const support = caller(a, 'manager', { support: true });
    const denied = { code: 'FORBIDDEN', message: 'A support session cannot set or reset a PIN.' };
    await expect(support.setMine(save)).rejects.toMatchObject(denied);
    await expect(support.resetForMember(reset(user(a, 'worker')))).rejects.toMatchObject(denied);
    expect(await pinRows(a)).toEqual(before);
  });

  it('retrying the same authorized reset preserves the first revocation and all other data', async () => {
    const manager = caller(a, 'manager');
    const input = reset(user(a, 'worker'));
    const before = await pinRows(a);
    const foreign = await pinRows(b);
    expect(before[0]?.credentials[0]?.revokedAt).toBeNull();
    await expect(manager.resetForMember(input)).resolves.toEqual({ reset: true });
    const after = await pinRows(a);
    expect(after).toHaveLength(1);
    expect(after[0]?.credentials).toEqual([
      {
        ...before[0]!.credentials[0],
        revokedAt: expect.any(Date),
        updatedAt: expect.any(Date),
      },
    ]);
    await expect(manager.resetForMember(input)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'This person has no PIN to reset.',
    });
    expect(await pinRows(a)).toEqual(after);
    expect(await pinRows(b)).toEqual(foreign);
  });

  // Run the setup and control assertions in hooks. Only the specific outstanding
  // invariant may satisfy it.fails; a fixture, connection or unrelated error fails the suite.
  describe('a caller with an assignment to MAIN only', () => {
    let rosterContained: boolean;

    beforeEach(async () => {
      await moveWorkerToSecondBranch(a);
    });
    describe('members', () => {
      beforeEach(async () => {
        const db = createTenantDb(a, user(a, 'manager'));
        const workerId = user(a, 'worker');
        // Preflight the proposed roster predicate against just the planted ID. Stop before
        // an out-of-scope roster query can fetch a name, PIN state or membership list.
        const safeUser = Object.assign(Object.create(db.user), {
          async findMany(args: Prisma.UserFindManyArgs) {
            if (await db.user.count({ where: { AND: [args.where ?? {}, { id: workerId }] } }))
              throw scopeStop;
            return db.user.findMany(args);
          },
        });
        const scoped = Object.assign(Object.create(db), { user: safeUser }) as ScopedDb;
        try {
          const roster = await caller(a, 'manager', { db: scoped }).members();
          rosterContained = roster.every((row) => row.id === user(a, 'self'));
        } catch (error) {
          if (!(error instanceof TRPCError)) throw error;
          if (error.cause === scopeStop) rosterContained = false;
          else if (error.code === 'FORBIDDEN') rosterContained = true;
          else throw error;
        }
      });
      // The roster predicate selects tenant members without checking the manager's active branches.
      it.fails('refuses or limits the roster to the assigned branch', () => {
        expect(rosterContained).toBe(true);
      });
    });

    describe.each(['manager', 'self'] as const)('resetForMember as %s', (member) => {
      let absentResponse: ReturnType<typeof refusal>;
      let otherBranchResponse: ReturnType<typeof refusal>;
      beforeEach(async () => {
        const before = await pinRows(a);
        const actor = caller(a, member);
        const absent = await actor.resetForMember(reset(`${a}_absent`)).then(() => {
          throw new Error('Expected a refusal for the absent fixture');
        }, refusal);
        expect(['NOT_FOUND', 'FORBIDDEN']).toContain(absent.code);
        absentResponse = absent;
        // Stop before any credential can be revoked or a target-specific denial can be returned.
        vi.spyOn(ownPin, 'resetMemberPin').mockRejectedValue(scopeStop);
        const decide = ownPin.pinResetDenial;
        vi.spyOn(ownPin, 'pinResetDenial').mockImplementation(async (...args) => {
          const denial = await decide(...args);
          if (
            denial === managementRefusal.message &&
            (absent.code !== 'FORBIDDEN' || denial !== absent.message)
          )
            throw scopeStop;
          return denial;
        });
        try {
          await actor.resetForMember(reset(user(a, 'worker')));
          throw new Error('Expected a refusal for the other-branch fixture');
        } catch (error) {
          if (!(error instanceof TRPCError)) throw error;
          if (error.cause !== scopeStop && error.code !== 'NOT_FOUND' && error.code !== 'FORBIDDEN')
            throw error;
          otherBranchResponse = refusal(error);
        }
        expect(await pinRows(a)).toEqual(before);
      });
      // A manager still gets a different refusal for another branch (FORBIDDEN) than for an absent member (NOT_FOUND).
      const sameRefusal = member === 'self' ? it : it.fails;
      sameRefusal('gives the same refusal for another branch and an absent member', () => {
        expect(otherBranchResponse).toEqual(absentResponse);
      });
    });
  });

  describe('setMine replay', () => {
    let repeatedWrites: number;
    beforeEach(async () => {
      const me = caller(a, 'self');
      await expect(me.setMine(save)).resolves.toEqual({ action: 'created', state: 'SET' });
      const first = await pinRows(a, 'self');
      expect(first[0]?.credentials).toHaveLength(1);
      repeatedWrites = 0;
      const rotate = lifecycle.rotateOperatorCredential;
      vi.spyOn(lifecycle, 'rotateOperatorCredential').mockImplementation((db, input) => {
        // The real rotation can compare the input and read its row. Substitute only the
        // final UPDATE, which must never be needed for this replay.
        const credentials = Object.assign(Object.create(db.restaurantOperatorCredential), {
          update: () => {
            repeatedWrites++;
            return Promise.resolve(first[0]!.credentials[0]!);
          },
        });
        return rotate(
          Object.assign(Object.create(db), { restaurantOperatorCredential: credentials }),
          input
        );
      });
      await me.setMine(save);
      expect(await pinRows(a, 'self')).toEqual(first);
    });
    // An identical save rotates the existing credential again and resets its strike counters.
    it.fails('performs zero further credential writes on the second identical call', () => {
      expect(repeatedWrites).toBe(0);
    });
  });
});
