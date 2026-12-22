import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import type { Prisma } from '@/generated/prisma/client';
import { ELIGIBLE_DEMAND_EVENT } from './demand-event-eligibility';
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
    medicine: {
      findMany: vi.fn(async () => [
        { id: 'med-amx', ...salts('Amoxicillin') },
        { id: 'med-pcm', ...salts('Paracetamol') },
      ]),
    },
    $queryRaw: vi
      .fn<(sql: Prisma.Sql) => Promise<unknown[]>>()
      .mockResolvedValueOnce([
        {
          id: 'e1',
          branchId: 'b1',
          requestedMedicineId: 'med-pcm',
          estimatedValueMinor: 50_000,
          recoveredSaleLineId: 'line-1',
        },
        {
          id: 'e2',
          branchId: 'b1',
          requestedMedicineId: 'med-pcm',
          estimatedValueMinor: 30_000,
          recoveredSaleLineId: null,
        },
        {
          id: 'e3',
          branchId: 'b2',
          requestedMedicineId: 'med-amx',
          estimatedValueMinor: 120_000,
          recoveredSaleLineId: 'line-2',
        },
        {
          id: 'e4',
          branchId: 'b2',
          requestedMedicineId: null,
          estimatedValueMinor: null,
          recoveredSaleLineId: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 'e1',
          branchId: 'b1',
          recoveredSaleLineId: 'line-1',
          createdAt: new Date('2026-11-02'),
        },
        {
          id: 'e3',
          branchId: 'b2',
          recoveredSaleLineId: 'line-2',
          createdAt: new Date('2026-11-02'),
        },
      ])
      .mockResolvedValueOnce([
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
    expect(db.$queryRaw).toHaveBeenCalledTimes(3);
    const [[events], [oldest], [lines]] = db.$queryRaw.mock.calls;
    const scope = ['org-1', 'b1', 'b2'];
    const eligibility = ['UNKNOWN', '{"source":"COUNTER_NO_MATCH_AUTOMATIC"}'];
    for (const query of [events, oldest]) {
      expect(query.sql).toContain('"organizationId" = ?');
      expect(query.sql).toContain('"branchId" IN (?,?)');
      expect(query.sql.split('ORDER BY')[0]).toContain(ELIGIBLE_DEMAND_EVENT.sql);
    }
    expect(events.values).toEqual([
      ...scope,
      new Date('2026-11-01T00:00:00Z'),
      new Date('2026-11-16T00:00:00Z'),
      ...eligibility,
      20_001,
    ]);
    expect(events.sql).toMatch(/ORDER BY "createdAt", id\s+LIMIT \?\s*$/);
    // Attribution uses the same eligibility across all dates, before selecting a single claim.
    expect(oldest.sql).toContain('DISTINCT ON ("branchId", "recoveredSaleLineId")');
    expect(oldest.sql).toContain('ORDER BY "branchId", "recoveredSaleLineId", "createdAt", id');
    expect(oldest.values).toEqual([...scope, 'line-1', 'line-2', ...eligibility]);
    expect(lines.values).toEqual(['org-1', 'b1', 'b2', 'line-1', 'line-2']);
    expect(db.medicine.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: 'org-1', id: { in: ['med-pcm', 'med-amx'] } },
      })
    );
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
    expect(report.definitions.estimatedLost).toContain('requests staff recorded at the counter');
    expect(report.definitions.estimatedLost).toContain('business days at each branch');
    expect(report.definitions.estimatedLost).toContain(
      'Unreviewed automatic search misses and stock holds are excluded'
    );
  });

  it('uses the extra eligible row only to mark the report as truncated', async () => {
    const db = fixtureDb();
    const events = Array.from({ length: 20_000 }, (_, index) => ({
      id: String(index),
      branchId: 'b1',
      requestedMedicineId: null,
      estimatedValueMinor: 1,
      recoveredSaleLineId: null,
    }));
    const overflow = {
      id: 'overflow',
      branchId: 'b1',
      requestedMedicineId: 'overflow-med',
      estimatedValueMinor: null,
      recoveredSaleLineId: 'overflow-line',
    };
    db.$queryRaw
      .mockReset()
      .mockResolvedValueOnce(events)
      .mockResolvedValueOnce([...events, overflow]);
    const filters = { branchIds: ['b1'], from: '2026-11-01', to: '2026-11-15' };
    const full = await readLostSalesRecovery(db as never, 'org-1', filters);
    expect(full.truncated).toBe(false);
    const partial = await readLostSalesRecovery(db as never, 'org-1', filters);
    expect(partial).toMatchObject({
      truncated: true,
      missingEstimates: 0,
      totals: { events: 20_000, estimatedLostMinor: 20_000 },
    });
    expect(partial.totals).toEqual(full.totals);
    expect(db.$queryRaw).toHaveBeenCalledTimes(2);
    expect(db.medicine.findMany).not.toHaveBeenCalled();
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
      db.$queryRaw.mockReset().mockResolvedValueOnce([]);
      await readLostSalesRecovery(
        db as never,
        'org-1',
        { branchIds: ['b1'], from: '2026-11-01', to: '2026-11-15' },
        timeZone
      );
      const [{ sql, values }] = db.$queryRaw.mock.calls[0]!;
      expect(sql).toContain('"createdAt">=? AND "createdAt"<?');
      expect(values.slice(0, 2)).toEqual(['org-1', 'b1']);
      return { gte: values[2] as Date, lt: values[3] as Date };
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

    it('uses separate windows for branches with different hours', async () => {
      const db = fixtureDb();
      db.$queryRaw.mockReset().mockResolvedValueOnce([]);
      await readLostSalesRecovery(
        db as never,
        'org-1',
        { branchIds: ['b1', 'b2'], from: '2026-11-01', to: '2026-11-15', dayEnds: { b2: 5 } },
        'Asia/Karachi'
      );
      const [{ sql, values }] = db.$queryRaw.mock.calls[0]!;
      const window = '("branchId" IN (?) AND "createdAt">=? AND "createdAt"<?)';
      expect(sql).toContain(`(${window} OR ${window})`);
      expect(values.slice(0, 9)).toEqual([
        'org-1',
        'b1',
        'b2',
        'b1',
        new Date('2026-10-31T19:00:00Z'),
        new Date('2026-11-15T19:00:00Z'),
        'b2',
        new Date('2026-11-01T00:00:00Z'),
        new Date('2026-11-16T00:00:00Z'),
      ]);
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
