// @vitest-environment node

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { seedDepartments } from '@/lib/test-support/departments';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { assertDisposableRlsDatabase } from '../../../tests/disposable-rls-database';

const databaseUrl = process.env.TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
const runId = randomUUID();
const now = new Date('2026-11-01T10:00:00.000Z');
const firstPin = '4826';
const nextPin = '04826957';
const noPin = { state: 'NOT_SET', locked: false, lockedUntil: null };

let scoped: typeof import('@/lib/tenancy/scoped-db');
let ownPin: typeof import('./own-pin');
let verifyOperatorCredential: typeof import('@/lib/restaurant/operator-credentials').verifyOperatorCredential;
let disconnect: (() => Promise<void>) | undefined;
const organizations: string[] = [];

const tenant = <T>(organizationId: string, work: (db: ScopedDb) => Promise<T>) =>
  scoped.withTenantDb(organizationId, work, { skipDrain: true });

async function makeAccount(label: string) {
  const organizationId = `own-pin-${label}-${runId}`;
  const userId = `user-${organizationId}`;
  await scoped.withPlatformDb((db) =>
    db.organization.create({
      data: {
        id: organizationId,
        slug: organizationId,
        displayName: 'Synthetic Pharmacy',
        legalName: 'Synthetic Pharmacy',
        vertical: 'PHARMACY',
        status: 'ACTIVE',
      },
    })
  );
  organizations.push(organizationId);
  await tenant(organizationId, async (db) => {
    await seedDepartments(db, [organizationId], ['LEADERSHIP']);
    await db.user.create({
      data: {
        id: userId,
        name: 'Synthetic Cashier',
        email: `${userId}@example.test`,
        department: 'LEADERSHIP',
        title: 'Cashier',
      },
    });
  });
  return { organizationId, userId };
}

suite('own PIN persistence with the restricted pharmacy runtime role', () => {
  beforeAll(async () => {
    if (!databaseUrl) throw new Error('A disposable test database is required.');
    assertDisposableRlsDatabase(databaseUrl);
    const url = new URL(databaseUrl);
    const overriding = [...url.searchParams.keys()].some((key) =>
      ['host', 'hostaddr', 'port', 'dbname', 'db', 'database'].includes(key.toLowerCase())
    );
    if (
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      !/(^|[_-])(test|e2e|tmp|disposable)([_-]|$)/i.test(
        decodeURIComponent(url.pathname.slice(1))
      ) ||
      overriding
    ) {
      throw new Error('The own PIN suite needs a local, disposable PostgreSQL database.');
    }
    vi.stubEnv('DATABASE_URL', databaseUrl);
    scoped = await import('@/lib/tenancy/scoped-db');
    const { db } = await import('@/lib/db');
    disconnect = () => db.$disconnect();
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    ownPin = await import('./own-pin');
    ({ verifyOperatorCredential } = await import('@/lib/restaurant/operator-credentials'));
    // Cold imports of the Prisma and authorization graphs can be slow on a shared runner.
  }, 90_000);

  afterAll(async () => {
    try {
      for (const organizationId of organizations) {
        await tenant(organizationId, async (db) => {
          await db.restaurantOperatorCredential.deleteMany({ where: { organizationId } });
          await db.restaurantStaffProfile.deleteMany({ where: { organizationId } });
          await db.user.deleteMany({ where: { organizationId } });
          await db.organizationDepartment.deleteMany({ where: { organizationId } });
        });
        await scoped.withPlatformDb((db) =>
          db.organization.delete({ where: { id: organizationId } })
        );
      }
    } finally {
      await disconnect?.();
      vi.unstubAllEnvs();
    }
  }, 30_000);

  it('creates, locks, rotates, resets and recreates a device-independent PIN', async () => {
    const account = await makeAccount('cycle');
    const { organizationId, userId } = account;
    const state = (at = now) =>
      tenant(organizationId, (db) => ownPin.readOwnPinState(db, organizationId, userId, at));
    await expect(state()).resolves.toEqual(noPin);

    const first = await tenant(organizationId, (db) =>
      ownPin.saveOwnPin(db, { ...account, pin: firstPin })
    );
    expect(first).toEqual({
      action: 'created',
      credentialId: expect.any(String),
      staffProfileId: expect.any(String),
    });
    const credential = (id: string) =>
      tenant(organizationId, (db) =>
        db.restaurantOperatorCredential.findUniqueOrThrow({ where: { id } })
      );
    const profile = await tenant(organizationId, (db) =>
      db.restaurantStaffProfile.findUniqueOrThrow({ where: { id: first.staffProfileId } })
    );
    expect(profile).toMatchObject({
      organizationId,
      userId,
      primaryBranchId: null,
      displayName: 'Synthetic Cashier',
      status: 'ACTIVE',
    });
    const issued = await credential(first.credentialId);
    expect(issued).toMatchObject({ organizationId, deviceId: null, type: 'PIN', revokedAt: null });
    expect(issued.credentialHash).not.toBe(firstPin);
    await expect(verifyOperatorCredential('PIN', firstPin, issued.credentialHash)).resolves.toBe(
      true
    );

    const lockedUntil = new Date(now.getTime() + 1);
    await tenant(organizationId, (db) =>
      db.restaurantOperatorCredential.update({
        where: { id: issued.id },
        data: { failedAttempts: 5, lockedUntil },
      })
    );
    await expect(state()).resolves.toEqual({ state: 'SET', locked: true, lockedUntil });
    await expect(state(lockedUntil)).resolves.toEqual({
      state: 'SET',
      locked: false,
      lockedUntil: null,
    });

    const rotated = await tenant(organizationId, (db) =>
      ownPin.saveOwnPin(db, { ...account, pin: nextPin })
    );
    expect(rotated).toEqual({ ...first, action: 'changed' });
    const changed = await credential(issued.id);
    expect(changed).toMatchObject({ failedAttempts: 0, lockedUntil: null, revokedAt: null });
    expect(changed.credentialHash).not.toBe(nextPin);
    await expect(verifyOperatorCredential('PIN', firstPin, changed.credentialHash)).resolves.toBe(
      false
    );
    await expect(verifyOperatorCredential('PIN', nextPin, changed.credentialHash)).resolves.toBe(
      true
    );

    await expect(
      tenant(organizationId, (db) => ownPin.resetMemberPin(db, { ...account, now }))
    ).resolves.toBe(1);
    await expect(
      tenant(organizationId, (db) =>
        ownPin.resetMemberPin(db, {
          ...account,
          now: new Date(now.getTime() + 1000),
        })
      )
    ).resolves.toBe(0);
    await expect(credential(issued.id)).resolves.toMatchObject({ revokedAt: now });
    await expect(state()).resolves.toEqual({ state: 'RESET', locked: false, lockedUntil: null });

    const replacement = await tenant(organizationId, (db) =>
      ownPin.saveOwnPin(db, { ...account, pin: firstPin })
    );
    expect(replacement).toEqual({
      action: 'created',
      staffProfileId: first.staffProfileId,
      credentialId: expect.any(String),
    });
    expect(replacement.credentialId).not.toBe(issued.id);
    await expect(state()).resolves.toEqual({ state: 'SET', locked: false, lockedUntil: null });
  }, 60_000);

  it('lets a first PIN finish before a concurrent relink checks for credentials', async () => {
    const { assertStaffRelinkAllowed } =
      await import('@/lib/restaurant/staff-branch-authorization');
    const account = await makeAccount('relink');
    const { organizationId, userId } = account;
    const profile = await tenant(organizationId, (db) =>
      db.restaurantStaffProfile.create({
        data: { organizationId, userId, displayName: 'Synthetic cashier', status: 'ACTIVE' },
      })
    );
    let relinkPid: number | undefined;
    const locked = Promise.withResolvers<void>();
    const saving = tenant(organizationId, async (db) => {
      await db.$queryRaw`SELECT id FROM users WHERE id=${userId} AND "organizationId"=${organizationId} FOR UPDATE`;
      locked.resolve();
      // Start the insert only once the other transaction is actually waiting for this row.
      await vi.waitFor(
        async () => {
          expect(relinkPid).toBeDefined();
          const [row] = await db.$queryRaw<Array<{ waiting: boolean }>>`
            SELECT pg_backend_pid() = ANY(pg_blocking_pids(${relinkPid}::int)) AS waiting`;
          expect(row?.waiting).toBe(true);
        },
        { timeout: 10_000 }
      );
      return ownPin.saveOwnPin(db, { ...account, pin: firstPin });
    });
    await Promise.race([locked.promise, saving]);
    const relinking = tenant(organizationId, async (db) => {
      const [session] = await db.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      relinkPid = session!.pid;
      return assertStaffRelinkAllowed(db, organizationId, profile.id, null);
    });
    const [saved, relinked] = await Promise.allSettled([saving, relinking]);
    if (saved.status === 'rejected') throw saved.reason;
    expect(saved).toMatchObject({
      status: 'fulfilled',
      value: { action: 'created', staffProfileId: profile.id },
    });
    expect(relinked).toMatchObject({
      status: 'rejected',
      reason: {
        code: 'FORBIDDEN',
        message: 'Reset the existing credentials before changing the linked account.',
      },
    });
  }, 60_000);

  it('serializes two saves for a member without a profile or credential', async () => {
    const account = await makeAccount('concurrent');
    const { organizationId, userId } = account;
    const results = await Promise.all(
      [firstPin, nextPin].map((pin) =>
        tenant(organizationId, (db) => ownPin.saveOwnPin(db, { ...account, pin }))
      )
    );
    expect(results.map(({ action }) => action).sort()).toEqual(['changed', 'created']);
    expect(results[0]!.credentialId).toBe(results[1]!.credentialId);
    expect(results[0]!.staffProfileId).toBe(results[1]!.staffProfileId);
    await expect(
      tenant(organizationId, (db) => db.restaurantStaffProfile.count({ where: { userId } }))
    ).resolves.toBe(1);
    await expect(
      tenant(organizationId, (db) =>
        db.restaurantOperatorCredential.count({
          where: { staffProfileId: results[0]!.staffProfileId, revokedAt: null },
        })
      )
    ).resolves.toBe(1);
  }, 60_000);

  it.each(['SUSPENDED', 'ARCHIVED'] as const)(
    'refuses enrollment with a persisted %s profile',
    async (status) => {
      const account = await makeAccount(status.toLowerCase());
      const { organizationId, userId } = account;
      const inactive = await tenant(organizationId, (db) =>
        db.restaurantStaffProfile.create({
          data: { userId, status, displayName: 'Synthetic Cashier' },
        })
      );
      await expect(
        tenant(organizationId, (db) => ownPin.saveOwnPin(db, { ...account, pin: firstPin }))
      ).rejects.toMatchObject({ name: 'OwnPinError', reason: 'PROFILE_INACTIVE' });
      await expect(
        tenant(organizationId, (db) =>
          db.restaurantStaffProfile.findMany({
            where: { userId },
            select: { id: true, status: true },
          })
        )
      ).resolves.toEqual([{ id: inactive.id, status }]);
      await expect(
        tenant(organizationId, (db) => ownPin.readOwnPinState(db, organizationId, userId, now))
      ).resolves.toEqual(noPin);
    }
  );

  it('cannot read, overwrite or reset a synthetic member PIN from another business scope', async () => {
    const source = await makeAccount('source');
    const other = await makeAccount('other');
    const saved = await tenant(source.organizationId, (db) =>
      ownPin.saveOwnPin(db, { ...source, pin: firstPin })
    );

    await tenant(other.organizationId, async (db) => {
      await expect(
        ownPin.readOwnPinState(db, source.organizationId, source.userId, now)
      ).resolves.toEqual(noPin);
      await expect(ownPin.saveOwnPin(db, { ...source, pin: nextPin })).rejects.toMatchObject({
        name: 'OwnPinError',
        reason: 'NOT_FOUND',
      });
      await expect(ownPin.resetMemberPin(db, { ...source, now })).resolves.toBe(0);
    });

    const unchanged = await tenant(source.organizationId, (db) =>
      db.restaurantOperatorCredential.findUniqueOrThrow({ where: { id: saved.credentialId } })
    );
    expect(unchanged.revokedAt).toBeNull();
    await expect(verifyOperatorCredential('PIN', firstPin, unchanged.credentialHash)).resolves.toBe(
      true
    );
  }, 60_000);
});
