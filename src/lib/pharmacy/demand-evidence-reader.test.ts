import { describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import * as businessDay from './business-day';
import {
  readPharmacyDemandEvidence,
  type PharmacyDemandEvidenceReaderInput,
} from './demand-evidence-reader';

const scope = { organizationId: 'shop', branchId: 'branch', medicineId: 'medicine' };
const input: PharmacyDemandEvidenceReaderInput = {
  ...scope,
  authorizedBranchIds: [scope.branchId],
  historyStartDate: '2024-03-09',
  originDate: '2024-03-12',
  horizonDays: 1,
  method: 'RECENT_MEAN',
};
const at = (iso: string) => new Date(iso);
const readAt = at('2024-03-13T00:00:00Z');
const branch = { id: scope.branchId, organizationId: scope.organizationId, active: true };
const medicine = { id: scope.medicineId, organizationId: scope.organizationId };

function line(id: string, canonicalUnits = 2) {
  const completedAt = at('2024-03-10T08:59:59.999Z');
  return {
    ...scope,
    id,
    canonicalUnits,
    createdAt: completedAt,
    sale: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      status: 'COMPLETED',
      businessDate: at('2024-03-10T00:00:00Z') as Date | null,
      completedAt: completedAt as Date | null,
      createdAt: completedAt,
      updatedAt: completedAt,
    },
  };
}

function stockout(id: string, iso = '2024-03-10T09:00:00Z') {
  return {
    id,
    organizationId: scope.organizationId,
    branchId: scope.branchId,
    requestedMedicineId: scope.medicineId,
    reason: 'STOCKOUT',
    createdAt: at(iso),
  };
}

function fixture(
  lines: ReturnType<typeof line>[] = [],
  events: ReturnType<typeof stockout>[] = []
) {
  const delegates = {
    pharmacyBranch: { findFirst: vi.fn().mockResolvedValue(branch) },
    medicine: { findFirst: vi.fn().mockResolvedValue(medicine) },
    pharmacySaleLine: { findMany: vi.fn().mockResolvedValue(lines) },
    unfulfilledDemandEvent: { findMany: vi.fn().mockResolvedValue(events) },
  };
  return {
    ...delegates,
    read: (overrides: Partial<PharmacyDemandEvidenceReaderInput> = {}, cutoff = readAt) =>
      readPharmacyDemandEvidence(
        delegates as unknown as ScopedDb,
        { ...input, ...overrides },
        cutoff
      ),
  };
}

describe('readPharmacyDemandEvidence', () => {
  it('keeps frozen sale labels separate from completion and stockout days across DST and day-end', async () => {
    const f = fixture([line('a', 2), line('b', 3)], [stockout('s'), stockout('t')]);
    const result = await f.read({ timeZone: 'America/New_York', dayEnd: 5 });
    expect(f.pharmacyBranch.findFirst).toHaveBeenCalledWith({
      where: { id: scope.branchId, organizationId: scope.organizationId, active: true },
      select: { id: true, organizationId: true, active: true },
    });
    expect(f.medicine.findFirst).toHaveBeenCalledWith({
      where: { id: scope.medicineId, organizationId: scope.organizationId },
      select: { id: true, organizationId: true },
    });
    const instants = { gte: at('2024-03-09T10:00:00Z'), lt: at('2024-03-12T09:00:00Z') };
    expect(f.pharmacySaleLine.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          ...scope,
          sale: {
            organizationId: scope.organizationId,
            branchId: scope.branchId,
            status: 'COMPLETED',
            OR: [
              { businessDate: { gte: at('2024-03-09'), lt: at('2024-03-12') } },
              { completedAt: instants },
            ],
          },
        },
        orderBy: { id: 'asc' },
        take: 10_001,
      })
    );
    expect(f.unfulfilledDemandEvent.findMany).toHaveBeenCalledWith({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        requestedMedicineId: scope.medicineId,
        reason: 'STOCKOUT',
        createdAt: { ...instants, lte: readAt },
      },
      select: {
        id: true,
        organizationId: true,
        branchId: true,
        requestedMedicineId: true,
        reason: true,
        createdAt: true,
      },
      orderBy: { id: 'asc' },
      take: 10_001,
    });
    expect(result.scope).toEqual(scope);
    expect(result.consumption).toEqual({
      timeBasis: 'SALE_BUSINESS_DATE',
      observedCanonicalUnits: 5,
      days: [
        { date: '2024-03-09', observedCanonicalUnits: null, lineCount: 0 },
        { date: '2024-03-10', observedCanonicalUnits: 5, lineCount: 2 },
        { date: '2024-03-11', observedCanonicalUnits: null, lineCount: 0 },
      ],
    });
    expect(result.days).toEqual(
      [
        {
          date: '2024-03-09',
          observedCanonicalUnits: 5,
          lineCount: 2,
          state: 'UNKNOWN',
          stockoutEventCount: 0,
        },
        {
          date: '2024-03-10',
          observedCanonicalUnits: null,
          lineCount: 0,
          state: 'STOCKOUT_CENSORED',
          stockoutEventCount: 2,
        },
        {
          date: '2024-03-11',
          observedCanonicalUnits: null,
          lineCount: 0,
          state: 'UNKNOWN',
          stockoutEventCount: 0,
        },
      ].map((day) => ({
        ...day,
        timeBasis: 'WORKSPACE_DAY',
        knownAt: null,
        estimatedDemandUnits: null,
      }))
    );
    expect(result.coverage).toMatchObject({
      requestedDays: 3,
      businessConsumptionDays: 1,
      completionDayConsumptionDays: 1,
      observedDemandDays: 0,
      unknownDays: 2,
      censoredDays: 1,
      qualifyingLineCount: 2,
      businessCompletionDateMismatchLineCount: 2,
    });
    expect(result.provenance).toMatchObject({
      kind: 'OBSERVED_TRANSACTIONS',
      readAt: readAt.toISOString(),
      historicalVersionsAvailable: false,
    });
    expect(result.forecastInput).toBeNull();
    expect(result.backtestEligibility.eligible).toBe(false);
  });

  it('returns null rather than zero for missing evidence at the minimum and maximum window sizes', async () => {
    for (const [originDate, expected, horizonDays] of [
      ['2024-03-10', 1, 1],
      ['2024-06-07', 90, 366],
    ] as const) {
      const result = await fixture().read({ originDate, horizonDays, timeZone: 'not-a-zone' });
      expect(result.period).toEqual({
        startDate: input.historyStartDate,
        endDateExclusive: originDate,
      });
      expect(result.days).toHaveLength(expected);
      expect(
        result.days.every(
          ({ state, observedCanonicalUnits }) =>
            state === 'UNKNOWN' && observedCanonicalUnits === null
        )
      ).toBe(true);
      expect(result.coverage.unknownDays).toBe(expected);
      expect(result.consumption.observedCanonicalUnits).toBeNull();
    }
  });

  it.each<Partial<PharmacyDemandEvidenceReaderInput>>([
    { organizationId: '' },
    { branchId: ' ' },
    { medicineId: '' },
    { organizationId: 'x'.repeat(129) },
    { branchId: 'x'.repeat(129) },
    { medicineId: 'x'.repeat(129) },
    { originDate: '2024-03-09' },
    { originDate: '2024-03-08' },
    { originDate: '2024-06-08' },
    { horizonDays: 0 },
    { horizonDays: -1 },
    { horizonDays: 1.5 },
    { horizonDays: 367 },
    { method: 'unsupported' as PharmacyDemandEvidenceReaderInput['method'] },
    { historyStartDate: '2024-02-30' },
    { originDate: '' },
    { historyStartDate: '9999-12-29', originDate: '9999-12-31' },
  ])('rejects invalid input %j before querying', async (overrides) => {
    const f = fixture();
    await expect(f.read(overrides)).rejects.toBeInstanceOf(RangeError);
    expect(f.pharmacyBranch.findFirst).not.toHaveBeenCalled();
  });

  it('rejects invalid read time and branch outside the authorized set before querying', async () => {
    const f = fixture();
    await expect(f.read({}, at('invalid'))).rejects.toThrow('valid read instant');
    await expect(f.read({ authorizedBranchIds: [] })).rejects.toThrow('outside authorized scope');
    await expect(f.read({ authorizedBranchIds: ['other'] })).rejects.toThrow(
      'outside authorized scope'
    );
    expect(f.pharmacyBranch.findFirst).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { ...branch, id: 'other' },
    { ...branch, organizationId: 'other' },
    { ...branch, active: false },
  ])('refuses missing, foreign or inactive branch %j', async (row) => {
    const f = fixture();
    f.pharmacyBranch.findFirst.mockResolvedValue(row);
    await expect(f.read()).rejects.toThrow('outside active authorized scope');
    expect(f.medicine.findFirst).not.toHaveBeenCalled();
  });

  it.each([null, { ...medicine, id: 'other' }, { ...medicine, organizationId: 'other' }])(
    'refuses missing or foreign medicine %j',
    async (row) => {
      const f = fixture();
      f.medicine.findFirst.mockResolvedValue(row);
      await expect(f.read()).rejects.toThrow('outside organization scope');
      expect(f.pharmacySaleLine.findMany).not.toHaveBeenCalled();
    }
  );

  it('accepts 128-character scope IDs', async () => {
    const f = fixture();
    const max = {
      organizationId: 'o'.repeat(128),
      branchId: 'b'.repeat(128),
      medicineId: 'm'.repeat(128),
    };
    f.pharmacyBranch.findFirst.mockResolvedValue({
      id: max.branchId,
      organizationId: max.organizationId,
      active: true,
    });
    f.medicine.findFirst.mockResolvedValue({
      id: max.medicineId,
      organizationId: max.organizationId,
    });
    expect((await f.read({ ...max, authorizedBranchIds: [max.branchId] })).scope).toEqual(max);
  });

  it('admits exactly 10,000 rows from each source and refuses overflow instead of truncating', async () => {
    const lines = Array.from({ length: 10_000 }, (_, i) => line(String(i), 0));
    const events = Array.from({ length: 10_000 }, (_, i) => stockout(String(i)));
    // All 20,000 rows use just two instants on the same clock. Avoid repeating
    // Intl formatting in this row-count test; the timing tests use the real clock directly.
    const realShopDay = businessDay.pharmacyBusinessDay;
    const datesByInstant = new Map<number, string>();
    let result: Awaited<ReturnType<typeof readPharmacyDemandEvidence>>;
    {
      const clock = vi
        .spyOn(businessDay, 'pharmacyBusinessDay')
        .mockImplementation((config, date) => {
          if (!date) return realShopDay(config);
          const key = date.getTime();
          const cached = datesByInstant.get(key);
          if (cached !== undefined) return cached;
          const label = realShopDay(config, date);
          datesByInstant.set(key, label);
          return label;
        });
      try {
        result = await fixture(lines, events).read();
      } finally {
        clock.mockRestore();
      }
    }
    expect(result.consumption.observedCanonicalUnits).toBe(0);
    expect(result.coverage).toMatchObject({
      sourceLineRows: 10_000,
      sourceStockoutRows: 10_000,
      qualifyingLineCount: 10_000,
    });
    expect(result.days[1]?.stockoutEventCount).toBe(10_000);
    const excess = fixture([...lines, line('extra')]);
    await expect(excess.read()).rejects.toThrow('Consumption row limit exceeded');
    expect(excess.unfulfilledDemandEvent.findMany).not.toHaveBeenCalled();
    await expect(fixture([], [...events, stockout('extra')]).read()).rejects.toThrow(
      'Stockout row limit exceeded'
    );
  });

  it('excludes each mismatched scope, non-completed sale, and ineligible stockout', async () => {
    const lines = [
      { ...line('a'), organizationId: 'other' },
      { ...line('b'), branchId: 'other' },
      { ...line('c'), medicineId: 'other' },
      { ...line('d'), sale: { ...line('d').sale, organizationId: 'other' } },
      { ...line('e'), sale: { ...line('e').sale, branchId: 'other' } },
      { ...line('f'), sale: { ...line('f').sale, status: 'VOIDED' } },
    ];
    const events = [
      { ...stockout('a'), organizationId: 'other' },
      { ...stockout('b'), branchId: 'other' },
      { ...stockout('c'), requestedMedicineId: 'other' },
      { ...stockout('d'), reason: 'OTHER' },
      stockout('e', '2024-03-13T00:00:00.001Z'),
      stockout('f', '2024-03-12T00:00:00Z'),
    ];
    const result = await fixture(lines, events).read();
    expect(result.coverage).toMatchObject({
      excludedLineCount: 6,
      excludedStockoutCount: 6,
      qualifyingLineCount: 0,
      censoredDays: 0,
    });
    expect(result.consumption.observedCanonicalUnits).toBeNull();
  });

  it('counts missing timestamps and labels, and includes only facts known by the cutoff', async () => {
    const noLabel = line('no-label');
    noLabel.sale.businessDate = null;
    const noCompletion = line('no-completion');
    noCompletion.sale.completedAt = null;
    const exact = line('exact', 3);
    exact.sale.updatedAt = readAt;
    const late = line('late', 99);
    late.sale.updatedAt = at('2024-03-13T00:00:00.001Z');
    const outside = line('outside', 99);
    outside.sale.businessDate = at('2024-03-12');
    outside.sale.completedAt = at('2024-03-12');
    const labelOnly = {
      ...outside,
      id: 'label-only',
      sale: { ...outside.sale, businessDate: at('2024-03-11') },
    };
    const result = await fixture([noLabel, noCompletion, exact, late, outside, labelOnly]).read();
    expect(result.coverage).toMatchObject({
      excludedLineCount: 3,
      missingBusinessDateLineCount: 1,
      missingCompletedAtLineCount: 1,
      factsAfterReadAtLineCount: 1,
      factsAtOrAfterOriginLineCount: 2,
      qualifyingLineCount: 3,
    });
    expect(result.days[1]?.observedCanonicalUnits).toBe(5);
    expect(result.consumption.observedCanonicalUnits).toBe(102);
    const cutoff = at('2024-03-10T09:00:00Z');
    const cutoffResult = await fixture(
      [],
      [stockout('exact'), stockout('late', '2024-03-10T09:00:00.001Z')]
    ).read({}, cutoff);
    expect(cutoffResult.days[1]?.stockoutEventCount).toBe(1);
    expect(cutoffResult.coverage.excludedStockoutCount).toBe(1);
  });

  it('rejects duplicate source identities and malformed dates', async () => {
    await expect(fixture([line('same'), line('same')]).read()).rejects.toThrow(
      'Duplicate consumption source line'
    );
    await expect(fixture([], [stockout('same'), stockout('same')]).read()).rejects.toThrow(
      'Duplicate stockout source event'
    );
    await expect(fixture([{ ...line('a'), createdAt: at('invalid') }]).read()).rejects.toThrow(
      'Invalid source timestamp'
    );
    await expect(fixture([], [stockout('a', 'invalid')]).read()).rejects.toThrow(
      'Invalid source timestamp'
    );
    const mislabeled = line('label');
    mislabeled.sale.businessDate = at('2024-03-10T00:00:00.001Z');
    await expect(fixture([mislabeled]).read()).rejects.toThrow(
      'Expected a stored business-date label'
    );
    await expect(fixture().read({ dayEnd: [{ from: '2024-03-10', hour: 7 }] })).rejects.toThrow(
      'midnight to 06:00'
    );
  });

  it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid frozen units %s',
    async (units) => {
      await expect(fixture([line('a', units)]).read()).rejects.toThrow(
        'non-negative safe integers'
      );
    }
  );

  it('checks safe integer totals both within and across days', async () => {
    const max = line('max', Number.MAX_SAFE_INTEGER);
    expect((await fixture([max]).read()).consumption.observedCanonicalUnits).toBe(
      Number.MAX_SAFE_INTEGER
    );
    await expect(fixture([max, line('next', 1)]).read()).rejects.toThrow(
      'non-negative safe integers'
    );
    const next = line('next', 1);
    next.sale.businessDate = at('2024-03-11');
    next.sale.completedAt = at('2024-03-11T05:00:00Z');
    await expect(fixture([max, next]).read()).rejects.toThrow('non-negative safe integers');
  });
});
