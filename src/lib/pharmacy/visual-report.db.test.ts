import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  pharmacyBusinessDayRange,
  pharmacyCalendarDayOffset,
  shiftPharmacyDay,
} from './business-day';
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { postUnidentifiedSaleReturnEntry } from './finance-postings';
import { grossMargin, ledgerCurrencies } from './finance-reports';
import { readPharmacyOwnerCommandCentre } from './reports';
import { evaluateStockSignals } from './stock-signals';
import { readVisualChart } from './visual-report-query';
import { seedVisualReport } from './visual-report.fixture';
import { CHARTS, REPORT_CHARTS, type ChartRow } from './visual-chart';
import type { ImportedTrade } from './imported-trade';
import { computeCashShiftFigures } from './cash-shift-report';
import { reportRatePercent } from './report-kpi-flags';
vi.mock('server-only', () => ({}));
const org = 'visual_' + randomUUID();
const branch = org + '_main';
const day = '2026-11-24';
const custom = { from: day, to: day };
const branches = [{ id: branch, businessDayEndsAtHistory: 5 }];
let scoped: typeof import('@/lib/tenancy/scoped-db');
let medicine: string;
const testUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!testUrl)('chart parity on the same PostgreSQL transaction evidence', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = testUrl!;
    scoped = await import('@/lib/tenancy/scoped-db');
    const { assertRlsEnforcingRole } = await import('@/lib/testing/rls-role-guard');
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    await scoped.withPlatformDb((db) =>
      db.organization.create({
        data: {
          id: org,
          slug: org,
          legalName: 'Synthetic',
          displayName: 'Synthetic',
          vertical: 'PHARMACY',
          status: 'ACTIVE',
          deploymentMode: 'SHARED',
        },
      })
    );
    await scoped.withTenantDb(org, async (db) => {
      for (const id of [branch, org + '_other']) {
        await db.pharmacyBranch.create({
          data: { id, name: id, code: id, addressLine: 'Test', city: 'Lahore', provinceCode: 'PB' },
        });
        const seeded = await seedVisualReport(db, id, id, day, {
          receiptNumber: id === branch ? 1048 : null,
        });
        if (id === branch) medicine = seeded.medicine;
      }
    });
  });
  async function expectPostedMargin(
    db: ScopedDb,
    id: string,
    date: string,
    expected: number,
    excluded: number
  ) {
    const period = { from: date, to: date };
    const source = await grossMargin(
      db,
      { organizationId: org, branchId: id },
      {
        ...pharmacyBusinessDayRange(date, date, { timeZone: 'Asia/Karachi', dayEnd: 5 }),
        by: 'product',
      }
    );
    const command = await readPharmacyOwnerCommandCentre(db, {
      ...period,
      branchIds: [id],
      dayEnds: { [id]: 5 },
      timeZone: 'Asia/Karachi',
    });
    const report = await readVisualChart(
      db,
      [{ id, businessDayEndsAtHistory: 5 }],
      'Asia/Karachi',
      { chart: 'profitDay', preset: 'custom', custom: period }
    );
    expect(source.map((row) => row.grossMarginMinor)).toEqual([expected]);
    expect(command.metrics.marginMinor).toBe(expected);
    expect(report.rows).toMatchObject([
      {
        value: command.metrics.marginMinor,
        amount: source[0]!.grossMarginMinor,
        base: source[0]!.revenueMinor - source[0]!.discountMinor,
        excluded,
      },
    ]);
  }
  it('counts zero-cost stock at its posted margin in both ledger reports', async () => {
    await scoped.withTenantDb(org, async (db) => {
      const id = org + '_free';
      await db.pharmacyBranch.create({
        data: { id, code: id, name: id, addressLine: 'Test', city: 'Lahore', provinceCode: 'PB' },
      });
      await seedVisualReport(db, id, id, day, { cost: 0 });
      await expectPostedMargin(db, id, day, 810, 1);
    });
  });
  it('counts a posted unidentified return without a lot in both ledger reports', async () => {
    await scoped.withTenantDb(org, async (db) => {
      const date = '2026-11-30',
        at = new Date(date + 'T12:00:00Z');
      const ret = await db.pharmacySaleReturn.create({
        data: {
          branchId: branch,
          originalSaleId: branch + '_sale',
          actorId: 'sample',
          reason: 'Unidentified box',
          createdAt: at,
        },
      });
      const location = await db.pharmacyStockLocation.create({
        data: { branchId: branch, code: 'UNIDENTIFIED', name: 'Hold', kind: 'QUARANTINE' },
      });
      const hold = await db.pharmacyUnidentifiedReturnHold.create({
        data: {
          branchId: branch,
          returnId: ret.id,
          saleLineId: branch + '_line',
          quarantineLocationId: location.id,
          canonicalUnits: 1,
          actorId: 'sample',
          integrityDecision: 'QUARANTINE',
          createdAt: at,
        },
      });
      const posting = await postUnidentifiedSaleReturnEntry(
        db,
        { organizationId: org, branchId: branch, actorId: 'sample' },
        { holdingId: hold.id, at }
      );
      expect(posting.sourceKind).toBe('PHARMACY_UNIDENTIFIED_RETURN_HOLD');
      expect(posting.lines.every((line) => line.lotId === null)).toBe(true);
      await expectPostedMargin(db, branch, date, -90, 0);
      const drill = await readVisualChart(db, branches, 'Asia/Karachi', {
        chart: 'profitDay',
        preset: 'custom',
        custom: { from: date, to: date },
        bucket: date,
      });
      expect(drill.rows.map((row) => row.label)).toEqual([
        'Sample tablets · Unidentified return · Receipt 1048',
      ]);
    });
  });
  it('labels posted and excluded profit details by receipt instead of journal descriptions', async () => {
    await scoped.withTenantDb(org, async (db) => {
      for (const [id, receipt] of [
        [branch, 'Receipt 1048'],
        [org + '_other', 'Receipt number unavailable'],
      ] as const) {
        const details = await readVisualChart(db, [{ id }], 'Asia/Karachi', {
          chart: 'profitDay',
          preset: 'custom',
          custom,
          bucket: day,
        });
        expect(details.rows.map((row) => row.label).sort()).toEqual(
          [
            'Sample tablets · Sale · ' + receipt,
            'Sample tablets · Return · ' + receipt,
            'Sample tablets · No sale posting · ' + receipt + ' · Excluded',
          ].sort()
        );
      }
    });
  });
  it('shows receipt numbers and a plain missing-number label in sale and tender drilldowns', async () => {
    await scoped.withTenantDb(org, async (db) => {
      for (const [id, receipt] of [
        [branch, 'Receipt 1048'],
        [org + '_other', 'Receipt number unavailable'],
      ] as const) {
        for (const [chart, bucket, expected] of [
          ['salesDay', day, receipt + ' · Sample tablets'],
          ['salesPayment', 'CARD', 'Payment · ' + receipt],
        ] as const) {
          const drill = await readVisualChart(db, [{ id }], 'Asia/Karachi', {
            chart,
            bucket,
            preset: 'custom',
            custom,
          });
          expect(drill.rows.map((row) => row.label)).toEqual(
            chart === 'salesDay' ? [expected, expected] : [expected]
          );
        }
      }
    });
  });
  it('distinguishes matching receipts across reporting branches', async () => {
    await scoped.withTenantDb(org, async (db) => {
      const north = { id: org + '_north', name: 'North', code: 'NOR' };
      const south = { id: org + '_south', name: 'South', code: 'SOU' };
      const west = { id: org + '_west', name: 'West', code: 'WES' };
      for (const site of [north, south, west]) {
        await db.pharmacyBranch.create({
          data: { ...site, addressLine: 'Test', city: 'Lahore', provinceCode: 'PB' },
        });
        await seedVisualReport(db, site.id, site.id, day, {
          receiptNumber: site === west ? null : 1048,
          includeUnposted: false,
        });
      }
      const scope = [{ id: north.id }, { id: south.id }];
      const buckets = {
        salesDay: day,
        salesHour: '17:00',
        salesWeekday: '2',
        salesCategory: 'Pharmaceutical',
        salesPayment: 'CARD',
        profitDay: day,
      };
      async function details(chart: keyof typeof buckets, selected = scope) {
        const report = await readVisualChart(db, selected, 'Asia/Karachi', {
          chart,
          preset: 'custom',
          custom,
          bucket: buckets[chart],
        });
        return report.rows.map(({ label, amount }) => [label, amount]).sort();
      }
      const sales = [
        ['Receipt 1048 · Sample tablets · North (NOR)', 900],
        ['Receipt 1048 · Sample tablets · South (SOU)', 900],
      ];
      expect(await details('salesDay')).toEqual(sales);
      expect(await details('salesHour')).toEqual(sales);
      expect(await details('salesWeekday')).toEqual(sales);
      expect(await details('salesCategory')).toEqual(sales);
      expect(await details('salesDay', [...scope, { id: west.id }])).toEqual([
        ...sales,
        ['Receipt number unavailable · Sample tablets · West (WES)', 900],
      ]);
      expect(await details('salesPayment')).toEqual([
        ['Payment · Receipt 1048 · North (NOR)', 900],
        ['Payment · Receipt 1048 · South (SOU)', 900],
      ]);
      expect(await details('profitDay')).toEqual([
        ['Sample tablets · Return · Receipt 1048 · North (NOR)', -40],
        ['Sample tablets · Return · Receipt 1048 · South (SOU)', -40],
        ['Sample tablets · Sale · Receipt 1048 · North (NOR)', 400],
        ['Sample tablets · Sale · Receipt 1048 · South (SOU)', 400],
      ]);
      expect(await details('salesDay', [{ id: north.id }])).toEqual([
        ['Receipt 1048 · Sample tablets', 900],
      ]);
      expect(await details('salesPayment', [{ id: org + '_other' }])).toEqual([
        ['Payment · Receipt number unavailable', 900],
      ]);
    });
  });
  it('returns only the ten ranked medicines, with opposite margin rankings and full-period exclusions', async () => {
    await scoped.withTenantDb(org, async (db) => {
      const id = org + '_ranks';
      await db.pharmacyBranch.create({
        data: { id, name: id, code: id, addressLine: 'Test', city: 'Lahore', provinceCode: 'PB' },
      });
      const meds: string[] = [];
      for (let n = 0; n < 12; n++) {
        const name = 'Rank ' + String(n).padStart(2, '0');
        const { medicine } = await seedVisualReport(db, id, id + '_' + n, day, { cost: 5 + n });
        await db.medicine.update({ where: { id: medicine }, data: { productName: name } });
        meds.push(medicine);
      }
      for (const [chart, expected] of [
        ['topMargin', meds.slice(0, 10)],
        ['bottomMargin', [...meds].reverse().slice(0, 10)],
        ['returnMedicine', meds.slice(0, 10)],
      ] as const) {
        const report = await readVisualChart(db, [{ id }], 'Asia/Karachi', {
          chart,
          preset: 'custom',
          custom,
        });
        expect(report.rows.map((row) => row.key)).toEqual(expected);
        const figures = await readVisualChart(db, [{ id }], 'Asia/Karachi', {
          chart,
          preset: 'custom',
          custom,
          allRankedFigures: true,
        });
        expect(figures.rows.map((row) => row.key)).toEqual(
          chart === 'bottomMargin' ? [...meds].reverse() : meds
        );
        expect(figures.rankingTruncated).toBe(false);
        if (chart !== 'returnMedicine')
          expect(report).toMatchObject({ excludedLines: 12, postedCurrencies: ['PKR'] });
      }
    });
  });
  it('reconciles a cash and card split with the shift tender breakdown', async () => {
    await scoped.withTenantDb(org, async (db) => {
      const date = '2026-12-07',
        id = org + '_split';
      await db.pharmacyBranch.create({
        data: { id, name: id, code: id, addressLine: 'Test', city: 'Lahore', provinceCode: 'PB' },
      });
      const { sale } = await seedVisualReport(db, id, id, date, {
        cashMinor: 350,
        includeUnposted: false,
      });
      const tenders = await db.pharmacyTender.findMany({ where: { branchId: id, saleId: sale } });
      const shift = computeCashShiftFigures({
        openingFloatMinor: 0,
        tenders,
        refunds: [],
        movements: [],
      });
      const report = await readVisualChart(db, [{ id }], 'Asia/Karachi', {
        chart: 'salesPayment',
        preset: 'custom',
        custom: { from: date, to: date },
      });
      const result = Object.fromEntries(report.rows.map((row) => [row.key, row.value]));
      const command = await readPharmacyOwnerCommandCentre(db, {
        branchIds: [id],
        from: date,
        to: date,
        timeZone: 'Asia/Karachi',
      });
      expect(result.CASH).toBe(command.metrics.cashMinor);
      expect(result.CARD! + result.CASH!).toBe(command.metrics.salesMinor);
      expect(result).toEqual({ CASH: 350, CARD: 550 });
      expect(result).toEqual(
        Object.fromEntries(shift.tenders.map((row) => [row.type, row.amountMinor]))
      );
    });
  });

  it('reconciles two branches across their different business-day cutoffs', async () => {
    await scoped.withTenantDb(org, async (db) => {
      const first = org + '_late',
        other = org + '_midnight',
        earlier = pharmacyCalendarDayOffset('Asia/Karachi', 7),
        later = shiftPharmacyDay(earlier, 1);
      const at = new Date(earlier + 'T23:30:00Z'); // 04:30 locally the next calendar day.
      const scope = await Promise.all(
        (
          [
            [first, 5],
            [other, 0],
          ] as const
        ).map(([id, hour]) =>
          db.pharmacyBranch.create({
            data: {
              id,
              code: id,
              name: id,
              addressLine: 'Test',
              city: 'Lahore',
              provinceCode: 'PB',
              businessDayEndsAtHistory: [{ from: earlier, hour }],
            },
            select: { id: true, businessDayEndsAtHistory: true },
          })
        )
      );
      await seedVisualReport(db, first, first + '_cutoff', earlier, {
        at,
        cashMinor: 175,
        includeUnposted: false,
      });
      await seedVisualReport(db, other, other + '_cutoff', later, {
        at,
        cost: 20,
        cashMinor: 225,
        includeUnposted: false,
      });
      await seedVisualReport(db, other, other + '_midday', earlier, {
        cost: 30,
        cashMinor: 325,
        includeUnposted: false,
      });
      const stock = await readVisualChart(
        db,
        scope,
        'Asia/Karachi',
        { chart: 'stockDay', preset: 'today' },
        at
      );
      const categories = await readVisualChart(
        db,
        scope,
        'Asia/Karachi',
        { chart: 'stockCategory', preset: 'today' },
        at
      );
      expect(stock.rows.map((r) => r.amount)).toEqual([-900]);
      expect(stock.rows[0]?.amount).toBe(categories.rows.reduce((sum, r) => sum + r.amount, 0));
      for (const [date, expected] of [
        [earlier, 900],
        [later, 630],
      ] as const) {
        const period = { from: date, to: date };
        const command = await readPharmacyOwnerCommandCentre(db, {
          ...period,
          branchIds: scope.map((b) => b.id),
          dayEnds: Object.fromEntries(scope.map((b) => [b.id, b.businessDayEndsAtHistory])),
          timeZone: 'Asia/Karachi',
        });
        const report = await readVisualChart(db, scope, 'Asia/Karachi', {
          chart: 'profitDay',
          preset: 'custom',
          custom: period,
        });
        const read = (chart: 'salesDay' | 'returnsDay' | 'salesPayment') =>
          readVisualChart(db, scope, 'Asia/Karachi', { chart, preset: 'custom', custom: period });
        const sales = await read('salesDay'),
          returns = await read('returnsDay'),
          payments = await read('salesPayment');
        expect(sales.rows).toMatchObject([{ key: date, value: command.metrics.salesMinor }]);
        expect(returns.rows).toMatchObject([
          { key: date, amount: command.metrics.refundsMinor, base: command.metrics.salesMinor },
        ]);
        const amounts = Object.fromEntries(payments.rows.map((row) => [row.key, row.amount]));
        expect(amounts.CASH).toBe(command.metrics.cashMinor);
        expect(amounts.CARD + amounts.CASH).toBe(command.metrics.salesMinor);
        let ledgerTotal = 0;
        for (const b of scope) {
          const postings = await grossMargin(
            db,
            { organizationId: org, branchId: b.id },
            {
              ...pharmacyBusinessDayRange(date, date, {
                timeZone: 'Asia/Karachi',
                dayEnd: b.businessDayEndsAtHistory,
              }),
              by: 'product',
            }
          );
          ledgerTotal += postings.reduce((sum, row) => sum + row.grossMarginMinor, 0);
        }
        expect(command.metrics.marginMinor).toBe(expected);
        expect(ledgerTotal).toBe(expected);
        expect(report.rows).toMatchObject([
          { key: date, amount: ledgerTotal, value: command.metrics.marginMinor },
        ]);
      }
    });
  });
  it('provides tenant, branch and date indexes for the bounded chart reads', async () => {
    await scoped.withTenantDb(org, async (db) => {
      const indexes = await db.$queryRaw<
        { indexname: string; indexdef: string }[]
      >`SELECT indexname,indexdef FROM pg_indexes WHERE schemaname='public' AND indexname IN ('pharmacy_dashboard_sale_days','pharmacy_visual_credit_idx','pharmacy_visual_returns_idx','pharmacy_visual_return_dates_idx','pharmacy_visual_return_lines_idx')`;
      expect(Object.fromEntries(indexes.map((row) => [row.indexname, row.indexdef]))).toEqual({
        pharmacy_dashboard_sale_days: expect.stringContaining(
          `("organizationId", "branchId", "businessDate") WHERE (status = 'COMPLETED'::"PharmacySaleStatus")`
        ),
        pharmacy_visual_credit_idx: expect.stringContaining(
          '("organizationId", "branchId", "occurredAt")'
        ),
        pharmacy_visual_returns_idx: expect.stringContaining(
          '("organizationId", "branchId", "dispatchedAt")'
        ),
        pharmacy_visual_return_dates_idx: expect.stringContaining(
          '("organizationId", "branchId", "createdAt")'
        ),
        pharmacy_visual_return_lines_idx: expect.stringContaining(
          '("organizationId", "branchId", "returnId")'
        ),
      });
    });
  });
  it('counts a physical return with no refund and discloses its missing cost at the branch cutoff', async () => {
    await scoped.withTenantDb(org, async (db) => {
      const at = new Date('2026-11-27T23:30:00Z'); // 04:30 on the 28th in Karachi, still the 27th at this branch.
      const ret = await db.pharmacySaleReturn.create({
        data: {
          originalSaleId: branch + '_sale',
          branchId: branch,
          actorId: 'sample',
          reason: 'Damaged pack',
          createdAt: at,
        },
      });
      const location = await db.pharmacyStockLocation.create({
        data: { branchId: branch, code: 'QUAR', name: 'Quarantine', kind: 'QUARANTINE' },
      });
      await db.pharmacyUnidentifiedReturnHold.create({
        data: {
          returnId: ret.id,
          branchId: branch,
          saleLineId: branch + '_line',
          quarantineLocationId: location.id,
          canonicalUnits: 2,
          actorId: 'sample',
          integrityDecision: 'QUARANTINE',
          createdAt: at,
        },
      });
      const input = { preset: 'custom' as const, custom: { from: '2026-11-27', to: '2026-11-27' } };
      const units = await readVisualChart(db, branches, 'Asia/Karachi', {
        ...input,
        chart: 'returnMedicine',
      });
      expect(units.rows).toMatchObject([{ key: medicine, value: 2 }]);
      const reasons = await readVisualChart(db, branches, 'Asia/Karachi', {
        ...input,
        chart: 'physicalReason',
      });
      expect(reasons.rows).toMatchObject([{ label: 'Damaged pack', value: 2 }]);
      const profit = await readVisualChart(db, branches, 'Asia/Karachi', {
        ...input,
        chart: 'profitDay',
      });
      expect(profit.rows).toMatchObject([{ key: '2026-11-27', excluded: 1, value: null }]);
    });
  });
  it.each([...REPORT_CHARTS.Sales, ...REPORT_CHARTS.Returns, ...REPORT_CHARTS.Profit])(
    '%s reconciles and drills into only its branch and business day',
    async (chart) => {
      await scoped.withTenantDb(org, async (db) => {
        const report = await readVisualChart(db, branches, 'Asia/Karachi', {
          chart,
          preset: 'custom',
          custom,
        });
        const command = await readPharmacyOwnerCommandCentre(db, {
          ...custom,
          branchIds: [branch],
          dayEnds: { [branch]: 5 },
          timeZone: 'Asia/Karachi',
        });
        const { salesMinor, refundsMinor, marginMinor } = command.metrics;
        const ledger = await grossMargin(
          db,
          { organizationId: org, branchId: branch },
          {
            from: new Date(day + 'T00:00:00Z'),
            to: new Date('2026-11-25T00:00:00Z'),
            by: 'product',
          }
        );
        const expected = ledger[0]!;
        expect(marginMinor).toBe(360);
        expect(report.rows).toHaveLength(1);
        const row = report.rows[0]!;
        const profit = REPORT_CHARTS.Profit.some((id) => id === chart);
        if (profit) {
          const posted = await ledgerCurrencies(
            db,
            { organizationId: org, branchId: branch },
            {
              from: new Date(day),
              to: new Date('2026-11-25'),
              accountCodes: ['SALES_REVENUE', 'SALES_DISCOUNT', 'COST_OF_GOODS_SOLD'],
            }
          );
          expect(report.postedCurrencies).toEqual(posted);
          expect(row.amount).toBe(expected.grossMarginMinor);
          expect(row.base).toBe(expected.revenueMinor - expected.discountMinor);
          expect(row.excluded).toBe(1);
          if (chart === 'topMargin' || chart === 'bottomMargin') expect(row.key).toBe(medicine);
        } else if (chart === 'returnMedicine') {
          const returned = await db.pharmacySaleReturnLine.aggregate({
            where: { branchId: branch },
            _sum: { canonicalUnits: true },
          });
          expect(row).toMatchObject({ key: medicine, value: returned._sum.canonicalUnits });
        } else if (chart === 'physicalReason') {
          const units = await db.pharmacySaleReturnLine.aggregate({
            where: { branchId: branch, saleReturn: { reason: 'Wrong pack' } },
            _sum: { canonicalUnits: true },
          });
          expect(row).toMatchObject({ key: 'Wrong pack', value: units._sum.canonicalUnits });
        } else if (chart === 'salesPayment') {
          const tenders = await db.pharmacyTender.findMany({
            where: { branchId: branch, businessDate: new Date(day) },
          });
          const shift = computeCashShiftFigures({
            openingFloatMinor: 0,
            tenders,
            refunds: [],
            movements: [],
          });
          expect(row).toMatchObject({
            key: shift.tenders[0]!.type,
            value: shift.tenders[0]!.amountMinor,
          });
        } else if (chart === 'returnRate') {
          expect(row.value).toBe(reportRatePercent(refundsMinor!, salesMinor!));
        } else if (chart === 'returnReason' || chart === 'returnsDay') {
          expect(row.value).toBe(refundsMinor);
          if (chart === 'returnsDay') expect(row.base).toBe(salesMinor);
        } else {
          expect(row.value).toBe(salesMinor);
          const keys = {
            salesDay: day,
            salesHour: '17:00',
            salesWeekday: '2',
            salesCategory: 'Pharmaceutical',
            salesCashier: 'sample-cashier',
          };
          expect(row.key).toBe(keys[chart as keyof typeof keys]);
        }
        const details = await readVisualChart(db, branches, 'Asia/Karachi', {
          chart,
          preset: 'custom',
          custom,
          bucket: row.key,
        });
        expect(details.rows.reduce((sum, line) => sum + line.amount, 0)).toBe(row.amount);
        expect(details.rows.reduce((sum, line) => sum + line.base, 0)).toBe(row.base);
        const prior = await readVisualChart(db, branches, 'Asia/Karachi', {
          chart,
          preset: 'custom',
          custom,
          previous: true,
        });
        expect(prior.rows).toEqual([]);
      });
    }
  );

  it.each([
    ...REPORT_CHARTS.Purchasing,
    ...REPORT_CHARTS.Stock,
    ...REPORT_CHARTS['Cash and shifts'],
    ...REPORT_CHARTS['Customers and credit'],
    ...REPORT_CHARTS['Imported history'],
  ])('%s respects scope and reconciles the selected evidence', async (chart) => {
    await scoped.withTenantDb(org, async (db) => {
      const input = { chart, preset: 'custom' as const, custom };
      const report = await readVisualChart(
        db,
        branches,
        'Asia/Karachi',
        input,
        new Date('2026-11-26'),
        org
      );
      if (chart === 'stockDay' || chart === 'stockCategory')
        expect(report.rows.map((r) => r.amount)).toEqual([-450]);
      else if (chart === 'slowUnits') expect(report.rows.map((r) => r.amount)).toEqual([11]);
      else if (chart === 'purchaseDay') expect(report.rows.map((r) => r.base)).toEqual([1000]);
      else expect(report.rows).toEqual([]);
      for (const row of report.rows) {
        const details = await readVisualChart(
          db,
          branches,
          'Asia/Karachi',
          { ...input, bucket: row.key },
          new Date('2026-11-26'),
          org
        );
        expect(details.rows.reduce((sum, r) => sum + r.amount, 0)).toBe(row.amount);
        expect(details.rows.reduce((sum, r) => sum + r.base, 0)).toBe(row.base);
      }
    });
  });
  async function withAbuzarSummary(
    days: ImportedTrade['days'],
    check: (db: ScopedDb) => Promise<void>
  ) {
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'visual-reports-'));
    try {
      const file = join(dir, 'summary.json');
      vi.stubEnv('PHARMACY_IMPORTED_TRADE_FILE', file);
      vi.stubEnv('PHARMACY_IMPORTED_TRADE_ORGANIZATION_ID', org);
      vi.stubEnv('PHARMACY_IMPORTED_TRADE_BRANCH_ID', branch);
      await writeFile(
        file,
        JSON.stringify({
          version: 1,
          organizationId: org,
          branchId: branch,
          lastImportedDay: days.at(-1)!.date,
          days,
        })
      );
      await scoped.withTenantDb(org, check);
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  }

  it('separates uploaded Abuzar summaries from live totals and filters by branch', async () => {
    await withAbuzarSummary([{ date: day, salesMinor: 800, refundsMinor: 40 }], async (db) => {
      const input = { chart: 'importedDay' as const, custom, preset: 'custom' as const };
      const imported = await readVisualChart(db, branches, 'Asia/Karachi', input, new Date(), org);
      expect(imported.coverage).toEqual(custom);
      expect(imported.rows).toMatchObject([{ amount: 800, base: 40 }]);
      expect(
        (
          await readVisualChart(
            db,
            branches,
            'Asia/Karachi',
            { ...input, chart: 'importedRate' },
            new Date(),
            org
          )
        ).rows
      ).toMatchObject([{ value: reportRatePercent(40, 800) }]);
      expect(
        (
          await readVisualChart(
            db,
            [{ id: org + '_other' }],
            'Asia/Karachi',
            input,
            new Date(),
            org
          )
        ).rows
      ).toEqual([]);
      expect(
        (
          await readVisualChart(
            db,
            branches,
            'Asia/Karachi',
            { ...input, chart: 'salesDay' },
            new Date(),
            org
          )
        ).rows
      ).toMatchObject([{ amount: 1000 }]);
    });
  });

  // At 04:30 in Karachi the archive branch still trades on December 1.
  const beforeClose = new Date('2026-12-01T23:30:00Z');
  const midnightBranch = { id: org + '_other', businessDayEndsAtHistory: 0 };
  const both = [midnightBranch, ...branches];
  const archiveDays = [
    { date: '2026-11-29', salesMinor: 300, refundsMinor: 90 },
    { date: '2026-11-30', salesMinor: 800, refundsMinor: 40 },
    { date: '2026-12-01', salesMinor: 600, refundsMinor: 60 },
  ];

  it.each([...REPORT_CHARTS['Imported history']])(
    '%s keeps the archive branch calendar for month comparisons and details',
    async (chart) => {
      await withAbuzarSummary(archiveDays, async (db) => {
        const coverage = { from: '2026-11-29', to: '2026-12-01' };
        const zone = 'Asia/Karachi';
        for (const { previous, date, weekday, sales, rate } of [
          { previous: false, date: '2026-12-01', weekday: '2', sales: 600, rate: 10 },
          { previous: true, date: '2026-11-30', weekday: '1', sales: 800, rate: 5 },
        ]) {
          const input = { chart, preset: 'month' as const, previous };
          const single = await readVisualChart(db, branches, zone, input, beforeClose, org);
          const combined = await readVisualChart(db, both, zone, input, beforeClose, org);
          const bucket = chart === 'importedWeekday' ? weekday : date;
          const value = chart === 'importedRate' ? rate : sales;
          expect(single.period).toEqual({ from: date, to: date });
          expect(single.rows).toMatchObject([{ key: bucket, value }]);
          expect(combined.period).toEqual(single.period);
          expect(combined.comparisonDates).toBeUndefined();
          expect(combined.coverage).toEqual(coverage);
          expect(combined.rows).toEqual(single.rows);

          const details = await readVisualChart(
            db,
            both,
            zone,
            { ...input, bucket, periodAnchor: combined.periodAnchor },
            new Date('2026-12-02T00:00:00Z'),
            org
          );
          expect(details.period).toEqual(single.period);
          expect(details.coverage).toEqual(coverage);
          expect(details.rows).toMatchObject([{ key: date, value }]);
        }
      });
    }
  );

  it('keeps the archive branch calendar separate from live and other-only reports', async () => {
    await withAbuzarSummary(archiveDays, async (db) => {
      const input = { preset: 'month' as const, previous: true };
      const live = await readVisualChart(
        db,
        both,
        'Asia/Karachi',
        { ...input, chart: 'salesDay' },
        beforeClose,
        org
      );
      expect(live.comparisonDates).toEqual(['2026-11-29', '2026-11-30']);
      expect(live.coverage).toBeNull();
      for (const chart of REPORT_CHARTS['Imported history']) {
        const other = await readVisualChart(
          db,
          [midnightBranch],
          'Asia/Karachi',
          { ...input, chart },
          beforeClose,
          org
        );
        expect(other.coverage).toBeNull();
        expect(other.rows).toEqual([]);
      }
    });
  });

  it('reconciles Abuzar sales and refunds by ISO weekday and drills into the imported dates', async () => {
    expect(REPORT_CHARTS['Imported history']).toContain('importedWeekday');
    expect(CHARTS.importedWeekday).toBe('Imported sales and refunds by weekday');
    const period = { from: '2026-11-23', to: '2026-11-30' };
    const input = { chart: 'importedWeekday' as const, preset: 'custom' as const, custom: period };
    const now = new Date('2026-12-02T12:00:00Z');
    await withAbuzarSummary(
      [
        { date: '2026-11-14', salesMinor: 9000, refundsMinor: 900 },
        { date: '2026-11-15', salesMinor: 120, refundsMinor: 12 },
        { date: '2026-11-22', salesMinor: 310, refundsMinor: 31 },
        { date: period.from, salesMinor: 300, refundsMinor: 15 },
        { date: day, salesMinor: 800, refundsMinor: 40 },
        { date: '2026-11-25', salesMinor: 0, refundsMinor: 14 },
        { date: '2026-11-26', salesMinor: 110, refundsMinor: 0 },
        { date: '2026-11-27', salesMinor: 650, refundsMinor: 55 },
        { date: '2026-11-28', salesMinor: 200, refundsMinor: 10 },
        { date: '2026-11-29', salesMinor: 330, refundsMinor: 30 },
        { date: period.to, salesMinor: 900, refundsMinor: 90 },
        { date: '2026-12-01', salesMinor: 7000, refundsMinor: 700 },
      ],
      async (db) => {
        const query = (options: Parameters<typeof readVisualChart>[3]) =>
          readVisualChart(db, branches, 'Asia/Karachi', options, now, org);
        const weekdays = await query(input);
        expect(weekdays.period).toEqual(period);
        expect(weekdays.rows).toMatchObject([
          { key: '1', label: 'Monday', amount: 1200, base: 105 },
          { key: '2', label: 'Tuesday', amount: 800, base: 40 },
          { key: '3', label: 'Wednesday', amount: 0, base: 14 },
          { key: '4', label: 'Thursday', amount: 110, base: 0 },
          { key: '5', label: 'Friday', amount: 650, base: 55 },
          { key: '6', label: 'Saturday', amount: 200, base: 10 },
          { key: '7', label: 'Sunday', amount: 330, base: 30 },
        ]);
        for (const row of weekdays.rows) expect(row.value).toBe(row.amount);
        const totals = (rows: ChartRow[]) => ({
          sales: rows.reduce((sum, row) => sum + row.amount, 0),
          refunds: rows.reduce((sum, row) => sum + row.base, 0),
        });
        const daily = await query({ ...input, chart: 'importedDay' });
        expect(totals(weekdays.rows)).toEqual(totals(daily.rows));
        const monday = await query({ ...input, bucket: '1' });
        expect(monday.rows).toMatchObject([
          { key: period.from, label: 'Abuzar daily summary · 2026-11-23', amount: 300, base: 15 },
          { key: period.to, label: 'Abuzar daily summary · 2026-11-30', amount: 900, base: 90 },
        ]);
        const previous = await query({ ...input, previous: true });
        expect(previous.period).toEqual({ from: '2026-11-15', to: '2026-11-22' });
        expect(previous.rows).toMatchObject([{ key: '7', label: 'Sunday', amount: 430, base: 43 }]);

        for (const { allowed, tenant } of [
          { allowed: [{ id: org + '_other' }], tenant: org },
          { allowed: branches, tenant: org + '_other' },
        ]) {
          const outside = await readVisualChart(db, allowed, 'Asia/Karachi', input, now, tenant);
          expect(outside.coverage).toBeNull();
          expect(outside.rows).toEqual([]);
        }
      }
    );
  });

  it('reconciles customer credit excluding refunds from collections and restores the RLS branch', async () => {
    await scoped.withTenantDb(org, async (db) => {
      await db.$queryRaw`SELECT set_config('app.current_branch_id',${branch},true)`;
      const patient = await db.pharmacyPatient.create({ data: { displayName: 'Sample patient' } });
      const customer = await db.pharmacyCustomer.create({
        data: { patientId: patient.id, displayName: 'Sample customer' },
      });
      const account = await db.pharmacyFamilyAccount.create({
        data: { branchId: branch, payerCustomerId: customer.id, displayName: 'Sample family' },
      });
      const member = await db.pharmacyFamilyMember.create({
        data: { branchId: branch, familyAccountId: account.id, customerId: customer.id },
      });
      const common = {
        familyAccountId: account.id,
        branchId: branch,
        actorId: 'cashier',
        occurredAt: new Date(day + 'T08:00:00Z'),
      };
      const charge = await db.pharmacyKhataEvent.create({
        data: {
          ...common,
          memberId: member.id,
          kind: 'CHARGE',
          amountMinor: 500,
          dueAt: new Date('2020-01-01'),
        },
      });
      const payment = await db.pharmacyKhataEvent.create({
        data: { ...common, kind: 'PAYMENT', amountMinor: 150, settlesChargeId: charge.id },
      });
      await db.pharmacyKhataEvent.create({
        data: {
          ...common,
          id: 'khata-refund:' + org,
          kind: 'PAYMENT',
          amountMinor: 20,
          settlesChargeId: charge.id,
        },
      });
      await db.pharmacyKhataEvent.create({
        data: {
          ...common,
          kind: 'DISHONOURED_CHEQUE',
          amountMinor: 150,
          settlesChargeId: payment.id,
        },
      });
      const { readKhataAgingMinor } = await import('./reports');
      const expected = await readKhataAgingMinor(db, [branch]);
      const saved = org + '_other';
      await db.$queryRaw`SELECT set_config('app.current_branch_id',${saved},true)`;
      const query = (chart: 'creditDay' | 'creditCustomer' | 'creditAge') =>
        readVisualChart(db, branches, 'Asia/Karachi', { chart, preset: 'custom', custom });
      expect((await query('creditDay')).rows).toMatchObject([{ amount: 500, base: 150 }]);
      expect((await query('creditCustomer')).rows).toMatchObject([
        { label: 'Sample family', amount: 500 },
      ]);
      expect((await query('creditAge')).rows).toMatchObject([
        { label: '90 days or more', amount: expected },
      ]);
      expect(
        await db.$queryRaw`SELECT current_setting('app.current_branch_id',true) AS id`
      ).toEqual([{ id: saved }]);
    });
  });
  it('reconciles posted goods receipt cost and supplier return credit', async () => {
    await scoped.withTenantDb(org, async (db) => {
      const at = new Date(day + 'T08:00:00Z');
      const supplier = await db.pharmacySupplier.create({
        data: {
          name: 'Sample supplier',
          authorized: true,
          licences: {
            create: {
              licenceType: 'DRUG_SALE',
              licenceNumber: 'DSL',
              issuingAuthority: 'DRAP',
              issuedAt: new Date('2025-01-01'),
              expiresAt: new Date('2028-01-01'),
              verifiedAt: new Date('2025-01-02'),
            },
          },
        },
      });
      const location = await db.pharmacyStockLocation.create({
        data: { branchId: branch, code: 'TEST', kind: 'STORE', name: 'Test' },
      });
      const receipt = await db.pharmacyGoodsReceipt.create({
        data: {
          branchId: branch,
          reference: 'receipt',
          supplierId: supplier.id,
          supplierInvoiceRef: 'invoice',
          supplierInvoiceDate: at,
          warrantyEvidenceRef: 'evidence',
          receivedByUserId: 'cashier',
          receivedAt: at,
          directPurchase: true,
          bypassReason: 'Direct purchase',
          bypassApprovedByUserId: 'owner',
          bypassApprovedAt: at,
          lines: {
            create: {
              lineNumber: 1,
              medicineId: medicine,
              packLevelId: branch + '_pack',
              batchNumber: 'sample',
              printedExpiry: new Date('2030-01-01'),
              expiryPrecision: 'DAY',
              printedMrpMinor: 100,
              canonicalUnitsPerPack: 1,
              receivedPacks: 11,
              receivedCanonicalUnits: 11,
              acceptedCanonicalUnits: 11,
              invoicedPricePerPackMinor: 50,
              unitCostMinor: 50,
              stockLocationId: location.id,
              inventoryLotId: branch + '_lot',
            },
          },
        },
      });
      await db.pharmacyGoodsReceipt.update({
        where: { id: receipt.id },
        data: { status: 'POSTED', postedAt: at },
      });
      const { postGoodsReceiptEntry } = await import('./finance-postings');
      await postGoodsReceiptEntry(
        db,
        { organizationId: org, branchId: branch, actorId: 'cashier' },
        { goodsReceiptId: receipt.id, at }
      );
      const returnNote = await db.pharmacyPurchaseReturn.create({
        data: {
          supplierId: supplier.id,
          branchId: branch,
          reference: 'return',
          kind: 'PURCHASE_RETURN',
          status: 'DISPATCHED',
          createdByUserId: 'cashier',
          submittedByUserId: 'cashier',
          submittedAt: at,
          dispatchedByUserId: 'cashier',
          dispatchedAt: at,
        },
      });
      const line = await db.pharmacyPurchaseReturnLine.create({
        data: {
          branchId: branch,
          purchaseReturnId: returnNote.id,
          lineNumber: 1,
          inventoryLotId: branch + '_lot',
          stockLocationId: location.id,
          quantityUnits: 1,
          reason: 'Return',
          returnWindowEndsAt: at,
          expectedCreditMinor: 50,
        },
      });
      const query = (chart: 'purchaseDay' | 'purchaseSupplier' | 'supplierReturn') =>
        readVisualChart(db, branches, 'Asia/Karachi', { chart, preset: 'custom', custom });
      expect((await query('purchaseDay')).rows).toMatchObject([{ amount: 550, base: 1000 }]);
      expect((await query('purchaseSupplier')).rows).toMatchObject([
        { amount: 550, label: supplier.name },
      ]);
      expect((await query('supplierReturn')).rows).toMatchObject([
        { amount: line.expectedCreditMinor, label: supplier.name },
      ]);
    });
  });
  it('shows closed shift variances under both shift and cashier', async () => {
    await scoped.withTenantDb(org, async (db) => {
      const { seedDepartments } = await import('@/lib/test-support/departments');
      await seedDepartments(db, [org], ['LEADERSHIP']);
      const actor = await db.user.create({
        data: {
          email: org + '@example.test',
          name: 'Test cashier',
          department: 'LEADERSHIP',
          title: 'Cashier',
          role: 'EMPLOYEE',
          status: 'ACTIVE',
        },
      });
      const scope = { organizationId: org, branchId: branch, actorId: actor.id };
      await db.pharmacyBranch.update({
        where: { id: branch },
        data: { cashShiftsEnabled: true, cashShiftVarianceToleranceMinor: 50 },
      });
      const drawer = await db.pharmacyDrawerSession.create({
        data: {
          branchId: branch,
          cashShifts: true,
          deviceId: 'sample-device',
          businessDate: new Date(day),
          openedByActorId: actor.id,
          openingFloatMinor: 100,
        },
      });
      const shift = await db.pharmacyCashShift.create({
        data: {
          branchId: branch,
          drawerSessionId: drawer.id,
          deviceId: drawer.deviceId,
          businessDate: drawer.businessDate,
          sequence: 1,
          cashierId: actor.id,
          openedByActorId: actor.id,
          openingFloatMinor: 100,
        },
      });
      const { closePharmacyCashShift } = await import('./cash-shifts');
      const { report } = await closePharmacyCashShift(
        db,
        scope,
        { shiftId: shift.id, countedCashMinor: 90, varianceNote: 'Test' },
        { actorIsManager: true }
      );
      for (const chart of REPORT_CHARTS['Cash and shifts']) {
        const result = await readVisualChart(db, branches, 'Asia/Karachi', {
          chart,
          preset: 'custom',
          custom,
        });
        expect(result.rows).toMatchObject([{ amount: report.varianceMinor }]);
      }
    });
  });
  it('distinguishes stock activity details across reporting branches', async () => {
    await scoped.withTenantDb(org, async (db) => {
      const [clock] = await db.$queryRaw<{ ms: bigint }[]>`
        SELECT floor(extract(epoch FROM CURRENT_TIMESTAMP) * 1000)::bigint AS ms`;
      const at = new Date(Number(clock!.ms));
      const batch = await db.pharmacyManufacturingBatch.create({
        data: {
          medicineId: medicine,
          batchNumber: 'EXP-SHARED',
          expiresAt: new Date(+at + 86_400_000),
        },
      });
      const east = { id: org + '_stock_EAS', code: 'EAS', name: 'East' };
      const west = { id: org + '_stock_WST', code: 'WST', name: 'West' };
      const outside = { id: org + '_stock_OUT', code: 'OUT', name: 'Outside' };
      for (const [site, units] of [
        [east, 2],
        [west, 3],
        [outside, 8],
      ] as const) {
        const branchId = site.id;
        await db.pharmacyBranch.create({
          data: { ...site, addressLine: 'Test', city: 'Lahore', provinceCode: 'PB' },
        });
        const location = await db.pharmacyStockLocation.create({
          data: { branchId, code: 'STORE', name: 'Shelf', kind: 'STORE' },
        });
        const lot = await db.pharmacyInventoryLot.create({
          data: {
            branchId,
            manufacturingBatchId: batch.id,
            packLevelId: branch + '_pack',
            unitsPerPack: 1,
            supplierName: 'OPENING',
            supplierInvoiceRef: branchId,
            unitCostMinor: 50,
            printedMrpMinor: 100,
            receivedAt: at,
          },
        });
        await db.pharmacyStockMovement.create({
          data: {
            branchId,
            inventoryLotId: lot.id,
            stockLocationId: location.id,
            kind: 'OPENING',
            occurredAt: at,
            disposition: 'AVAILABLE',
            quantityUnits: units,
            sealedPackDelta: units,
            actorId: 'sample',
            idempotencyKey: lot.id,
          },
        });
        // The last stockout signal is still fresh when stock arrives.
        const computedAt = new Date(+at - 60_000);
        await db.pharmacyStockSignal.create({
          data: {
            branchId,
            medicineId: medicine,
            kind: 'STOCKOUT',
            dedupKey: branchId,
            cause: 'Short',
            ownerUserId: 'fixture',
            dueAt: at,
            explanation: 'Shortage',
            dataWindowStart: computedAt,
            dataWindowEnd: computedAt,
            sourceObservedAt: computedAt,
            computedAt,
            freshnessSeconds: 3600,
            confidence: 'EXACT',
            neededUnits: units,
            onHandUnits: 0,
            inboundUnits: 0,
          },
        });
        const sale = await db.pharmacySale.create({
          data: {
            branchId,
            status: 'COMPLETED',
            createdByUserId: 'sample',
            businessDate: new Date(day),
            completedAt: new Date(day + 'T12:00:00Z'),
          },
        });
        await db.pharmacySaleLine.create({
          data: {
            branchId,
            saleId: sale.id,
            medicineId: medicine,
            presentationId: branch + '_presentation',
            packLevelId: branch + '_pack',
            saleUnit: 'PACK',
            quantity: units,
            canonicalUnitsPerSaleUnit: 1,
            canonicalUnits: units,
            unitPriceMinor: 100,
            grossMinor: 100 * units,
            proRataCeilingMinor: 100 * units,
            unitCostMinor: 50,
            idempotencyKey: sale.id,
          },
        });
      }

      const scope = [{ id: east.id }, { id: west.id }];
      for (const [chart, bucket, detail, eastAmount, westAmount] of [
        ['stockout', medicine, 'Shortage', 2, 3],
        ['stockExpiry', '30', 'Sample tablets · EXP-SHARED', 100, 150],
        ['slowUnits', medicine, day + ' · Sample tablets', 2, 3],
      ] as const) {
        const input = { chart, preset: 'custom', custom } as const;
        const report = await readVisualChart(db, scope, 'UTC', input);
        const total = eastAmount + westAmount;
        expect(report.rows).toMatchObject(
          chart === 'stockExpiry'
            ? ['30', '60', '90'].map((key) => ({
                key,
                label: 'Within ' + key + ' days',
                amount: total,
                value: total,
              }))
            : [{ key: medicine, label: 'Sample tablets', amount: total, value: total }]
        );
        const drill = { ...input, bucket };
        const single = await readVisualChart(db, [{ id: east.id }], 'UTC', drill);
        expect(single.rows).toMatchObject([
          { label: detail, amount: eastAmount, value: eastAmount },
        ]);
        const details = await readVisualChart(db, scope, 'UTC', drill);
        const rows = details.rows.sort((a, b) => a.amount - b.amount);
        expect(rows).toMatchObject([
          { amount: eastAmount, value: eastAmount },
          { amount: westAmount, value: westAmount },
        ]);
        const labels = [detail + ' · East (EAS)', detail + ' · West (WST)'];
        const matching = rows.filter((row, i) => row.label === labels[i]);
        expect.soft(matching.length, chart + ' branch labels').toBe(2);
      }
    });
  });
  it('filters stockouts by branch stock history before ranking and drilldown', async () => {
    await scoped.withTenantDb(org, async (db) => {
      const [clock] = await db.$queryRaw<{ ms: bigint }[]>`
        SELECT floor(extract(epoch FROM CURRENT_TIMESTAMP) * 1000)::bigint AS ms`;
      const at = new Date(Number(clock!.ms));
      const opening = new Date(+at - 86_400_000);
      const sold = org + '_sold';
      const empty = org + '_empty';
      // Ten larger catalogue-only signals would crowd the depleted medicine out of the ranking.
      const catalogue = Array.from({ length: 10 }, (_, i) => org + '_catalogue_' + i);
      await db.medicine.createMany({
        data: catalogue.map((id) => ({
          id,
          productName: id,
          productFamily: 'PHARMACEUTICAL' as const,
        })),
      });

      async function seedBranch(branchId: string, medicineIds: string[]) {
        await db.pharmacyBranch.create({
          data: {
            id: branchId,
            code: branchId,
            name: branchId,
            addressLine: 'Test',
            city: 'Lahore',
            provinceCode: 'PB',
          },
        });
        const location = await db.pharmacyStockLocation.create({
          data: { branchId, code: 'STORE', name: 'Shelf', kind: 'STORE' },
        });
        // A zero-unit opening still creates a dated lot, but no OPENING movement.
        const lot = await db.pharmacyInventoryLot.create({
          data: {
            branchId,
            manufacturingBatchId: branch + '_batch',
            packLevelId: branch + '_pack',
            unitsPerPack: 1,
            supplierName: 'OPENING',
            supplierInvoiceRef: branchId,
            unitCostMinor: 50,
            printedMrpMinor: 100,
            receivedAt: opening,
          },
        });
        const stock = {
          branchId,
          inventoryLotId: lot.id,
          stockLocationId: location.id,
          actorId: 'sample',
          disposition: 'AVAILABLE' as const,
        };
        if (branchId === sold) {
          for (const [kind, units] of [
            ['OPENING', 7],
            ['SALE', -7],
          ] as const) {
            await db.pharmacyStockMovement.create({
              data: {
                ...stock,
                kind,
                quantityUnits: units,
                sealedPackDelta: units,
                occurredAt: kind === 'OPENING' ? opening : at,
                idempotencyKey: lot.id + kind,
              },
            });
          }
        }
        const signals = evaluateStockSignals({
          organizationId: org,
          branchId,
          at,
          sourceObservedAt: at,
          lots: [],
          inbound: [],
          countVariances: [],
          safetyStocks: medicineIds.map((medicineId) => ({
            medicineId,
            approvedAt: opening,
            coverageDays: 30,
            safetyStockUnits: medicineId === medicine ? 5 : 12,
          })),
        });
        await db.pharmacyStockSignal.createMany({
          data: signals.map((signal) => ({ ...signal, branchId })),
        });
        return stock;
      }

      await seedBranch(sold, [medicine, ...catalogue]);
      const unstocked = await seedBranch(empty, [medicine]);
      const scope = [{ id: sold }, { id: empty }];
      const input = { chart: 'stockout', preset: 'custom', custom } as const;
      const report = await readVisualChart(db, scope, 'UTC', input);
      expect(report.rows, 'stockout history before ranking').toHaveLength(1);
      expect(report.rows).toMatchObject([{ key: medicine, value: 5 }]);
      const drill = { ...input, bucket: medicine };
      expect((await readVisualChart(db, scope, 'UTC', drill)).rows).toMatchObject([{ value: 5 }]);
      const emptyDetails = () => readVisualChart(db, [{ id: empty }], 'UTC', drill);
      expect((await emptyDetails()).rows).toEqual([]);

      // Reverse both sides of a sale. The positive reversal is not stock history either.
      const receipt = {
        ...unstocked,
        kind: 'RECEIPT' as const,
        occurredAt: opening,
        quantityUnits: 1,
        sealedPackDelta: 1,
      };
      const received = await db.pharmacyStockMovement.create({
        data: { ...receipt, idempotencyKey: empty + '_receipt' },
      });
      const sale = await db.pharmacyStockMovement.create({
        data: {
          ...receipt,
          kind: 'SALE',
          quantityUnits: -1,
          sealedPackDelta: -1,
          idempotencyKey: empty + '_sale',
        },
      });
      for (const original of [sale, received]) {
        await db.pharmacyStockMovement.create({
          data: {
            ...receipt,
            kind: 'ADJUSTMENT',
            reversesMovementId: original.id,
            quantityUnits: -original.quantityUnits,
            sealedPackDelta: -original.sealedPackDelta,
            occurredAt: at,
            idempotencyKey: original.id + '_reversal',
          },
        });
      }
      await db.pharmacyStockMovement.createMany({
        data: [
          { ...receipt, disposition: 'QUARANTINE', idempotencyKey: empty + '_held' },
          { ...receipt, occurredAt: new Date(+at + 1), idempotencyKey: empty + '_future' },
        ],
      });
      expect((await emptyDetails()).rows).toEqual([]);
    });
  });
  it('matches command centre expiry balances and excludes stale stockout signals', async () => {
    await scoped.withTenantDb(org, async (db) => {
      const { readExpiryBalances } = await import('./reports');
      // Use the transaction clock at JavaScript Date precision, independent of the session zone.
      const [clock] = await db.$queryRaw<{ ms: bigint }[]>`
        SELECT floor(extract(epoch FROM CURRENT_TIMESTAMP) * 1000)::bigint AS ms`;
      const at = new Date(Number(clock!.ms));
      const location = await db.pharmacyStockLocation.create({
        data: { branchId: branch, code: 'EXP', name: 'Shelf', kind: 'STORE' },
      });
      // Fixed 24-hour days keep the expected cutoffs independent of local DST changes.
      const dayMs = 86_400_000;
      const receivedAt = new Date(at.getTime() - dayMs);
      for (const { offsetMs, unitCostMinor } of [
        { offsetMs: -1, unitCostMinor: 80 },
        { offsetMs: 0, unitCostMinor: 90 },
        { offsetMs: 1, unitCostMinor: 1 },
        { offsetMs: 30 * dayMs - 1, unitCostMinor: 2 },
        { offsetMs: 30 * dayMs, unitCostMinor: 3 },
        { offsetMs: 60 * dayMs - 1, unitCostMinor: 4 },
        { offsetMs: 60 * dayMs, unitCostMinor: 5 },
        { offsetMs: 90 * dayMs - 1, unitCostMinor: 6 },
        { offsetMs: 90 * dayMs, unitCostMinor: 7 },
        { offsetMs: 180 * dayMs - 1, unitCostMinor: 8 },
        { offsetMs: 180 * dayMs, unitCostMinor: 9 },
      ]) {
        const batch = await db.pharmacyManufacturingBatch.create({
          data: {
            medicineId: medicine,
            batchNumber: 'EXP-' + offsetMs,
            expiresAt: new Date(at.getTime() + offsetMs),
          },
        });
        const lot = await db.pharmacyInventoryLot.create({
          data: {
            branchId: branch,
            manufacturingBatchId: batch.id,
            packLevelId: branch + '_pack',
            unitsPerPack: 1,
            supplierName: 'Test',
            supplierInvoiceRef: 'EXP-' + offsetMs,
            unitCostMinor,
            printedMrpMinor: 100,
            receivedAt,
          },
        });
        await db.pharmacyStockMovement.create({
          data: {
            branchId: branch,
            inventoryLotId: lot.id,
            stockLocationId: location.id,
            kind: 'RECEIPT',
            occurredAt: receivedAt,
            disposition: 'AVAILABLE',
            quantityUnits: 10,
            sealedPackDelta: 10,
            looseUnitDelta: 0,
            actorId: 'synthetic',
            idempotencyKey: lot.id,
          },
        });
      }
      // Only the fresh signal and the one exactly at its deadline contribute 3 + 5 units.
      for (const { ageMs, neededUnits } of [
        { ageMs: 0, neededUnits: 3 },
        { ageMs: 3_600_000, neededUnits: 5 },
        { ageMs: 3_600_001, neededUnits: 11 },
        { ageMs: 7_200_000, neededUnits: 13 },
      ]) {
        const computedAt = new Date(at.getTime() - ageMs);
        await db.pharmacyStockSignal.create({
          data: {
            branchId: branch,
            medicineId: medicine,
            kind: 'STOCKOUT',
            dedupKey: 'test-' + ageMs,
            cause: 'Short',
            ownerUserId: 'fixture',
            dueAt: at,
            explanation: 'Shortage',
            dataWindowStart: computedAt,
            dataWindowEnd: computedAt,
            sourceObservedAt: computedAt,
            computedAt,
            freshnessSeconds: 3600,
            confidence: 'EXACT',
            neededUnits,
            onHandUnits: 0,
            inboundUnits: 0,
          },
        });
      }
      const query = (chart: 'stockExpiry' | 'stockout') =>
        readVisualChart(db, branches, 'Asia/Karachi', { chart, preset: 'custom', custom });
      // Ten units per lot. Each strict window includes costs 1 through 2, 4, 6 or 8.
      for (const timeZone of ['UTC', 'Asia/Karachi', 'America/New_York']) {
        await db.$queryRaw`SELECT set_config('TimeZone', ${timeZone}, true)`;
        const [expiry] = await readExpiryBalances(db, [branch]);
        expect.soft(expiry, timeZone).toMatchObject({ d30: 30, d60: 100, d90: 210, d180: 360 });
        expect.soft((await query('stockExpiry')).rows, timeZone).toMatchObject([
          { key: '30', value: 30 },
          { key: '60', value: 100 },
          { key: '90', value: 210 },
        ]);
        expect.soft((await query('stockout')).rows, timeZone).toMatchObject([{ value: 8 }]);
      }
    });
  });

  it('keeps displayed sales details on their original day when Karachi crosses 05:00', async () => {
    await scoped.withTenantDb(org, async (db) => {
      const before = new Date('2026-11-24T23:59:59.999Z');
      const cutoff = new Date('2026-11-25T00:00:00.000Z');
      const input = { chart: 'salesDay', preset: 'today' } as const;
      const displayed = await readVisualChart(db, branches, 'Asia/Karachi', input, before);
      expect(displayed.period).toEqual({ from: day, to: day });
      expect(displayed.rows).toMatchObject([{ key: day, value: 1000 }]);

      const live = await readVisualChart(db, branches, 'Asia/Karachi', input, cutoff);
      expect(live.period).toEqual({ from: '2026-11-25', to: '2026-11-25' });
      expect(live.rows).toEqual([]);

      const details = await readVisualChart(
        db,
        branches,
        'Asia/Karachi',
        { ...input, bucket: day, periodAnchor: displayed.periodAnchor },
        cutoff
      );
      expect(details.period).toEqual(displayed.period);
      expect(displayed.periodAnchor).toBe(before.toISOString());
      expect(live.periodAnchor).toBe(cutoff.toISOString());
      expect(details.rows.map((row) => row.amount).sort((a, b) => a - b)).toEqual([100, 900]);
      expect(details.rows.reduce((sum, row) => sum + row.amount, 0)).toBe(displayed.rows[0]!.value);
    });
  });

  it('compares only the distinct prior business dates across a split month boundary', async () => {
    await scoped.withTenantDb(org, async (db) => {
      const late = org + '_month_late';
      const midnight = org + '_month_midnight';
      // Supply clocks as the suite's main branch does. Stored changes must start in the future.
      const scope = [
        { id: late, businessDayEndsAtHistory: 5 },
        { id: midnight, businessDayEndsAtHistory: 0 },
      ];
      for (const { id } of scope) {
        await db.pharmacyBranch.create({
          data: {
            id,
            code: id,
            name: id,
            addressLine: 'Test',
            city: 'Karachi',
            provinceCode: 'SD',
          },
        });
      }
      await seedVisualReport(db, late, late + '_first', '2026-10-02', { includeUnposted: false });
      await seedVisualReport(db, late, late + '_current', '2026-11-30');
      await seedVisualReport(db, midnight, midnight + '_prior', '2026-11-30');

      // At 04:30 on December 1 in Karachi, November is still open at the late branch.
      // Its preceding 30 days are October 2–31. Only the midnight branch compares November 30.
      const prior = await readVisualChart(
        db,
        scope,
        'Asia/Karachi',
        { chart: 'salesDay', preset: 'month', previous: true },
        new Date('2026-11-30T23:30:00Z')
      );
      expect(prior.comparisonDates).toEqual([
        ...Array.from({ length: 30 }, (_, i) => shiftPharmacyDay('2026-10-02', i)),
        '2026-11-30',
      ]);
      expect(prior.rows).toMatchObject([
        { key: '2026-10-02', value: 900 },
        { key: '2026-11-30', value: 1000 },
      ]);
    });
  });
});
