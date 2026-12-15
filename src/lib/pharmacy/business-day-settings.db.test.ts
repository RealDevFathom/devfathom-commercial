/** @vitest-environment node */
import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import { shiftPharmacyDay } from './business-day';

const testUrl = process.env.TEST_DATABASE_URL;
if (testUrl) process.env.DATABASE_URL = testUrl;

describe.skipIf(!testUrl)('business-day settings with restricted PostgreSQL access', () => {
  let tenancy: typeof import('@/lib/tenancy/scoped-db');
  let settings: typeof import('./business-day-settings');
  const organizationId = randomUUID();
  const otherOwner = randomUUID();
  const actorId = randomUUID();
  const scope = { organizationId, branchId: randomUUID(), actorId };
  const inactive = { ...scope, branchId: randomUUID() };
  const foreign = { ...scope, branchId: randomUUID() };
  const preScheduled = { ...scope, branchId: randomUUID() };
  const future = shiftPharmacyDay(new Date().toISOString().slice(0, 10), 10);
  const actor = { id: actorId, role: 'ADMIN' };

  beforeAll(async () => {
    tenancy = await import('@/lib/tenancy/scoped-db');
    settings = await import('./business-day-settings');
    await assertRlsEnforcingRole(tenancy.withPlatformDb);
    await tenancy.withPlatformDb(async (db) => {
      await db.organization.createMany({
        data: [organizationId, otherOwner].map((id) => ({
          id,
          slug: id,
          legalName: 'Synthetic pharmacy',
          displayName: 'Synthetic pharmacy',
          vertical: 'PHARMACY',
          status: 'ACTIVE',
          timezone: 'UTC',
        })),
      });
      const { seedDepartments } = await import('@/lib/test-support/departments');
      await seedDepartments(db, [organizationId], ['LEADERSHIP']);
    });
    await tenancy.withTenantDb(
      organizationId,
      async (db) => {
        await db.user.create({
          data: {
            id: actorId,
            organizationId,
            name: 'Test owner',
            email: actorId + '@pharmacy.test',
            role: 'ADMIN',
            department: 'LEADERSHIP',
            title: 'Owner',
            status: 'ACTIVE',
          },
        });
      },
      { userId: actorId }
    );
    for (const [owner, site, active, history] of [
      [organizationId, scope, true, []],
      [organizationId, inactive, false, []],
      [otherOwner, foreign, true, []],
      [organizationId, preScheduled, true, [{ from: future, hour: 5 }]],
    ] as const) {
      await tenancy.withTenantDb(
        owner,
        (db) =>
          db.pharmacyBranch.create({
            data: {
              id: site.branchId,
              organizationId: owner,
              code: site.branchId,
              name: 'Test branch',
              addressLine: '1 Test Road',
              city: 'Test City',
              provinceCode: 'PB',
              active,
              businessDayEndsAtHistory: [...history],
            },
          }),
        { userId: actorId }
      );
    }
  }, 60_000);

  it('replaces tomorrow’s pending hour without rewriting history and audits both revisions', async () => {
    await tenancy.withTenantDb(
      organizationId,
      async (db) => {
        const [row] = await db.$queryRaw<{ now: Date }[]>`SELECT now() AS now`;
        const now = row!.now;
        const day = now.toISOString().slice(0, 10);
        const next = shiftPharmacyDay(day, 1);
        const from = shiftPharmacyDay(day, 2);
        await expect(
          settings.savePharmacyDayEndHour(db, scope, { revision: 0, dayEndsAtHour: 6 }, actor, now)
        ).resolves.toEqual({
          branchId: scope.branchId,
          dayEndsAtHour: 6,
          fromBusinessDay: next,
          revision: 1,
        });
        await expect(
          settings.savePharmacyDayEndHour(db, scope, { revision: 1, dayEndsAtHour: 0 }, actor, now)
        ).resolves.toEqual({
          branchId: scope.branchId,
          dayEndsAtHour: 0,
          fromBusinessDay: next,
          revision: 2,
        });
        await expect(settings.readPharmacyDayEndHourSetting(db, scope, now)).resolves.toMatchObject(
          {
            dayEndsAtHour: 0,
            scheduledHour: 0,
            pendingChanges: [],
            revision: 2,
          }
        );
        const stored = await db.pharmacyBranch.findFirstOrThrow({
          where: { organizationId, id: scope.branchId },
        });
        expect(stored.businessDayEndsAtHistory).toEqual(
          [6, 0].map((hour) => ({ from, hour, actorId, at: now.toISOString() }))
        );
        const audits = await db.auditLog.findMany({
          where: {
            organizationId,
            action: settings.PHARMACY_DAY_END_HOUR_SET_ACTION,
            targetId: scope.branchId,
          },
          select: { actorId: true, changes: true },
        });
        expect(audits).toHaveLength(2);
        expect(audits).toEqual(
          expect.arrayContaining(
            [
              [0, 6],
              [6, 0],
            ].map(([before, after]) => ({
              actorId,
              changes: {
                businessDayEndsAtHour: { before, after },
                endsFromBusinessDay: next,
                startsFromBusinessDay: from,
              },
            }))
          )
        );
      },
      { userId: actorId }
    );
  });

  it('refuses reads and writes for inactive, missing, and other-business branches', async () => {
    await tenancy.withTenantDb(
      organizationId,
      async (db) => {
        for (const candidate of [
          inactive,
          foreign,
          { ...scope, branchId: 'missing-branch' },
          { ...scope, organizationId: otherOwner },
        ]) {
          await expect(settings.readPharmacyDayEndHourSetting(db, candidate)).rejects.toMatchObject(
            { reason: 'BRANCH_NOT_FOUND' }
          );
          await expect(
            settings.savePharmacyDayEndHour(db, candidate, { revision: 0, dayEndsAtHour: 6 }, actor)
          ).rejects.toMatchObject({ reason: 'BRANCH_NOT_FOUND' });
        }
      },
      { userId: actorId }
    );
  });

  it('refuses to insert an earlier closing hour and preserves the later change', async () => {
    const now = new Date();
    await tenancy.withTenantDb(
      organizationId,
      async (db) => {
        const before = await settings.readPharmacyDayEndHourSetting(db, preScheduled, now);
        expect(before.pendingChanges).toEqual([
          { fromBusinessDay: shiftPharmacyDay(future, -1), hour: 5 },
        ]);
        const save = (dayEndsAtHour: number) =>
          settings.savePharmacyDayEndHour(
            db,
            preScheduled,
            { revision: before.revision, dayEndsAtHour },
            actor,
            now
          );
        await expect(save(before.scheduledHour)).resolves.toMatchObject({
          revision: before.revision,
          fromBusinessDay: null,
        });
        await expect(save(6)).rejects.toMatchObject({ reason: 'LATER_CHANGE_SCHEDULED' });
        await expect(
          settings.readPharmacyDayEndHourSetting(db, preScheduled, now)
        ).resolves.toEqual(before);
        await expect(
          db.auditLog.count({
            where: {
              organizationId,
              action: settings.PHARMACY_DAY_END_HOUR_SET_ACTION,
              targetId: preScheduled.branchId,
            },
          })
        ).resolves.toBe(0);
      },
      { userId: actorId }
    );
  });
});
