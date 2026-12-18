import { beforeEach, describe, expect, it, vi } from 'vitest';

const commandCentre = vi.hoisted(() => vi.fn());
vi.mock('./reports', () => ({ readPharmacyOwnerCommandCentre: commandCentre }));
import { readPharmacyBranchComparison } from './branch-comparison';

function demandQuery(branchId: string, from: string, to: string) {
  return expect.objectContaining({
    values: [
      branchId,
      new Date(from),
      new Date(to),
      'UNKNOWN',
      '{"source":"COUNTER_NO_MATCH_AUTOMATIC"}',
    ],
  });
}

describe('pharmacy branch comparison', () => {
  beforeEach(() => commandCentre.mockReset());

  it('matches branch fixtures and keeps estimated demand explicit', async () => {
    commandCentre
      .mockResolvedValueOnce({
        metrics: {
          salesMinor: 10_000,
          marginMinor: 2_500,
          expiryValueMinor30: 900,
          khataAgingMinor: 400,
        },
      })
      .mockResolvedValueOnce({
        metrics: {
          salesMinor: 20_000,
          marginMinor: 6_000,
          expiryValueMinor30: 300,
          khataAgingMinor: 100,
        },
      });
    const $queryRaw = vi
      .fn()
      .mockResolvedValueOnce([{ events: BigInt(3), estimatedValueMinor: BigInt(1_200) }])
      .mockResolvedValueOnce([{ events: BigInt(1), estimatedValueMinor: null }]);
    const result = await readPharmacyBranchComparison({ $queryRaw } as never, {
      branches: [
        { id: 'north', name: 'North' },
        { id: 'south', name: 'South' },
      ],
      from: '2026-10-01',
      to: '2026-10-07',
    });
    expect($queryRaw).toHaveBeenCalledTimes(2);
    for (const [index, branch] of ['north', 'south'].entries()) {
      expect($queryRaw).toHaveBeenNthCalledWith(
        index + 1,
        demandQuery(branch, '2026-10-01T00:00:00Z', '2026-10-08T00:00:00Z')
      );
    }
    expect(result.label).toBe('Estimate');
    expect(result.rows).toEqual([
      {
        branchId: 'north',
        branchName: 'North',
        salesMinor: 10_000,
        marginMinor: 2_500,
        lostDemandEstimateMinor: 1_200,
        lostDemandRecordedEvents: 3,
        expiryAtRiskMinor: 900,
        khataAgingMinor: 400,
      },
      {
        branchId: 'south',
        branchName: 'South',
        salesMinor: 20_000,
        marginMinor: 6_000,
        lostDemandEstimateMinor: null,
        lostDemandRecordedEvents: 1,
        expiryAtRiskMinor: 300,
        khataAgingMinor: 100,
      },
    ]);
    expect(commandCentre).toHaveBeenNthCalledWith(1, expect.anything(), {
      branchIds: ['north'],
      from: '2026-10-01',
      to: '2026-10-07',
    });
  });

  it('bounds lost demand by workspace midnights in both reads', async () => {
    commandCentre.mockResolvedValue({
      metrics: { salesMinor: 0, marginMinor: 0, expiryValueMinor30: 0, khataAgingMinor: 0 },
    });
    const $queryRaw = vi.fn().mockResolvedValue([{ events: BigInt(0), estimatedValueMinor: null }]);
    const result = await readPharmacyBranchComparison({ $queryRaw } as never, {
      branches: [{ id: 'north', name: 'North' }],
      from: '2026-10-01',
      to: '2026-10-07',
      timeZone: 'Asia/Karachi',
    });
    // 1–7 October on the Karachi clock: 19:00 UTC on 30 September to 19:00 UTC on 7 October.
    expect($queryRaw).toHaveBeenCalledWith(
      demandQuery('north', '2026-09-30T19:00:00.000Z', '2026-10-07T19:00:00.000Z')
    );
    const { sql } = $queryRaw.mock.calls[0]![0] as { sql: string };
    expect(sql).toContain(
      `"organizationId" = current_setting('app.current_organization_id', true)`
    );
    expect(sql).toContain('"branchId" = ?');
    expect(sql).toContain('"createdAt" >= ?::timestamp');
    expect(sql).toContain('"createdAt" < ?::timestamp');
    expect(sql).toContain('MKT_ORDER_RESERVATION');
    expect(sql).toContain('REFILL_SUBSCRIPTION_RESERVATION');
    expect(result.rows[0]).toMatchObject({
      lostDemandRecordedEvents: 0,
      lostDemandEstimateMinor: null,
    });
    expect(commandCentre).toHaveBeenCalledWith(expect.anything(), {
      branchIds: ['north'],
      from: '2026-10-01',
      to: '2026-10-07',
      timeZone: 'Asia/Karachi',
    });
  });
  it.each([false, true])(
    'keeps current position while selected demand dates are opt-in: %s',
    async (selected) => {
      commandCentre.mockResolvedValue({
        metrics: { salesMinor: 0, marginMinor: 0, expiryValueMinor30: 0, khataAgingMinor: 0 },
      });
      const $queryRaw = vi
        .fn()
        .mockResolvedValue([{ events: BigInt(1), estimatedValueMinor: BigInt(1200) }]);
      await readPharmacyBranchComparison({ $queryRaw } as never, {
        branches: [{ id: 'north', name: 'North', businessDayEndsAtHistory: 5 }],
        from: '2026-10-01',
        to: '2026-10-07',
        timeZone: 'Asia/Karachi',
        dashboardAt: new Date('2026-12-01T20:00:00Z'),
        ...(selected ? { dashboardDemandPeriod: true as const } : {}),
      });
      expect(commandCentre).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          from: '2026-12-01',
          to: '2026-12-01',
          branchIds: ['north'],
        })
      );
      expect($queryRaw).toHaveBeenCalledWith(
        demandQuery(
          'north',
          selected ? '2026-10-01T00:00:00Z' : '2026-12-01T00:00:00Z',
          selected ? '2026-10-08T00:00:00Z' : '2026-12-02T00:00:00Z'
        )
      );
    }
  );

  async function compareDemand(events: bigint, estimatedValueMinor: bigint) {
    commandCentre.mockResolvedValue({
      metrics: { salesMinor: 0, marginMinor: 0, expiryValueMinor30: 0, khataAgingMinor: 0 },
    });
    const $queryRaw = vi.fn().mockResolvedValue([{ events, estimatedValueMinor }]);
    return readPharmacyBranchComparison({ $queryRaw } as never, {
      branches: [{ id: 'north', name: 'North' }],
      from: '2026-10-01',
      to: '2026-10-07',
    });
  }

  it.each([0, 4_500_000_000])('preserves a recorded estimate of %i minor units', async (amount) => {
    const result = await compareDemand(BigInt(2), BigInt(amount));
    expect(result.rows[0]).toMatchObject({
      lostDemandRecordedEvents: 2,
      lostDemandEstimateMinor: amount,
    });
  });

  const unsafe = BigInt(Number.MAX_SAFE_INTEGER) + BigInt(1);
  it.each([
    { events: unsafe, estimatedValueMinor: BigInt(1) },
    { events: BigInt(1), estimatedValueMinor: unsafe },
  ])(
    'rejects unsafe demand totals (events=$events, estimate=$estimatedValueMinor)',
    async ({ events, estimatedValueMinor }) => {
      await expect(compareDemand(events, estimatedValueMinor)).rejects.toThrow(
        new RangeError('Report total exceeds supported precision.')
      );
    }
  );
});
