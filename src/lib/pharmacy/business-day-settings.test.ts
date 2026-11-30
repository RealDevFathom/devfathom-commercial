import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { recordAudit } from '@/server/audit';
import {
  PHARMACY_DAY_END_HOUR_SET_ACTION,
  pharmacyDayEndChangeFrom,
  pharmacyDayEndHourSchema,
  readPharmacyDayEndHourSetting,
  savePharmacyDayEndHour,
} from './business-day-settings';

vi.mock('@/server/audit', () => ({ recordAudit: vi.fn() }));

const scope = { organizationId: 'owner-a', branchId: 'branch-a', actorId: 'actor-a' };
const actor = { id: scope.actorId };
const now = new Date('2026-12-31T23:59:59.999Z');
const branch = { id: scope.branchId, name: 'Test branch', businessDayEndsAtRevision: 0 };
const branchFilter = { organizationId: scope.organizationId, id: scope.branchId, active: true };

function fixture(businessDayEndsAtHistory: unknown = []) {
  const mock = {
    pharmacyBranch: {
      findFirst: vi.fn().mockResolvedValue({ ...branch, businessDayEndsAtHistory }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    organization: { findUnique: vi.fn().mockResolvedValue({ timezone: 'UTC' }) },
  };
  return { mock, db: mock as unknown as ScopedDb };
}

beforeEach(() => vi.clearAllMocks());

describe('business-day setting boundaries', () => {
  it.each([0, 6])('accepts boundary hour %d', (hour) => {
    expect(pharmacyDayEndHourSchema.parse(hour)).toBe(hour);
  });

  it.each([-1, 7, 0.5, '', '6', Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses invalid hour %j before reading or writing a branch',
    async (hour) => {
      const { db, mock } = fixture();
      await expect(
        savePharmacyDayEndHour(
          db,
          scope,
          { revision: 0, dayEndsAtHour: hour as number },
          actor,
          now
        )
      ).rejects.toMatchObject({ name: 'ZodError' });
      expect(mock.pharmacyBranch.findFirst).not.toHaveBeenCalled();
      expect(mock.pharmacyBranch.updateMany).not.toHaveBeenCalled();
      expect(recordAudit).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['2026-12-31', '2027-01-02'],
    ['2028-02-27', '2028-02-29'],
  ])('applies a change from two calendar days after %s', (day, from) => {
    expect(pharmacyDayEndChangeFrom(day)).toBe(from);
  });

  it('returns the midnight default and UTC calendar dates if the workspace zone is missing', async () => {
    const { db, mock } = fixture();
    mock.organization.findUnique.mockResolvedValue(null);
    await expect(readPharmacyDayEndHourSetting(db, scope, now)).resolves.toEqual({
      branchId: scope.branchId,
      dayEndsAtHour: 0,
      scheduledHour: 0,
      pendingChanges: [],
      revision: 0,
      timeZone: 'UTC',
      currentBusinessDay: '2026-12-31',
      nextBusinessDay: '2027-01-01',
    });
    expect(mock.organization.findUnique).toHaveBeenCalledWith({
      where: { id: scope.organizationId },
      select: { timezone: true },
    });
  });

  it('uses the final entry for a date and suppresses changes that keep the current scheduled hour', async () => {
    const { db } = fixture([
      { from: '2027-01-01', hour: 2 },
      { from: '2027-01-02', hour: 4 },
      { from: '2027-01-02', hour: 6 },
      { from: '2027-01-03', hour: 6 },
      { from: '2027-01-04', hour: 0 },
    ]);
    await expect(readPharmacyDayEndHourSetting(db, scope, now)).resolves.toMatchObject({
      dayEndsAtHour: 2,
      scheduledHour: 6,
      pendingChanges: [
        { fromBusinessDay: '2027-01-01', hour: 6 },
        { fromBusinessDay: '2027-01-03', hour: 0 },
      ],
    });
  });

  it('refuses an unavailable active branch on read and save', async () => {
    const { db, mock } = fixture();
    mock.pharmacyBranch.findFirst.mockResolvedValue(null);
    await expect(readPharmacyDayEndHourSetting(db, scope, now)).rejects.toMatchObject({
      reason: 'BRANCH_NOT_FOUND',
    });
    await expect(
      savePharmacyDayEndHour(db, scope, { revision: 0, dayEndsAtHour: 6 }, actor, now)
    ).rejects.toMatchObject({ reason: 'BRANCH_NOT_FOUND' });
    for (const [query] of mock.pharmacyBranch.findFirst.mock.calls)
      expect(query.where).toEqual(branchFilter);
    expect(mock.pharmacyBranch.findFirst).toHaveBeenCalledTimes(2);
    expect(mock.organization.findUnique).not.toHaveBeenCalled();
    expect(mock.pharmacyBranch.updateMany).not.toHaveBeenCalled();
    expect(recordAudit).not.toHaveBeenCalled();
  });

  it.each([-1, 1, Number.MAX_SAFE_INTEGER])(
    'refuses a stale revision %d even for an unchanged hour',
    async (revision) => {
      const { db, mock } = fixture();
      await expect(
        savePharmacyDayEndHour(db, scope, { revision, dayEndsAtHour: 0 }, actor, now)
      ).rejects.toMatchObject({ reason: 'REVISION_CONFLICT' });
      expect(mock.pharmacyBranch.updateMany).not.toHaveBeenCalled();
      expect(recordAudit).not.toHaveBeenCalled();
    }
  );

  it.each([0, 2])('refuses an update that affects %d rows and does not audit it', async (count) => {
    const { db, mock } = fixture();
    mock.pharmacyBranch.updateMany.mockResolvedValue({ count });
    await expect(
      savePharmacyDayEndHour(db, scope, { revision: 0, dayEndsAtHour: 6 }, actor, now)
    ).rejects.toMatchObject({ reason: 'REVISION_CONFLICT' });
    expect(recordAudit).not.toHaveBeenCalled();
  });

  it('does not write or audit when the requested hour is already scheduled for tomorrow', async () => {
    const { db, mock } = fixture([{ from: '2027-01-02', hour: 6 }]);
    await expect(
      savePharmacyDayEndHour(db, scope, { revision: 0, dayEndsAtHour: 6 }, actor, now)
    ).resolves.toEqual({
      branchId: scope.branchId,
      dayEndsAtHour: 6,
      fromBusinessDay: null,
      revision: 0,
    });
    expect(mock.pharmacyBranch.updateMany).not.toHaveBeenCalled();
    expect(recordAudit).not.toHaveBeenCalled();
  });

  it('appends a change back to midnight at the correct cutoff and includes support attribution in the audit', async () => {
    const previous = { from: '2026-12-10', hour: 6 };
    const { db, mock } = fixture([previous]);
    const supportActor = {
      ...actor,
      name: 'Fixture Actor',
      role: 'ADMIN',
      isSupportSession: true,
      supportSessionId: 'support-test',
      platformUserId: 'platform-test',
    };
    await expect(
      savePharmacyDayEndHour(db, scope, { revision: 0, dayEndsAtHour: 0 }, supportActor, now)
    ).resolves.toEqual({
      branchId: scope.branchId,
      dayEndsAtHour: 0,
      fromBusinessDay: '2027-01-01',
      revision: 1,
    });
    expect(mock.pharmacyBranch.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { ...branchFilter, businessDayEndsAtRevision: 0 },
      data: {
        businessDayEndsAtHistory: [
          previous,
          { from: '2027-01-02', hour: 0, actorId: actor.id, at: now.toISOString() },
        ],
        businessDayEndsAtRevision: { increment: 1 },
      },
    });
    expect(recordAudit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        action: PHARMACY_DAY_END_HOUR_SET_ACTION,
        organizationId: scope.organizationId,
        actorId: actor.id,
        actorName: supportActor.name,
        actorEmail: null,
        actorRole: 'ADMIN',
        targetId: scope.branchId,
        changes: {
          businessDayEndsAtHour: { before: 6, after: 0 },
          endsFromBusinessDay: '2027-01-01',
          startsFromBusinessDay: '2027-01-02',
        },
        metadata: {
          revision: 1,
          supportSessionId: 'support-test',
          platformUserId: 'platform-test',
          actingAsTenantUserId: actor.id,
        },
      }),
      db
    );
  });
});
