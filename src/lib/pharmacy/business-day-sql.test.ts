// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { Prisma } from '@/generated/prisma/client';
import type { PharmacyBranchDayWindow } from './business-day';
import { pharmacyBranchWindowSql, pharmacyBranchWindowWhere, spanOf } from './business-day-sql';

const branch = Prisma.sql`event."branchId"`;
const time = Prisma.sql`event."createdAt"`;
const early = {
  branchIds: ['north', 'south'],
  from: new Date('2026-01-31T19:00:00.001Z'),
  to: new Date('2026-02-01T19:00:00.001Z'),
};
const late = {
  branchIds: ['east'],
  from: new Date('2026-01-31T23:00:00.001Z'),
  to: new Date('2026-02-01T23:00:00.001Z'),
};

describe('pharmacyBranchWindowSql', () => {
  it('matches no rows when there are no windows', () => {
    const predicate = pharmacyBranchWindowSql([], branch, time);
    expect(predicate.text).toBe('FALSE');
    expect(predicate.values).toEqual([]);
  });

  it('keeps the caller-scoped shared window inclusive at start and exclusive at end', () => {
    const predicate = pharmacyBranchWindowSql([early], branch, time);
    expect(predicate.text).toBe('event."createdAt">=$1 AND event."createdAt"<$2');
    expect(predicate.values).toEqual([early.from, early.to]);
  });

  it('binds each branch group and its own timestamps in a parenthesized disjunction', () => {
    const predicate = pharmacyBranchWindowSql([early, late], branch, time);
    expect(predicate.text).toBe(
      '((event."branchId" IN ($1,$2) AND event."createdAt">=$3 AND event."createdAt"<$4)' +
        ' OR (event."branchId" IN ($5) AND event."createdAt">=$6 AND event."createdAt"<$7))'
    );
    expect(predicate.values).toEqual([
      'north',
      'south',
      early.from,
      early.to,
      'east',
      late.from,
      late.to,
    ]);
  });

  it('binds all 100 distinct branch windows at the report branch limit', () => {
    const windows = Array.from({ length: 100 }, (_, i): PharmacyBranchDayWindow => ({
      branchIds: [`branch-${i}`],
      from: new Date(i),
      to: new Date(i + 1),
    }));
    const predicate = pharmacyBranchWindowSql(windows, branch, time);
    expect(predicate.values).toEqual(
      windows.flatMap(({ branchIds, from, to }) => [...branchIds, from, to])
    );
    expect(predicate.text).toContain(
      'event."branchId" IN ($298) AND event."createdAt">=$299 AND event."createdAt"<$300'
    );
  });
});

describe('pharmacyBranchWindowWhere', () => {
  it('returns an empty disjunction for no windows', () => {
    expect(pharmacyBranchWindowWhere([], 'createdAt')).toEqual({ OR: [] });
  });

  it('uses the supplied timestamp field, leaving shared-window branch scope to the caller', () => {
    expect(pharmacyBranchWindowWhere([early], 'completedAt')).toEqual({
      completedAt: { gte: early.from, lt: early.to },
    });
  });

  it('pairs each branch set with its own half-open window', () => {
    expect(pharmacyBranchWindowWhere([late, early], 'createdAt')).toEqual({
      OR: [
        { branchId: { in: ['east'] }, createdAt: { gte: late.from, lt: late.to } },
        { branchId: { in: ['north', 'south'] }, createdAt: { gte: early.from, lt: early.to } },
      ],
    });
  });
});

describe('spanOf', () => {
  it('refuses an empty selection', () => {
    expect(() => spanOf([])).toThrow(RangeError);
  });

  it('preserves millisecond precision around the epoch and returns fresh dates', () => {
    const window = { branchIds: ['north'], from: new Date(-1), to: new Date(0) };
    const span = spanOf([window]);
    expect(span).toEqual({ from: new Date(-1), to: new Date(0) });
    expect(span.from).not.toBe(window.from);
    expect(span.to).not.toBe(window.to);
  });

  it('finds both extrema regardless of order, ignoring a nested window', () => {
    expect(spanOf([late, { ...early, from: late.from }, early])).toEqual({
      from: early.from,
      to: late.to,
    });
  });
});
