import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  currentPharmacyBusinessDate,
  readPharmacyBranchDayEnd,
  readPharmacyDayClock,
} from './business-day-clock';

const scope = { organizationId: 'synthetic-owner', branchId: 'synthetic-branch' };
const history = [
  { from: '2026-12-02', hour: 6 },
  { from: '2026-12-04', hour: 0 },
];

function fixture(
  dayEnd: unknown = history,
  organization: { timezone: string | null } | null = { timezone: 'Asia/Karachi' }
) {
  const mock = {
    organization: { findUnique: vi.fn().mockResolvedValue(organization) },
    pharmacyBranch: { findFirst: vi.fn().mockResolvedValue({ businessDayEndsAtHistory: dayEnd }) },
  };
  return { mock, db: mock as unknown as ScopedDb };
}

afterEach(() => vi.useRealTimers());

describe('branch business-day clock', () => {
  it('reads only the organization zone and this organization’s branch history', async () => {
    const { mock, db } = fixture();
    await expect(readPharmacyDayClock(db, scope)).resolves.toEqual({
      timeZone: 'Asia/Karachi',
      dayEnd: history,
    });
    expect(mock.organization.findUnique).toHaveBeenCalledWith({
      where: { id: scope.organizationId },
      select: { timezone: true },
    });
    expect(mock.pharmacyBranch.findFirst).toHaveBeenCalledWith({
      where: { organizationId: scope.organizationId, id: scope.branchId },
      select: { businessDayEndsAtHistory: true },
    });
  });

  it.each([[], null])('reads empty or missing history as midnight (%j)', async (stored) => {
    const { db } = fixture(stored);
    await expect(
      readPharmacyBranchDayEnd(db, scope.organizationId, scope.branchId)
    ).resolves.toEqual([]);
    await expect(
      currentPharmacyBusinessDate(db, scope, new Date('2026-12-01T19:00:00Z'))
    ).resolves.toEqual(new Date('2026-12-02T00:00:00Z'));
  });

  it('does not borrow another branch’s hours and keeps the organization zone', async () => {
    const { db, mock } = fixture();
    mock.pharmacyBranch.findFirst.mockResolvedValue(null);
    const missing = { organizationId: scope.organizationId, branchId: '' };
    await expect(readPharmacyDayClock(db, missing)).resolves.toEqual({
      timeZone: 'Asia/Karachi',
      dayEnd: [],
    });
    expect(mock.pharmacyBranch.findFirst).toHaveBeenCalledWith({
      where: { organizationId: scope.organizationId, id: '' },
      select: { businessDayEndsAtHistory: true },
    });
    await expect(
      currentPharmacyBusinessDate(db, missing, new Date('2026-12-01T19:00:00Z'))
    ).resolves.toEqual(new Date('2026-12-02T00:00:00Z'));
  });

  it.each([null, { timezone: null }, { timezone: '' }, { timezone: 'invalid-zone' }])(
    'falls back to UTC with unusable organization zone %j',
    async (org) => {
      const { db } = fixture([], org);
      await expect(
        currentPharmacyBusinessDate(db, scope, new Date('2026-12-01T23:59:59.999Z'))
      ).resolves.toEqual(new Date('2026-12-01T00:00:00Z'));
    }
  );

  it.each([
    ['2026-12-01T18:59:59.999Z', '2026-12-01'],
    ['2026-12-01T19:00:00.000Z', '2026-12-01'],
    ['2026-12-02T00:59:59.999Z', '2026-12-01'],
    ['2026-12-02T01:00:00.000Z', '2026-12-02'],
    ['2026-12-03T18:59:59.999Z', '2026-12-03'],
    ['2026-12-03T19:00:00.000Z', '2026-12-04'],
  ])('maps %s to UTC-midnight business date %s across dated cutoffs', async (instant, day) => {
    const { db } = fixture();
    await expect(currentPharmacyBusinessDate(db, scope, new Date(instant))).resolves.toEqual(
      new Date(day + 'T00:00:00Z')
    );
  });

  it('uses the current server instant and the seasonal offset in a daylight-saving zone', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-08T09:59:59.999Z'));
    const { db } = fixture([{ from: '2026-02-01', hour: 6 }], { timezone: 'America/New_York' });
    await expect(currentPharmacyBusinessDate(db, scope)).resolves.toEqual(
      new Date('2026-03-07T00:00:00Z')
    );
    vi.setSystemTime(new Date('2026-03-08T10:00:00Z'));
    await expect(currentPharmacyBusinessDate(db, scope)).resolves.toEqual(
      new Date('2026-03-08T00:00:00Z')
    );
  });

  it('refuses an invalid stored negative hour rather than silently booking at midnight', async () => {
    const { db } = fixture([{ from: '2026-12-02', hour: -1 }]);
    await expect(currentPharmacyBusinessDate(db, scope)).rejects.toThrow(
      /needs a calendar day and an hour/
    );
  });
});
