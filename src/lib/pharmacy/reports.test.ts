import { describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import {
  PHARMACY_METRIC_CONTRACT,
  pharmacyReportCatalog,
  moneyCountsFromRow,
  readPharmacyOwnerCommandCentre,
  validatePharmacyReportFilters,
} from './reports';

describe('PH-RPT metric contract', () => {
  it('defines a source, scope, permission, and drill-through for every asserted metric', () => {
    expect(PHARMACY_METRIC_CONTRACT).toHaveLength(24);
    for (const metric of PHARMACY_METRIC_CONTRACT) {
      expect(metric.key).toBeTruthy();
      expect(metric.definition).toBeTruthy();
      expect(metric.scope).toBeTruthy();
      expect(metric.permission).toMatch(/^(reports:operational|reports:financial)$/);
      if (metric.source) expect(metric.drillThrough).toMatch(/^\//);
    }
  });

  it('opens operational sales details and the visual gross profit report', () => {
    const link = (key: string) =>
      PHARMACY_METRIC_CONTRACT.find((metric) => metric.key === key)?.drillThrough;
    expect(link('salesMinor')).toBe('/pharmacy/reports/operations?section=sales');
    expect(link('marginMinor')).toBe('/pharmacy/reports?section=profit');
  });

  it.each([30, 60, 90, 180])(
    'drills expiry value within %i days into the expiry board filtered to that window',
    (days) => {
      const metric = PHARMACY_METRIC_CONTRACT.find(
        (item) => item.key === `expiryValueMinor${days}`
      );
      expect(metric?.definition).toContain(
        `active batches that expire in less than ${days} days from now`
      );
      expect(metric?.definition).toContain('excludes expired stock');
      expect(metric?.definition).toContain('available units on hand by the recorded unit cost');
      expect(metric?.definition).not.toMatch(/\b(?:AVAILABLE|ACTIVE|disposition)\b/);
      expect(metric?.drillThrough).toBe(`/pharmacy/inventory/expiry?within=${days}`);
    }
  );

  it('catalog references only declared metrics', () => {
    const keys = new Set(PHARMACY_METRIC_CONTRACT.map((metric) => metric.key));
    for (const report of pharmacyReportCatalog()) {
      expect(report.metrics.every((metric) => keys.has(metric))).toBe(true);
    }
  });

  it('sums applied cash tender amounts without subtracting change twice', async () => {
    const queryRaw = vi.fn().mockResolvedValue([]);
    const count = vi.fn().mockResolvedValue(0);
    await readPharmacyOwnerCommandCentre(
      {
        $queryRaw: queryRaw,
        pharmacyRecallNotice: { count },
        pharmacySupplierClaim: { count },
        pharmacyReceivingException: { count },
        branchRegulatoryProfile: { count },
      } as never,
      { branchIds: ['branch_1'], from: '2026-09-04', to: '2026-09-04' }
    );

    const moneyQuery = queryRaw.mock.calls[0]?.[0] as { strings: readonly string[] };
    const sql = moneyQuery.strings.join('?');
    expect(sql).toContain('SUM(t."amountMinor")');
    expect(sql).not.toContain('SUM(t."amountMinor" - COALESCE(t."changeGivenMinor",0))');
  });

  it('reports cash variance as unavailable, not zero, when the period has no final close (DEV-733)', async () => {
    const queryRaw = vi.fn().mockResolvedValue([]);
    const count = vi.fn().mockResolvedValue(0);
    const result = await readPharmacyOwnerCommandCentre(
      {
        $queryRaw: queryRaw,
        pharmacyRecallNotice: { count },
        pharmacySupplierClaim: { count },
        pharmacyReceivingException: { count },
        branchRegulatoryProfile: { count },
      } as never,
      { branchIds: ['branch_1'], from: '2026-09-04', to: '2026-09-04' }
    );

    expect(result.metrics.cashVarianceMinor).toBeNull();
    const sql = (queryRaw.mock.calls[0]?.[0] as { strings: readonly string[] }).strings.join('?');
    expect(sql).toContain('(SELECT SUM(c."cashVarianceMinor") FROM "pharmacy_daily_closes" c');
    expect(sql).not.toContain('COALESCE((SELECT SUM(c."cashVarianceMinor")');
  });

  it('counts pharmacist coverage only during the qualified person validity window', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-29T12:00:00.000Z'));
    try {
      const queryRaw = vi.fn().mockResolvedValue([]);
      const count = vi.fn().mockResolvedValue(0);

      await readPharmacyOwnerCommandCentre(
        {
          $queryRaw: queryRaw,
          pharmacyRecallNotice: { count },
          pharmacySupplierClaim: { count },
          pharmacyReceivingException: { count },
          branchRegulatoryProfile: { count },
        } as never,
        { branchIds: ['branch_1'], from: '2026-10-29', to: '2026-10-29' }
      );

      expect(count).toHaveBeenLastCalledWith({
        where: {
          branchId: { in: ['branch_1'] },
          effectiveFrom: { lte: new Date('2026-10-29T12:00:00.000Z') },
          OR: [
            { effectiveTo: null },
            { effectiveTo: { gt: new Date('2026-10-29T12:00:00.000Z') } },
          ],
          qualifiedPersonValidFrom: { lte: new Date('2026-10-29T12:00:00.000Z') },
          qualifiedPersonValidTo: { gte: new Date('2026-10-29T00:00:00.000Z') },
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports overdue Khata principal net of payments for the selected branches', async () => {
    const queryRaw = vi
      .fn()
      .mockImplementation(async (query: { strings: readonly string[] }) =>
        query.strings.join('?').includes('FROM "pharmacy_khata_events" charge')
          ? [{ value: BigInt(4250) }]
          : []
      );
    const count = vi.fn().mockResolvedValue(0);
    const result = await readPharmacyOwnerCommandCentre(
      {
        $queryRaw: queryRaw,
        pharmacyRecallNotice: { count },
        pharmacySupplierClaim: { count },
        pharmacyReceivingException: { count },
        branchRegulatoryProfile: { count },
      } as never,
      { branchIds: ['branch_1'], from: '2026-09-04', to: '2026-09-04' }
    );

    expect(result.metrics.khataAgingMinor).toBe(4_250);
    const khataQuery = queryRaw.mock.calls.find(([query]) =>
      (query as { strings: readonly string[] }).strings
        .join('?')
        .includes('FROM "pharmacy_khata_events" charge')
    )?.[0] as { strings: readonly string[]; values: unknown[] };
    const sql = khataQuery.strings.join('?');
    expect(sql).toContain('charge."amountMinor"::bigint-COALESCE(payments.paid,0)');
    expect(sql).toContain(')::bigint AS value');
    expect(sql).toContain(`charge."kind"='CHARGE' AND charge."dueAt"<=CURRENT_TIMESTAMP`);
    expect(khataQuery.values).toEqual(['branch_1', 'branch_1']);
  });

  it('re-opens charges for dishonoured cheques so aging matches the Khata balance', async () => {
    const queryRaw = vi.fn().mockResolvedValue([]);
    const count = vi.fn().mockResolvedValue(0);
    await readPharmacyOwnerCommandCentre(
      {
        $queryRaw: queryRaw,
        pharmacyRecallNotice: { count },
        pharmacySupplierClaim: { count },
        pharmacyReceivingException: { count },
        branchRegulatoryProfile: { count },
      } as never,
      { branchIds: ['branch_1'], from: '2026-09-04', to: '2026-09-04' }
    );

    const sql = queryRaw.mock.calls
      .map(([query]) => (query as { strings: readonly string[] }).strings.join('?'))
      .find((text) => text.includes('FROM "pharmacy_khata_events" charge'));
    expect(sql).toContain(`e."kind" IN ('PAYMENT','DISHONOURED_CHEQUE')`);
    // A dishonour of a payment re-opens that payment's charge.
    expect(sql).toContain('COALESCE(bounced."settlesChargeId", e."settlesChargeId") AS "chargeId"');
    expect(sql).toContain(`CASE WHEN "kind"='PAYMENT' THEN amount ELSE -amount END`);
    // A dishonour linked to no charge is still owed and counts as overdue.
    expect(sql).toContain(`s."kind"='DISHONOURED_CHEQUE' AND NOT EXISTS`);
    expect(sql).toContain('+(SELECT owed FROM unlinked))::bigint AS value');
  });

  it('adds branch-scoped bigint results above the PostgreSQL integer limit', async () => {
    const queryRaw = vi.fn().mockImplementation(async (query: { strings: readonly string[] }) => {
      const sql = query.strings.join('?');
      if (sql.includes("current_setting('app.current_branch_id'"))
        return [{ branchId: 'original' }];
      if (sql.includes('FROM "pharmacy_khata_events" charge'))
        return [{ value: BigInt(1500000000) }];
      return [];
    });
    const count = vi.fn().mockResolvedValue(0);
    const result = await readPharmacyOwnerCommandCentre(
      {
        $queryRaw: queryRaw,
        pharmacyRecallNotice: { count },
        pharmacySupplierClaim: { count },
        pharmacyReceivingException: { count },
        branchRegulatoryProfile: { count },
      } as never,
      { branchIds: ['branch_1', 'branch_2'], from: '2026-09-04', to: '2026-09-04' }
    );

    expect(result.metrics.khataAgingMinor).toBe(3_000_000_000);
    const configs = queryRaw.mock.calls.filter(([query]) =>
      (query as { strings: readonly string[] }).strings
        .join('?')
        .includes("set_config('app.current_branch_id'")
    );
    expect(configs.map(([query]) => (query as { values: unknown[] }).values[0])).toEqual([
      'branch_1',
      'branch_2',
      'original',
    ]);
  });
});

// Query-shape regressions follow the existing cash-tender test seam.
// These inspect generated SQL; they do not execute PostgreSQL aggregates.
describe('PH-RPT aggregate corrections', () => {
  it('identifies the safety queue as organization-wide without branch attribution', async () => {
    const queryRaw = vi.fn().mockResolvedValue([]);
    const count = vi.fn().mockResolvedValue(0);
    const result = await readPharmacyOwnerCommandCentre(
      {
        $queryRaw: queryRaw,
        pharmacyRecallNotice: { count },
        pharmacySupplierClaim: { count },
        pharmacyReceivingException: { count },
        branchRegulatoryProfile: { count },
      } as never,
      { branchIds: ['branch_1'], from: '2026-09-04', to: '2026-09-04' }
    );
    expect(result.metricScopes.safetyQueue).toBe('organization');
    const safetyQuery = queryRaw.mock.calls.find(([query]) =>
      (query as { strings: readonly string[] }).strings
        .join('?')
        .includes('pharmacy_pharmacist_review_items')
    )?.[0] as { strings: readonly string[]; values: unknown[] };
    expect(safetyQuery.strings.join('?')).not.toContain('branchId');
    expect(safetyQuery.values).toEqual([]);
  });

  it('counts pharmacist reviews with the same pending rule as the dashboard tile (DEV-1071)', async () => {
    const queryRaw = vi.fn().mockResolvedValue([]);
    const count = vi.fn().mockResolvedValue(0);
    await readPharmacyOwnerCommandCentre(
      {
        $queryRaw: queryRaw,
        pharmacyRecallNotice: { count },
        pharmacySupplierClaim: { count },
        pharmacyReceivingException: { count },
        branchRegulatoryProfile: { count },
      } as never,
      { branchIds: ['branch_1'], from: '2026-09-04', to: '2026-09-04' }
    );
    const safetyQuery = queryRaw.mock.calls
      .map(([query]) => (query as { strings: readonly string[] }).strings.join('?'))
      .find((text) => text.includes('pharmacy_pharmacist_review_items'));
    // Refused or overridden reviews on removed or finished bills are not pending; the same
    // function decides the dashboard approvals tile (clinicalReviewScope).
    expect(safetyQuery).toContain('pharmacy_rx_review_pending(i."organizationId", i."id")');
    expect(safetyQuery).not.toContain(`d."kind"='SIGN'`);
  });

  async function captureQueries() {
    const queryRaw = vi.fn().mockResolvedValue([]);
    const count = vi.fn().mockResolvedValue(0);
    await readPharmacyOwnerCommandCentre(
      {
        $queryRaw: queryRaw,
        pharmacyRecallNotice: { count },
        pharmacySupplierClaim: { count },
        pharmacyReceivingException: { count },
        branchRegulatoryProfile: { count },
      } as never,
      { branchIds: ['branch_1', 'branch_2'], from: '2026-09-04', to: '2026-09-04' }
    );
    return queryRaw.mock.calls.map(([query]) => {
      const statement = query as { strings: readonly string[]; values: unknown[] };
      return { sql: statement.strings.join('?'), values: statement.values };
    });
  }

  it('counts each open signal once and only signals with a linked requisition as recommended', async () => {
    const queries = await captureQueries();
    const { sql, values } = queries.find(({ sql }) =>
      sql.includes('FROM "pharmacy_stock_signals" s')
    )!;
    expect(sql).toContain('COUNT(*)::int AS "open"');
    expect(sql).not.toContain('JOIN "pharmacy_stock_signal_actions"');
    expect(sql).toContain(
      'COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM "pharmacy_stock_signal_actions" a'
    );
    expect(sql).toContain('a."organizationId"=s."organizationId"');
    expect(sql).toContain('a."branchId"=s."branchId"');
    expect(sql).toContain('a."signalId"=s."id"');
    expect(sql).toContain(`a."kind"='DRAFT_REQUISITION' AND a."requisitionId" IS NOT NULL`);
    expect(sql).toContain(
      `FROM "pharmacy_stock_signals" s WHERE s."branchId" IN (?,?) AND s."status" IN ('OPEN','ACKNOWLEDGED','SNOOZED')`
    );
    expect(values).toEqual(['branch_1', 'branch_2']);
  });

  // DEV-729: a zero must not read as "all fine" when nothing was ever calculated.
  async function stockMetrics(branchIds: string[], evaluatedBranches: number | null) {
    const queryRaw = vi.fn().mockImplementation(async (query: { strings: readonly string[] }) => {
      const sql = query.strings.join('?');
      if (sql.includes('AS "evaluatedBranches"'))
        return evaluatedBranches == null ? [] : [{ evaluatedBranches }];
      if (sql.includes('FROM "pharmacy_stock_signals" s')) return [{ open: 0, recommended: 0 }];
      return [];
    });
    const count = vi.fn().mockResolvedValue(0);
    const result = await readPharmacyOwnerCommandCentre(
      {
        $queryRaw: queryRaw,
        pharmacyRecallNotice: { count },
        pharmacySupplierClaim: { count },
        pharmacyReceivingException: { count },
        branchRegulatoryProfile: { count },
      } as never,
      { branchIds, from: '2026-09-04', to: '2026-09-04' }
    );
    const evidence = queryRaw.mock.calls
      .map(([query]) => query as { strings: readonly string[]; values: unknown[] })
      .find((query) => query.strings.join('?').includes('AS "evaluatedBranches"'));
    return { metrics: result.metrics, evidence };
  }

  it('reads signal evidence across every status for the selected branches', async () => {
    const { evidence } = await stockMetrics(['branch_1', 'branch_2'], 2);
    const sql = evidence!.strings.join('?');
    expect(sql).toContain(
      'COUNT(DISTINCT h."branchId")::int AS "evaluatedBranches" FROM "pharmacy_stock_signals" h WHERE h."branchId" IN (?,?)'
    );
    expect(sql).not.toContain('"status"');
    expect(evidence!.values).toEqual(['branch_1', 'branch_2']);
  });

  it('reports stock signals and recommended orders as unknown when never calculated', async () => {
    const { metrics } = await stockMetrics(['branch_1'], 0);
    expect(metrics.openStockSignals).toBeNull();
    expect(metrics.recommendedOrders).toBeNull();
  });

  it('reports them as unknown when the evidence read returns no row', async () => {
    const { metrics } = await stockMetrics(['branch_1'], null);
    expect(metrics.openStockSignals).toBeNull();
    expect(metrics.recommendedOrders).toBeNull();
  });

  it('reports them as unknown when only some selected branches were calculated', async () => {
    const { metrics } = await stockMetrics(['branch_1', 'branch_2'], 1);
    expect(metrics.openStockSignals).toBeNull();
    expect(metrics.recommendedOrders).toBeNull();
  });

  it('reports a real zero once every selected branch has been calculated', async () => {
    const { metrics } = await stockMetrics(['branch_1', 'branch_2'], 2);
    expect(metrics.openStockSignals).toBe(0);
    expect(metrics.recommendedOrders).toBe(0);
  });

  it('reads a 3,000,000,000 paisa total as a plain number, not a 32-bit overflow', async () => {
    expect(
      moneyCountsFromRow({
        salesMinor: BigInt(3_000_000_000),
        marginMinor: '1200000000',
        cashMinor: BigInt(3_000_000_000),
        refundsMinor: BigInt(0),
        cashVarianceMinor: null,
      })
    ).toEqual({
      salesMinor: 3_000_000_000,
      marginMinor: 1_200_000_000,
      cashMinor: 3_000_000_000,
      refundsMinor: 0,
      cashVarianceMinor: null,
    });
    expect(() =>
      moneyCountsFromRow({
        salesMinor: BigInt('1152921504606846976'),
        marginMinor: null,
        cashMinor: null,
        refundsMinor: null,
        cashVarianceMinor: null,
      })
    ).toThrow(/too large/);
    // The command centre sums in bigint, so nothing above 21,474,836.47 PKR is cut off.
    const queryRaw = vi.fn().mockImplementation(async (query: { strings: readonly string[] }) => {
      const sql = query.strings.join('?');
      if (sql.includes('AS "salesMinor"'))
        return [
          {
            salesMinor: BigInt(3_000_000_000),
            marginMinor: null,
            cashMinor: BigInt(3_000_000_000),
            refundsMinor: BigInt(0),
            cashVarianceMinor: null,
          },
        ];
      if (sql.includes('AS "evaluatedBranches"')) return [{ evaluatedBranches: 1 }];
      return [];
    });
    const result = await readPharmacyOwnerCommandCentre(
      {
        $queryRaw: queryRaw,
        pharmacyRecallNotice: { count: vi.fn().mockResolvedValue(0) },
        pharmacySupplierClaim: { count: vi.fn().mockResolvedValue(0) },
        pharmacyReceivingException: { count: vi.fn().mockResolvedValue(0) },
        branchRegulatoryProfile: { count: vi.fn().mockResolvedValue(0) },
      } as never,
      { branchIds: ['branch_1'], from: '2026-09-04', to: '2026-09-04' }
    );
    expect(result.metrics.salesMinor).toBe(3_000_000_000);
    expect(result.metrics.cashMinor).toBe(3_000_000_000);
    const moneySql = queryRaw.mock.calls
      .map(([q]) => (q as { strings: readonly string[] }).strings.join('?'))
      .find((sql) => sql.includes('AS "salesMinor"'))!;
    expect(moneySql).not.toMatch(/::int AS "(cash|refunds|cashVariance|sales|margin)Minor"/);
    expect(moneySql).toContain('::bigint AS "cashMinor"');
  });

  it('skips a reopened close when it works out the cash shortage', async () => {
    const queryRaw = vi.fn().mockResolvedValue([]);
    await readPharmacyOwnerCommandCentre(
      {
        $queryRaw: queryRaw,
        pharmacyRecallNotice: { count: vi.fn().mockResolvedValue(0) },
        pharmacySupplierClaim: { count: vi.fn().mockResolvedValue(0) },
        pharmacyReceivingException: { count: vi.fn().mockResolvedValue(0) },
        branchRegulatoryProfile: { count: vi.fn().mockResolvedValue(0) },
      } as never,
      { branchIds: ['branch_1'], from: '2026-09-04', to: '2026-09-04' }
    );
    const moneySql = queryRaw.mock.calls
      .map(([q]) => (q as { strings: readonly string[] }).strings.join('?'))
      .find((sql) => sql.includes('"cashVarianceMinor"'))!;
    expect(moneySql).toContain('"pharmacy_day_reopens" reopen');
  });

  it('on the dashboard names the branches not calculated yet and still shows the known count', async () => {
    const queryRaw = vi.fn().mockImplementation(async (query: unknown) => {
      const strings = Array.isArray(query) ? query : (query as { strings: string[] }).strings;
      const sql = strings.join('?');
      if (sql.includes('AS events')) return [{ events: 0 }];
      if (sql.includes('AS "evaluatedBranches"'))
        return [{ evaluatedBranches: 1, ids: ['gulberg'] }];
      if (sql.includes('FROM "pharmacy_stock_signals" s'))
        return [{ branchId: 'gulberg', open: 286, recommended: 12 }];
      return [];
    });
    const result = await readPharmacyOwnerCommandCentre(
      {
        $queryRaw: queryRaw,
        pharmacyRecallNotice: { count: vi.fn().mockResolvedValue(0) },
        pharmacySupplierClaim: { count: vi.fn().mockResolvedValue(0) },
        pharmacyReceivingException: { count: vi.fn().mockResolvedValue(0) },
        branchRegulatoryProfile: { count: vi.fn().mockResolvedValue(0) },
      } as never,
      { branchIds: ['gulberg', 'johar'], from: '2026-09-04', to: '2026-09-04' },
      new Date('2026-09-04T10:00:00Z')
    );
    expect(result.metrics.openStockSignals).toBe(286);
    expect(result.metrics.recommendedOrders).toBe(12);
    expect(result).toMatchObject({
      reorderByBranch: [
        { branchId: 'gulberg', count: 286 },
        { branchId: 'johar', count: null },
      ],
      signalsNotCalculatedBranchIds: ['johar'],
    });
  });

  it.each([30, 60, 90, 180])(
    'limits the %i-day valuation to available active future-expiry stock',
    async (days) => {
      const queries = await captureQueries();
      const { sql: statement, values } = queries.find(({ sql }) =>
        sql.includes('FROM "pharmacy_stock_balances" bal')
      )!;
      const sql = statement.replace(/\s+/g, ' ');
      const now = "date_trunc('milliseconds', CURRENT_TIMESTAMP AT TIME ZONE 'UTC')";
      expect(sql).toContain(
        `CASE WHEN bal."disposition"='AVAILABLE' AND b."state"='ACTIVE' AND b."expiresAt" > ${now} AND b."expiresAt" < ${now} + interval '${days} days' THEN bal."onHandUnits"::bigint*lot."unitCostMinor"::bigint ELSE 0 END),0)::bigint AS "d${days}"`
      );
      // Eligibility belongs inside each valuation CASE so quarantine remains counted.
      expect(sql).toContain(
        `CASE WHEN bal."disposition"='QUARANTINE' OR b."state"='QUARANTINED' THEN bal."onHandUnits"::bigint ELSE 0 END`
      );
      expect(sql).toContain('bal."branchId" IN (?,?) AND bal."onHandUnits">0');
      expect(sql).toContain(
        'lot."organizationId"=bal."organizationId" AND lot."branchId"=bal."branchId"'
      );
      expect(sql).toContain('b."organizationId"=lot."organizationId"');
      expect(values).toEqual(['branch_1', 'branch_2']);
    }
  );

  it.each([
    ['2026-02-30', '2026-03-02'],
    ['2026-02-01', '2026-02-30'],
    ['2025-02-29', '2025-03-01'],
    ['2026-04-31', '2026-05-01'],
    ['2026-13-01', '2026-13-02'],
  ])('refuses invalid calendar range %s to %s before any database work', async (from, to) => {
    const queryRaw = vi.fn();
    const count = vi.fn();
    await expect(
      readPharmacyOwnerCommandCentre(
        {
          $queryRaw: queryRaw,
          pharmacyRecallNotice: { count },
          pharmacySupplierClaim: { count },
          pharmacyReceivingException: { count },
          branchRegulatoryProfile: { count },
        } as never,
        { branchIds: ['branch_1'], from, to }
      )
    ).rejects.toThrow('Report dates must be valid calendar dates.');
    expect(queryRaw).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
  });

  it('accepts a leap day and preserves inclusive UTC dates and the 90-day limit', () => {
    const branchIds = ['branch_1'];
    expect(
      validatePharmacyReportFilters({ branchIds, from: '2024-02-29', to: '2024-02-29' })
    ).toEqual({
      from: new Date('2024-02-29T00:00:00.000Z'),
      to: new Date('2024-03-01T00:00:00.000Z'),
      days: 1,
    });
    expect(
      validatePharmacyReportFilters({ branchIds, from: '2026-01-01', to: '2026-03-31' }).days
    ).toBe(90);
    expect(() =>
      validatePharmacyReportFilters({ branchIds, from: '2026-01-01', to: '2026-04-01' })
    ).toThrow('limited to 90 days');
    expect(() =>
      validatePharmacyReportFilters({ branchIds, from: '2026-03-02', to: '2026-03-01' })
    ).toThrow('start date must not be after');
    expect(() =>
      validatePharmacyReportFilters({ branchIds, from: '2026-2-01', to: '2026-02-01' })
    ).toThrow('YYYY-MM-DD');
    expect(() =>
      validatePharmacyReportFilters({ branchIds: [], from: '2026-01-01', to: '2026-01-01' })
    ).toThrow('at least one');
    expect(() =>
      validatePharmacyReportFilters({
        branchIds: Array(101).fill('branch_1'),
        from: '2026-01-01',
        to: '2026-01-01',
      })
    ).toThrow('Too many');
  });
});

describe('DEV-256 supplier, ingredient and batch report filters', () => {
  type Sql = { sql: string; values: unknown[] };
  function run(filters: { supplierId?: string; ingredientId?: string; batchId?: string }) {
    const queryRaw = vi.fn().mockResolvedValue([]);
    const counts = {
      pharmacyRecallNotice: { count: vi.fn().mockResolvedValue(4) },
      pharmacySupplierClaim: { count: vi.fn().mockResolvedValue(5) },
      pharmacyReceivingException: { count: vi.fn().mockResolvedValue(6) },
      branchRegulatoryProfile: { count: vi.fn().mockResolvedValue(1) },
    };
    const result = readPharmacyOwnerCommandCentre({ $queryRaw: queryRaw, ...counts } as never, {
      branchIds: ['branch_1'],
      from: '2026-09-04',
      to: '2026-09-04',
      ...filters,
    });
    const query = (needle: string) =>
      queryRaw.mock.calls.map(([sql]) => sql as Sql).find((sql) => sql.sql.includes(needle));
    return { result, queryRaw, counts, query };
  }

  it('DEV-863 / DEV-956: subtracts each allocation’s prepaid tier and whole-bill discount from batch and supplier sales', async () => {
    const { result, query } = run({ batchId: 'batch_1' });
    await result;
    const money = query('AS "salesMinor"')!;
    expect(money.sql).toContain(
      'SUM(a."grossMinor" - a."discountMinor" - COALESCE((l."tierAllocationDiscounts" ->> a."id")::int, 0) - COALESCE((l."billAllocationDiscounts" ->> a."id")::int, 0))'
    );
  });

  it('subtracts later line discounts exactly once from the batch and supplier allocation totals', async () => {
    const { result, query } = run({ batchId: 'batch_1', supplierId: 'supplier_1' });
    await result;
    const money = query('AS "salesMinor"')!;
    expect(money.sql).toContain(
      '- SUM(COALESCE((l."lineAllocationDiscounts" ->> a."id")::int, 0))'
    );
  });

  it('narrows sales, margin, stock, claims and receiving reads to the selected batch and supplier', async () => {
    const { result, counts, query } = run({ supplierId: 'sup_1', batchId: 'batch_1' });
    const report = await result;

    const money = query('AS "salesMinor"')!;
    // Batch and supplier resolve through the lots each sale line drew from.
    expect(money.sql).toContain('"pharmacy_sale_line_allocations" a');
    expect(money.sql).toContain('lot."manufacturingBatchId"=');
    expect(money.sql).toContain('dim_receipt."supplierId"=');
    expect(money.sql).toContain('FROM "finance_journal_lines" line');
    // Both the allocation read and the journal margin carry the batch and supplier.
    expect(money.values.filter((value) => value === 'batch_1')).toHaveLength(2);
    expect(money.values.filter((value) => value === 'sup_1').length).toBeGreaterThanOrEqual(2);
    expect(money.sql).not.toContain('"pharmacy_tenders"');

    for (const needle of [
      'FROM "pharmacy_stock_signals" s',
      'FROM "pharmacy_stock_balances" bal',
      'FROM "pharmacy_supplier_claims" c',
      'FROM "pharmacy_receiving_exceptions" x',
    ]) {
      const read = query(needle)!;
      expect(read, needle).toBeDefined();
      expect(read.values, needle).toContain('batch_1');
      expect(read.values, needle).toContain('sup_1');
    }
    expect(counts.pharmacySupplierClaim.count).not.toHaveBeenCalled();
    expect(counts.pharmacyReceivingException.count).not.toHaveBeenCalled();
    expect(query('"pharmacy_unfulfilled_demand_events"')).toBeUndefined();
    expect(query('"pharmacy_fiscal_documents"')).toBeUndefined();
    expect(query('"pharmacy_khata_events"')).toBeUndefined();

    // Metrics that cannot be traced to a supplier or batch read unknown, never the unfiltered total.
    expect(report.metrics).toMatchObject({
      cashMinor: null,
      refundsMinor: null,
      cashVarianceMinor: null,
      lostDemandEvents: null,
      openRecalls: null,
      pharmacistCoverage: null,
      agingFiscalDocuments: null,
      rejectedFiscalDocuments: null,
      khataAgingMinor: null,
      openClaims: 0,
      openReceivingExceptions: 0,
    });
  });

  it('narrows product-level reads to medicines containing the selected ingredient', async () => {
    const { result, counts, query } = run({ ingredientId: 'ing_1' });
    const report = await result;

    const money = query('AS "salesMinor"')!;
    expect(money.sql).not.toContain('"pharmacy_sale_line_allocations"');
    expect(money.sql).toContain('dim_ingredient."medicineId"=l."medicineId"');
    expect(money.sql).toContain('dim_ingredient."medicineId"=line."productId"');
    expect(money.values.filter((value) => value === 'ing_1')).toHaveLength(2);

    expect(query('FROM "pharmacy_unfulfilled_demand_events"')!.values).toContain('ing_1');
    expect(query('FROM "pharmacy_recall_notices" r')!.values).toContain('ing_1');
    expect(query('FROM "pharmacy_stock_signals" s')!.sql).toContain(
      'dim_ingredient."medicineId"=s."medicineId"'
    );
    expect(query('FROM "pharmacy_stock_balances" bal')!.values).toContain('ing_1');
    expect(counts.pharmacyRecallNotice.count).not.toHaveBeenCalled();
    expect(report.metrics.lostDemandEvents).toBe(0);
    expect(report.metrics.openRecalls).toBe(0);
    expect(report.metrics.cashMinor).toBeNull();
  });

  it('counts batch-specific and medicine-wide recalls for the selected batch', async () => {
    const { result, query } = run({ batchId: 'batch_1' });
    const report = await result;

    const recalls = query('FROM "pharmacy_recall_notices" r')!;
    // A medicine-wide notice recalls every batch of that medicine (createRecall).
    expect(recalls.sql).toContain('r."batchId"=');
    expect(recalls.sql).toContain('recalled."medicineId"=r."medicineId"');
    expect(recalls.values.filter((value) => value === 'batch_1')).toHaveLength(2);
    expect(report.metrics.openRecalls).toBe(0);
  });

  it('keeps the unfiltered branch and date reads when no dimension is selected', async () => {
    const { result, counts, query } = run({});
    const report = await result;

    const money = query('AS "salesMinor"')!;
    expect(money.sql).not.toContain('dim_');
    expect(money.sql).toContain('"pharmacy_tenders"');
    expect(counts.pharmacySupplierClaim.count).toHaveBeenCalled();
    expect(counts.pharmacyRecallNotice.count).toHaveBeenCalled();
    expect(report.metrics).toMatchObject({
      cashMinor: 0,
      lostDemandEvents: 0,
      openRecalls: 4,
      openClaims: 5,
      openReceivingExceptions: 6,
      pharmacistCoverage: 1,
      khataAgingMinor: 0,
    });
  });
});

describe('pharmacist coverage count on a profile start day (DEV-298)', () => {
  it.each([
    [
      '00:30 PKT on the start day',
      '2026-10-20T19:30:00.000Z',
      '2026-10-21T00:00:00.000Z',
      '2026-10-21',
    ],
    [
      '23:59 PKT the day before',
      '2026-10-20T18:59:00.000Z',
      '2026-10-20T18:59:00.000Z',
      '2026-10-20',
    ],
  ])(
    'starts profile and coverage on the workspace day at %s, with an inclusive business end date',
    async (_label, now, asOf, businessDay) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(now));
      try {
        const queryRaw = vi.fn().mockResolvedValue([]);
        const count = vi.fn().mockResolvedValue(0);
        await readPharmacyOwnerCommandCentre(
          {
            $queryRaw: queryRaw,
            pharmacyRecallNotice: { count },
            pharmacySupplierClaim: { count },
            pharmacyReceivingException: { count },
            branchRegulatoryProfile: { count },
          } as never,
          {
            branchIds: ['branch_1'],
            from: '2026-10-21',
            to: '2026-10-21',
            timeZone: 'Asia/Karachi',
          }
        );
        const coverage = count.mock.calls.find(
          ([args]) => (args as { where: Record<string, unknown> }).where.qualifiedPersonValidTo
        )![0] as { where: Record<string, unknown> };
        expect(coverage.where).toEqual({
          branchId: { in: ['branch_1'] },
          effectiveFrom: { lte: new Date(asOf) },
          OR: [{ effectiveTo: null }, { effectiveTo: { gt: new Date(asOf) } }],
          qualifiedPersonValidFrom: { lte: new Date(asOf) },
          qualifiedPersonValidTo: { gte: new Date(`${businessDay}T00:00:00.000Z`) },
        });
      } finally {
        vi.useRealTimers();
      }
    }
  );
});

describe('pharmacist coverage on the last business day (Q1b)', () => {
  it.each([
    ['04:59', '2026-10-21T23:59:00.000Z', '2026-10-21', 1],
    ['05:00', '2026-10-22T00:00:00.000Z', '2026-10-22', 0],
  ])('uses each branch clock at %s PKT', async (_label, at, businessDay, expected) => {
    const validTo = new Date('2026-10-21T00:00:00.000Z');
    const count = vi.fn((input: { where: Prisma.BranchRegulatoryProfileWhereInput }) => {
      const where = input.where;
      const windows = where.AND && Array.isArray(where.AND) ? where.AND[0].OR! : [where];
      return Promise.resolve(
        windows.filter((window) => {
          const expiry = window.qualifiedPersonValidTo;
          return (
            expiry &&
            typeof expiry === 'object' &&
            'gte' in expiry &&
            expiry.gte instanceof Date &&
            validTo >= expiry.gte
          );
        }).length
      );
    });
    const result = await readPharmacyOwnerCommandCentre(
      {
        $queryRaw: vi.fn(async (query: unknown) => (Array.isArray(query) ? [{ events: 0 }] : [])),
        pharmacyRecallNotice: { count: vi.fn().mockResolvedValue(0) },
        pharmacySupplierClaim: { count: vi.fn().mockResolvedValue(0) },
        pharmacyReceivingException: { count: vi.fn().mockResolvedValue(0) },
        branchRegulatoryProfile: { count },
      } as never,
      {
        branchIds: ['late', 'midnight'],
        from: '2026-10-21',
        to: '2026-10-22',
        timeZone: 'Asia/Karachi',
        dayEnds: { late: [{ from: '2026-10-01', hour: 5 }] },
      },
      new Date(at)
    );
    const where = count.mock.lastCall![0].where;
    const midnightCutoff = { gte: new Date('2026-10-22T00:00:00.000Z') };
    if (businessDay === '2026-10-21') {
      expect(where.AND).toEqual([
        {
          OR: [
            { branchId: { in: ['late'] }, qualifiedPersonValidTo: { gte: validTo } },
            { branchId: { in: ['midnight'] }, qualifiedPersonValidTo: midnightCutoff },
          ],
        },
      ]);
    } else {
      expect(where.branchId).toEqual({ in: ['late', 'midnight'] });
      expect(where.qualifiedPersonValidTo).toEqual(midnightCutoff);
    }
    expect(result.metrics.pharmacistCoverage).toBe(expected);
  });
});
