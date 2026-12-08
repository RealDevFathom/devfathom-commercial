import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { recordAudit } from '@/server/audit';

import {
  pharmacyDayEndChangeFrom,
  pharmacyDayEndHourSchema,
  readPharmacyDayEndHourSetting,
  savePharmacyDayEndHour,
} from './business-day-settings';

vi.mock('@/server/audit', () => ({ recordAudit: vi.fn() }));

const scope = Object.freeze({
  organizationId: 'u8-org',
  branchId: 'u8-branch',
  actorId: 'u8-actor',
});

function branchDb(history: unknown, organization: { timezone?: string | null } | null) {
  const branch = Object.freeze({
    id: scope.branchId,
    name: 'U8 branch',
    businessDayEndsAtHistory: history,
    businessDayEndsAtRevision: 4,
  });
  const findFirst = vi.fn(async () => branch);
  const findUnique = vi.fn(async () => organization && Object.freeze(organization));
  const updateMany = vi.fn(async () => ({ count: 1 }));
  const db = {
    pharmacyBranch: { findFirst, updateMany },
    organization: { findUnique },
  } as unknown as ScopedDb;
  return { db, updateMany };
}

beforeEach(() => vi.clearAllMocks());

describe('pharmacyDayEndChangeFrom', () => {
  it.each([
    ['2028-02-28', '2028-03-01'],
    ['2026-01-30', '2026-02-01'],
    ['2026-12-31', '2027-01-02'],
  ])('shifts the business day %s two calendar days to %s', (day, expected) => {
    expect(pharmacyDayEndChangeFrom(day)).toBe(expected);
  });

  it('rejects an empty business-day key instead of returning a date', () => {
    expect(() => pharmacyDayEndChangeFrom('')).toThrow(RangeError);
  });
});

describe('pharmacyDayEndHourSchema', () => {
  it.each([0, 6])('accepts the boundary hour %i unchanged', (hour) => {
    expect(pharmacyDayEndHourSchema.parse(hour)).toBe(hour);
  });

  // The module has no money inputs. These paisa values must not be accepted as hours.
  it.each(['', null, undefined, Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER])(
    'rejects non-hour input %s',
    (value) => {
      expect(pharmacyDayEndHourSchema.safeParse(value).success).toBe(false);
    }
  );
});

const tradingHistory = Object.freeze([Object.freeze({ from: '2026-11-01', hour: 5 })]);
const tradingCases = [
  {
    label: 'one millisecond before 05:00 in Karachi',
    at: '2026-11-01T23:59:59.999Z',
    zone: 'Asia/Karachi',
    current: '2026-11-01',
    next: '2026-11-02',
    starts: '2026-11-03',
  },
  {
    label: 'exactly at 05:00 in Karachi',
    at: '2026-11-02T00:00:00.000Z',
    zone: 'Asia/Karachi',
    current: '2026-11-02',
    next: '2026-11-03',
    starts: '2026-11-04',
  },
  {
    label: 'one millisecond after 05:00 in Karachi',
    at: '2026-11-02T00:00:00.001Z',
    zone: 'Asia/Karachi',
    current: '2026-11-02',
    next: '2026-11-03',
    starts: '2026-11-04',
  },
  {
    label: 'the same instant as the Karachi cut-off after changing the workspace zone to UTC',
    at: '2026-11-02T00:00:00.000Z',
    zone: 'UTC',
    current: '2026-11-01',
    next: '2026-11-02',
    starts: '2026-11-03',
  },
];

describe('readPharmacyDayEndHourSetting', () => {
  it.each(tradingCases)(
    'reads the active trading day $label',
    async ({ at, zone, current, next }) => {
      const { db, updateMany } = branchDb(tradingHistory, { timezone: zone });
      const now = new Date(at);
      await expect(readPharmacyDayEndHourSetting(db, scope, now)).resolves.toStrictEqual({
        branchId: scope.branchId,
        dayEndsAtHour: 5,
        scheduledHour: 5,
        pendingChanges: [],
        revision: 4,
        timeZone: zone,
        currentBusinessDay: current,
        nextBusinessDay: next,
      });
      expect(now.toISOString()).toBe(at);
      expect(updateMany).not.toHaveBeenCalled();
      expect(recordAudit).not.toHaveBeenCalled();
    }
  );

  it.each([
    [
      'empty history just before midnight in Karachi',
      Object.freeze([]),
      'Asia/Karachi',
      '2026-11-01T18:59:59.999Z',
      '2026-11-01',
      '2026-11-02',
    ],
    [
      'null history at midnight in Karachi',
      null,
      'Asia/Karachi',
      '2026-11-01T19:00:00.000Z',
      '2026-11-02',
      '2026-11-03',
    ],
    [
      'undefined history just after midnight in Karachi',
      undefined,
      'Asia/Karachi',
      '2026-11-01T19:00:00.001Z',
      '2026-11-02',
      '2026-11-03',
    ],
  ])('uses the midnight cut-off for %s', async (_label, history, zone, at, current, next) => {
    const { db } = branchDb(history, { timezone: zone });
    await expect(readPharmacyDayEndHourSetting(db, scope, new Date(at))).resolves.toMatchObject({
      dayEndsAtHour: 0,
      scheduledHour: 0,
      pendingChanges: [],
      currentBusinessDay: current,
      nextBusinessDay: next,
    });
  });

  it.each([
    ['null timezone', { timezone: null }],
    ['undefined timezone', {}],
    ['missing organization', null],
  ])('defaults to UTC for %s', async (_label, organization) => {
    const { db } = branchDb(tradingHistory, organization);
    await expect(
      readPharmacyDayEndHourSetting(db, scope, new Date('2026-11-02T00:00:00.000Z'))
    ).resolves.toMatchObject({ timeZone: 'UTC', currentBusinessDay: '2026-11-01' });
  });

  it('keeps the last same-day change and omits a later redundant change without editing history', async () => {
    const history = Object.freeze([
      Object.freeze({ from: '2026-11-04', hour: 2 }),
      Object.freeze({ from: '2026-11-04', hour: 6 }),
      Object.freeze({ from: '2026-11-05', hour: 6 }),
      Object.freeze({ from: '2026-11-06', hour: 0 }),
    ]);
    const { db } = branchDb(history, { timezone: 'UTC' });
    await expect(
      readPharmacyDayEndHourSetting(db, scope, new Date('2026-11-02T12:00:00.000Z'))
    ).resolves.toMatchObject({
      dayEndsAtHour: 0,
      scheduledHour: 6,
      pendingChanges: [
        { fromBusinessDay: '2026-11-03', hour: 6 },
        { fromBusinessDay: '2026-11-05', hour: 0 },
      ],
    });
  });
});

describe('savePharmacyDayEndHour', () => {
  it.each(tradingCases)('dates the appended change $label', async ({ at, zone, next, starts }) => {
    const { db, updateMany } = branchDb(tradingHistory, { timezone: zone });
    const input = Object.freeze({ revision: 4, dayEndsAtHour: 6 });
    const actor = Object.freeze({ id: scope.actorId, name: null, email: undefined });
    const now = new Date(at);
    await expect(savePharmacyDayEndHour(db, scope, input, actor, now)).resolves.toStrictEqual({
      branchId: scope.branchId,
      dayEndsAtHour: 6,
      fromBusinessDay: next,
      revision: 5,
    });
    expect(updateMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        organizationId: scope.organizationId,
        id: scope.branchId,
        active: true,
        businessDayEndsAtRevision: 4,
      },
      data: {
        businessDayEndsAtHistory: [
          { from: '2026-11-01', hour: 5 },
          { from: starts, hour: 6, actorId: scope.actorId, at },
        ],
        businessDayEndsAtRevision: { increment: 1 },
      },
    });
    expect(recordAudit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        actorName: null,
        actorEmail: null,
        changes: {
          businessDayEndsAtHour: { before: 5, after: 6 },
          endsFromBusinessDay: next,
          startsFromBusinessDay: starts,
        },
      }),
      db
    );
    expect(now.toISOString()).toBe(at);
  });
});
