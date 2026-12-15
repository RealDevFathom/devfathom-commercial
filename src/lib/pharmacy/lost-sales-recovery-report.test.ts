import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { readLostSalesRecovery } from './lost-sales-recovery-report';

const salts = (...names: string[]) => ({
  strengths: names.map((name) => ({ ingredient: { name } })),
});

function fixtureDb() {
  return {
    pharmacyBranch: {
      findMany: async () => [
        { id: 'b1', name: 'Main' },
        { id: 'b2', name: 'Gulberg' },
      ],
    },
    unfulfilledDemandEvent: {
      findMany: async () => [
        {
          id: 'e1',
          createdAt: new Date('2026-11-02'),
          branchId: 'b1',
          requestedMedicineId: 'med-pcm',
          estimatedValueMinor: 50_000,
          recoveredSaleLineId: 'line-1',
          medicine: salts('Paracetamol'),
        },
        {
          id: 'e2',
          branchId: 'b1',
          requestedMedicineId: 'med-pcm',
          estimatedValueMinor: 30_000,
          recoveredSaleLineId: null,
          medicine: salts('Paracetamol'),
        },
        {
          id: 'e3',
          createdAt: new Date('2026-11-02'),
          branchId: 'b2',
          requestedMedicineId: 'med-amx',
          estimatedValueMinor: 120_000,
          recoveredSaleLineId: 'line-2',
          medicine: salts('Amoxicillin'),
        },
        {
          id: 'e4',
          branchId: 'b2',
          requestedMedicineId: null,
          estimatedValueMinor: null,
          recoveredSaleLineId: null,
          medicine: null,
        },
      ],
    },
    // The report reads recovered lines in one joined query (sale line + completed sale).
    $queryRaw: vi.fn(async () => [
      {
        id: 'line-1',
        branchId: 'b1',
        grossMinor: 48_000,
        discountMinor: 3_000,
        completedAt: new Date('2026-11-05'),
      },
      {
        id: 'line-2',
        branchId: 'b2',
        grossMinor: 20_000,
        discountMinor: 0,
        completedAt: new Date('2026-11-05'),
      },
    ]),
    pharmacyGoodsReceiptLine: {
      findMany: async () => [
        {
          branchId: 'b1',
          medicineId: 'med-pcm',
          goodsReceipt: { postedAt: new Date('2026-10-01'), supplier: { name: 'Old Distributor' } },
        },
        {
          branchId: 'b1',
          medicineId: 'med-pcm',
          goodsReceipt: { postedAt: new Date('2026-11-01'), supplier: { name: 'Muller & Phipps' } },
        },
        {
          branchId: 'b2',
          medicineId: 'med-amx',
          goodsReceipt: {
            postedAt: new Date('2026-11-02'),
            supplier: { name: 'United Distributors' },
          },
        },
      ],
    },
  };
}

describe('DEV-79 lost-sales recovery report', () => {
  it('matches the fixture totals by branch, salt and distributor', async () => {
    const db = fixtureDb();
    const report = await readLostSalesRecovery(db as never, 'org-1', {
      branchIds: ['b1', 'b2'],
      from: '2026-11-01',
      to: '2026-11-15',
    });
    // The where-shape of the old sale-line lookup is now the parameters of the one query.
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    const [query] = db.$queryRaw.mock.calls[0] as unknown as [{ values: unknown[] }];
    expect(query.values).toEqual(['org-1', 'b1', 'b2', 'line-1', 'line-2']);
    expect(report.totals).toEqual({
      estimatedLostMinor: 200_000,
      recoveredMinor: 65_000,
      netMinor: 135_000,
      events: 4,
      recoveredEvents: 2,
    });
    const pick = (rows: typeof report.byBranch) =>
      Object.fromEntries(
        rows.map((row) => [row.label, [row.estimatedLostMinor, row.recoveredMinor, row.netMinor]])
      );
    expect(pick(report.byBranch)).toEqual({
      Main: [80_000, 45_000, 35_000],
      Gulberg: [120_000, 20_000, 100_000],
    });
    expect(pick(report.bySalt)).toEqual({
      Paracetamol: [80_000, 45_000, 35_000],
      Amoxicillin: [120_000, 20_000, 100_000],
      'Unresolved salt': [0, 0, 0],
    });
    // The latest posted receipt names the distributor.
    expect(pick(report.byDistributor)).toEqual({
      'Muller & Phipps': [80_000, 45_000, 35_000],
      'United Distributors': [120_000, 20_000, 100_000],
      'Unknown distributor': [0, 0, 0],
    });
    expect(report).toMatchObject({
      estimated: true,
      truncated: false,
      missingEstimates: 1,
      policy: { requestExpiryDays: 14, recoveryWindowDays: 7 },
    });
  });

  it('refuses a scope wider than 90 days', async () => {
    await expect(
      readLostSalesRecovery(fixtureDb() as never, 'org-1', {
        branchIds: ['b1'],
        from: '2026-01-01',
        to: '2026-11-15',
      })
    ).rejects.toThrow('Use valid dates spanning at most 90 days');
  });

  describe('DEV-722 window on the organisation clock', () => {
    async function windowFor(timeZone: string | null | undefined) {
      const db = fixtureDb();
      const findMany = vi.fn(db.unfulfilledDemandEvent.findMany);
      db.unfulfilledDemandEvent.findMany = findMany;
      await readLostSalesRecovery(
        db as never,
        'org-1',
        { branchIds: ['b1'], from: '2026-11-01', to: '2026-11-15' },
        timeZone
      );
      return (
        findMany.mock.calls[0] as unknown as [{ where: { createdAt: { gte: Date; lt: Date } } }]
      )[0].where.createdAt;
    }
    const inside = (window: { gte: Date; lt: Date }, at: string) =>
      new Date(at) >= window.gte && new Date(at) < window.lt;

    it.each([undefined, null, 'UTC'])(
      'reads the same UTC-day window as before for a UTC organisation (%s)',
      async (timeZone) => {
        expect(await windowFor(timeZone)).toEqual({
          gte: new Date('2026-11-01T00:00:00.000Z'),
          lt: new Date('2026-11-16T00:00:00.000Z'),
        });
      }
    );

    it('reads Karachi days: shop midnight to shop midnight', async () => {
      const window = await windowFor('Asia/Karachi');
      expect(window).toEqual({
        gte: new Date('2026-10-31T19:00:00.000Z'),
        lt: new Date('2026-11-15T19:00:00.000Z'),
      });
      // 19:30 UTC on 31 Oct is 00:30 on 1 Nov in Karachi: counted on 1 Nov.
      expect(inside(window, '2026-10-31T19:30:00Z')).toBe(true);
      // 18:59 UTC on 31 Oct is 23:59 on 31 Oct in Karachi: before the window.
      expect(inside(window, '2026-10-31T18:59:00Z')).toBe(false);
      // 18:59 UTC on 15 Nov is 23:59 on 15 Nov in Karachi: the last day is included.
      expect(inside(window, '2026-11-15T18:59:00Z')).toBe(true);
      expect(inside(window, '2026-11-15T19:30:00Z')).toBe(false);
    });

    it('keeps the period as the picked days', async () => {
      const report = await readLostSalesRecovery(
        fixtureDb() as never,
        'org-1',
        { branchIds: ['b1'], from: '2026-11-01', to: '2026-11-15' },
        'Asia/Karachi'
      );
      expect(report.period).toEqual({ from: '2026-11-01', to: '2026-11-15' });
    });
  });
});
