// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { createAssistantHelpers } from '@/lib/ai/context';
import { buildPharmacyReportTools } from '@/lib/ai/tools/pharmacy-reports';
import { PHARMACY_ROLE_TEMPLATES } from '@/lib/vertical-catalog';
import type { TRPCContext } from '../trpc';
import { pharmacyReportsRouter } from './pharmacy-reports';

vi.mock('server-only', () => ({}));
const readArchive = vi.hoisted(() => vi.fn());
vi.mock('@/lib/pharmacy/imported-trade', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pharmacy/imported-trade')>()),
  readImportedTradeWindow: readArchive,
}));
vi.mock('@/server/audit', () => ({
  annotateAudit: vi.fn(),
  ipFromHeaders: vi.fn(),
  isAuditExcludedPath: () => true,
  recordTrpcAudit: vi.fn(),
}));

const period = { from: '2026-12-02', to: '2026-12-04' };
const filters = { preset: 'custom', custom: period } as const;
const denied = { code: 'FORBIDDEN' };
const totals = { cashVarianceMinor: -1234, refundsMinor: 3456 };

// Use real permissions, branch reach, procedures and SQL builders. The synthetic database
// returns different amounts for a query that accidentally includes the second branch.
function fixture({
  wide = false,
  business = 'shop',
  role = 'finance',
  wildcard = false,
  highRefunds = false,
} = {}) {
  const template = PHARMACY_ROLE_TEMPLATES.find((item) => item.key === role)!;
  const actor = {
    role: role === 'owner' || wildcard ? 'ADMIN' : 'EMPLOYEE',
    status: 'ACTIVE',
    organization: { vertical: 'PHARMACY' },
    organizationRole: {
      key: role,
      isSystem: true,
      permissions: template.capabilities.map((capability) => ({ capability, effect: 'ALLOW' })),
    },
    permissionOverrides: wildcard
      ? [{ capability: '*', effect: 'ALLOW' }]
      : wide
        ? [{ capability: 'pharmacy:all-branches', effect: 'ALLOW' }]
        : [],
  };
  const branches = ['north', 'south'].map((id) => ({ id, name: id }));
  const assignment = vi.fn().mockResolvedValue([{ branchId: 'north' }]);
  const read = vi.fn(async (sql: { text: string; values: unknown[] }) => {
    if (sql.text.includes('Abuzar daily summary')) {
      return [
        {
          key: period.from,
          label: period.from,
          amount: BigInt(5100),
          base: BigInt(0),
          included: 1,
          excluded: BigInt(0),
        },
      ];
    }
    if (sql.text.includes('WITH windows AS')) {
      const windows = JSON.parse(
        String(sql.values.find((value) => typeof value === 'string' && value.startsWith('[{')))
      ) as { id: string; date: string }[];
      return windows.map(({ id, date }) => ({
        date,
        salesMinor: 100,
        marginMinor: 40,
        refundsMinor: id === 'north' ? 200 : 800,
        cashVarianceMinor: id === 'north' ? -50 : 150,
        shortBranches: [id],
        overBranches: [],
        closedBranches: 1,
      }));
    }
    if (sql.text.includes('"cashVarianceMinor"') || sql.text.includes('"refundsMinor"')) {
      const refundBranches =
        sql.text.match(/FROM "pharmacy_refunds" r[\s\S]*?IN \(([^)]+)\)/)?.[1] ?? '';
      const money =
        !refundBranches && !sql.text.includes('FROM "pharmacy_daily_closes" c')
          ? { cashVarianceMinor: null, refundsMinor: null }
          : refundBranches
                .split(',')
                .some((key) => sql.values[Number(key.trim().slice(1)) - 1] === 'south')
            ? { cashVarianceMinor: 9911, refundsMinor: 9922 }
            : highRefunds
              ? { ...totals, refundsMinor: 50_000 }
              : totals;
      const assignedSales = sql.text
        .split('AS "salesMinor"')
        .at(-1)!
        .match(
          /FROM "pharmacy_sale_lines" l JOIN "pharmacy_sales" s ON [^;]*?WHERE l\."branchId" IN \(([^)]+)\) AND s\."status"='COMPLETED'[^;]*?AS "refundSalesMinor"/
        );
      return [
        {
          ...money,
          salesMinor: highRefunds ? 1_000_000 : sql.values.includes('south') ? 90000 : 50000,
          refundSalesMinor:
            assignedSales &&
            assignedSales[1]!
              .split(',')
              .map((key) => sql.values[Number(key.trim().slice(1)) - 1])
              .join(',') === 'north'
              ? 250_000
              : null,
          marginMinor: sql.values.includes('south') ? 500 : 100,
          cashMinor: sql.values.includes('south') ? 1000 : 600,
          reason: 'private note',
          receiptId: 'private bill',
        },
      ];
    }
    return [];
  });
  const count = vi.fn(async () => 0);
  const db = {
    user: {
      findUnique: vi.fn<
        (args: {
          select?: { organizationRole?: { select?: { key?: boolean; permissions?: unknown } } };
        }) => Promise<typeof actor | null>
      >(async () => actor),
      findFirst: async () => actor,
    },
    pharmacyBranch: {
      findMany: async ({ where }: { where: { id?: { in: string[] } } }) =>
        branches.filter(({ id }) => !where.id || where.id.in.includes(id)),
    },
    organization: {
      findUniqueOrThrow: async () => ({ createdAt: new Date('2020-01-01') }),
      findUnique: async () => ({ timezone: 'UTC', currency: 'PKR' }),
    },
    pharmacyOwnerDigestSetting: { findMany: async () => [] },
    pharmacyOwnerDigestCapture: {
      findMany: vi.fn(async ({ select }: { select: { metrics: boolean; rendered: boolean } }) => [
        {
          id: 'capture',
          branchId: 'north',
          businessDate: period.from,
          capturedAt: new Date(),
          branch: { name: 'North' },
          rendered: select.rendered ? 'private old close' : undefined,
          metrics: select.metrics
            ? [
                { key: 'salesMinor', value: 500, label: 'private text' },
                { key: 'refundsMinor', value: 234 },
                { key: 'cashVarianceMinor', value: 876 },
              ]
            : undefined,
        },
      ]),
    },
    pharmacyAnomalySignal: {
      findMany: async () =>
        ['CASH_VARIANCE', 'TENDER_MISMATCH', 'GHOST_RETURN', 'SHRINKAGE'].map((kind) => ({
          kind,
          id: kind,
          status: 'OPEN',
          computedAt: new Date('2026-12-03'),
          sourceObservedAt: new Date('2026-12-03'),
          scope: {},
          branchId: 'north',
          organizationId: 'shop',
        })),
    },
    pharmacyBranchAssignment: { findMany: assignment },
    pharmacyRecallNotice: { count },
    pharmacySupplierClaim: { count },
    pharmacyReceivingException: { count },
    branchRegulatoryProfile: { count },
    $queryRaw: read,
    $executeRaw: vi.fn(),
    $transaction: (work: (tx: unknown) => unknown) => work(db),
  };
  const api = pharmacyReportsRouter.createCaller({
    db,
    entitlements: {
      organizationId: 'shop',
      enabledModules: ['pharmacy-core', 'pharmacy-reports', 'pharmacy-finance', 'pharmacy-counter'],
    },
    session: {
      expires: 'later',
      user: { id: 'member', role: actor.role, status: 'ACTIVE', organizationId: 'shop' },
    },
    organization: { id: business, vertical: 'PHARMACY', currency: 'PKR', timezone: 'Asia/Karachi' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext);
  return { api, assignment, read, actor, db };
}

describe('Finance cash variance and refunds', () => {
  it.each([false, true])(
    'reads only assigned totals, even with a separate all-branches grant (%s)',
    async (wide) => {
      const { api, read } = fixture({ wide });
      for (const [chart, amount] of [
        ['cashDay', -1234],
        ['returnsDay', 3456],
      ] as const) {
        const result = await api.visualChart({ ...filters, chart });
        expect(result).toMatchObject({ period, rows: [], financeTotalMinor: amount });
        const sql = read.mock.calls.at(-1)![0];
        expect(sql.values).toContain('north');
        expect(sql.values).not.toContain('south');
        expect(sql.text).not.toMatch(/reason|cashier|medicine|receipt|patient/i);
        expect(JSON.stringify(result)).not.toContain('private');
      }
      const command = await api.commandCentre(period);
      expect(command.filters.branchIds).toEqual(wide ? ['north', 'south'] : ['north']);
      expect(command.metrics).toMatchObject({ ...totals, salesMinor: wide ? 90000 : 50000 });
      const file = await api.exportCsv({ ...period, report: 'period-summary' });
      expect(file.content).toContain('34.56');
      expect(file.content).not.toMatch(/private|99\.22/);
    }
  );

  it('uses only matched completed sales for the refund warning and labels the two scoped CSV rows', async () => {
    const { api } = fixture({ wide: true, highRefunds: true });
    const result = await api.commandCentre(period);
    expect(result.metrics).toMatchObject({ salesMinor: 1_000_000, refundsMinor: 50_000 });
    expect(result.metricScopes).toMatchObject({
      cashRefunds: {
        available: true,
        coverage: 'Assigned branches only (1 of 2 selected)',
        flags: { refundsMinor: { detail: expect.stringContaining('20.00%') } },
      },
    });
    expect(JSON.stringify(result)).not.toContain('refundSalesMinor');
    const csv = (await api.exportCsv({ ...period, report: 'period-summary' })).content;
    expect(csv).toMatch(/Sales.*10000\.00.*All available branches/);
    for (const label of ['Cash variance', 'Refunds']) {
      const row = csv
        .split('\n')
        .find((line) => line.startsWith(label) || line.startsWith('"' + label + '"'));
      expect(row).toContain('Assigned branches only (1 of 2 selected)');
      expect(row).not.toContain('All available branches');
    }
  });

  it('keeps owner summary scope and CSV unchanged', async () => {
    const { api, read } = fixture({ role: 'owner' });
    const result = await api.commandCentre(period);
    expect(result.metricScopes).toEqual({ safetyQueue: 'organization' });
    expect(result.metrics).toMatchObject({ salesMinor: 90000, refundsMinor: 9922 });
    expect(read.mock.calls.some(([sql]) => sql.text.includes('refundSalesMinor'))).toBe(false);
    const csv = (await api.exportCsv({ ...period, report: 'period-summary' })).content;
    expect(csv).toMatch(/Refunds.*99\.22.*All available branches/);
    expect(csv).not.toContain('Assigned branches only');
  });

  it('distinguishes different assignments of the same size across comparison periods', async () => {
    const { api, assignment } = fixture({ wide: true });
    const query = { ...filters, chart: 'returnsDay' as const };
    const current = await api.visualChart(query);
    const prior = await api.visualChart({ ...query, previous: true });
    expect(current.financeScope).toEqual(expect.any(String));
    expect(prior.financeScope).toEqual(current.financeScope);
    assignment.mockResolvedValue([{ branchId: 'south' }]);
    const changed = await api.visualChart({ ...query, previous: true });
    expect(changed.financeScope).not.toEqual(current.financeScope);
  });

  it.each(['cashDay', 'returnsDay'] as const)(
    'finance cutoff separates different business windows for %s',
    async (chart) => {
      const { api, db } = fixture();
      db.pharmacyBranch.findMany = async () => [
        { id: 'north', name: 'North', businessDayEndsAtHistory: 5 },
      ];
      const today = { chart, preset: 'today' } as const;
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        // Karachi closes at 05:00 local time, midnight UTC.
        vi.setSystemTime(new Date('2026-12-04T23:59:58Z'));
        const current = await api.visualChart(today);
        const fixed = await api.visualChart({ chart, ...filters });
        vi.setSystemTime(new Date('2026-12-04T23:59:59Z'));
        const prior = await api.visualChart({ ...today, previous: true });
        expect(current.period).toEqual({ from: '2026-12-04', to: '2026-12-04' });
        expect(prior.period).toEqual({ from: '2026-12-03', to: '2026-12-03' });
        expect(current.financeScope).toEqual(expect.any(String));
        expect(prior.financeScope).toEqual(current.financeScope);

        vi.setSystemTime(new Date('2026-12-05T00:00:00Z'));
        const fixedPrior = await api.visualChart({ chart, ...filters, previous: true });
        expect(fixed.financeScope).toEqual(expect.any(String));
        expect(fixedPrior.financeScope).toEqual(fixed.financeScope);

        const crossed = await api.visualChart({ ...today, previous: true });
        expect(crossed.period).toEqual(current.period);
        expect(crossed.financeScope).toEqual(expect.any(String));
        expect(crossed.financeScope).not.toEqual(current.financeScope);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('refuses detailed cash and return charts, including previous-period and table reads', async () => {
    const { api, read } = fixture();
    for (const chart of [
      'cashShift',
      'cashCashier',
      'returnMedicine',
      'physicalReason',
      'returnReason',
      'returnRate',
    ] as const)
      await expect(
        api.visualChart({ ...filters, chart, allRankedFigures: true })
      ).rejects.toMatchObject(denied);
    for (const chart of ['cashDay', 'returnsDay'] as const)
      await expect(
        api.visualChart({ ...filters, chart, bucket: period.from, previous: true })
      ).rejects.toMatchObject(denied);
    expect(read).not.toHaveBeenCalled();
  });

  it('rechecks the same reader after revocation and refuses unassigned or foreign branches', async () => {
    const { api, assignment, read } = fixture();
    await api.visualChart({ ...filters, chart: 'cashDay', branchId: 'north' });
    read.mockClear();
    for (const branchId of ['south', 'other-shop']) {
      await expect(
        api.visualChart({ ...filters, chart: 'returnsDay', branchId })
      ).rejects.toMatchObject(denied);
      await expect(
        api.exportCsv({ ...period, report: 'period-summary', branchId })
      ).rejects.toMatchObject(denied);
    }
    assignment.mockResolvedValue([]);
    await expect(
      api.visualChart({ ...filters, chart: 'cashDay', branchId: 'north' })
    ).rejects.toMatchObject(denied);
    await expect(api.commandCentre(period)).rejects.toMatchObject(denied);
    await expect(api.exportCsv({ ...period, report: 'period-summary' })).rejects.toMatchObject(
      denied
    );
    await expect(api.dashboardTrade({})).rejects.toMatchObject(denied);
    await expect(api.dailyTrade({ days: 1 })).rejects.toMatchObject(denied);
    expect(read).not.toHaveBeenCalled();
  });

  it.each(['personal', 'wildcard'])(
    'preserves other authorized metrics across revocation with a %s grant',
    async (grant) => {
      const { api, assignment } = fixture({ wide: true, wildcard: grant === 'wildcard' });
      const params = { ...filters, chart: 'returnsDay' as const };
      expect((await api.visualChart(params)).financeTotalMinor).toBe(3456);
      await expect(api.visualChart({ ...params, branchId: 'south' })).rejects.toMatchObject(denied);
      const command = await api.commandCentre(period);
      expect(command.filters.branchIds).toEqual(['north', 'south']);
      expect(command.metrics).toMatchObject({
        ...totals,
        salesMinor: 90000,
        marginMinor: 500,
        cashMinor: 1000,
      });
      const south = await api.commandCentre({ ...period, branchId: 'south' });
      expect(south.metrics).toMatchObject({
        salesMinor: 90000,
        refundsMinor: null,
        cashVarianceMinor: null,
      });
      assignment.mockResolvedValue([]);
      await expect(api.visualChart(params)).rejects.toMatchObject(denied);
      const after = await api.commandCentre(period);
      expect(after.metrics).toMatchObject({
        salesMinor: 90000,
        marginMinor: 500,
        cashMinor: 1000,
        refundsMinor: null,
        cashVarianceMinor: null,
      });
      const daily = await api.dailyTrade({ days: 1 });
      expect(daily.reduce((sum, p) => sum + p.salesMinor, 0)).toBe(200);
      expect(daily.reduce((sum, p) => sum + (p.marginMinor ?? 0), 0)).toBe(80);
      const dash = await api.dashboardTrade({ ...period, preset: 'custom' });
      expect(dash.total).toMatchObject({
        salesMinor: 600,
        marginMinor: 240,
        refundsMinor: null,
        cashVarianceMinor: null,
      });
      const file = await api.exportCsv({ ...period, report: 'period-summary' });
      expect(file.content).toContain('900.00');
      expect(file.content).toMatch(
        /Cash variance.*Unavailable · no assigned branch in this selection/
      );
      expect(file.content).toMatch(/Refunds.*Unavailable · no assigned branch in this selection/);
      expect(file.content).toContain('10.00');
      expect(file.content).toContain('5.00');
      expect(file.content).not.toMatch(/34\.56|99\.22/);
    }
  );

  it('keeps the dashboard period scalar separate from daily, branch, source and close context', async () => {
    const { api, assignment } = fixture({ wildcard: true });
    const input = { ...period, preset: 'custom' as const };
    const view = await api.dashboardTrade(input);
    expect(view.total).toMatchObject({
      salesMinor: 600,
      refundsMinor: 600,
      cashVarianceMinor: -150,
    });
    expect(view.total).not.toHaveProperty('shortBranches');
    expect(view).not.toHaveProperty('closedDays');
    expect(view.rows).toHaveLength(2);
    expect(view.points.length).toBeGreaterThan(3);
    const daily = await api.dailyTrade({ days: 2 });
    for (const point of [...daily, ...view.rows, ...view.points]) {
      expect(point).toHaveProperty('salesMinor');
      expect(point).not.toHaveProperty('refundsMinor');
      expect(JSON.stringify(point)).not.toMatch(
        /cashVariance|closedBranches|shortBranches|overBranches/
      );
    }
    assignment.mockResolvedValue([]);
    expect((await api.dashboardTrade(input)).total).toMatchObject({
      salesMinor: 600,
      refundsMinor: null,
      cashVarianceMinor: null,
    });
    const owner = await fixture({ role: 'owner' }).api.dashboardTrade(input);
    expect(owner.total).toMatchObject({
      salesMinor: 600,
      refundsMinor: 3000,
      cashVarianceMinor: 300,
      closedBranches: 6,
    });
    expect(owner.rows[1]).toMatchObject({ refundsMinor: 2400 });
  });

  it('separates offline mixed claims and does not disclose a detailed cash close with a wildcard', async () => {
    const { db, assignment } = fixture({ wildcard: true });
    const tools = buildPharmacyReportTools(
      createAssistantHelpers(
        {
          organizationId: 'shop',
          userId: 'member',
          role: 'ADMIN',
          enabledModules: ['pharmacy-reports'],
        },
        db as unknown as TRPCContext['db']
      )
    );
    const metrics = tools.askPharmacyReports.execute! as (input: unknown) => Promise<unknown>;
    const close = tools.askPharmacyCashCloseCheck.execute! as (input: unknown) => Promise<unknown>;
    const pack = tools.askPharmacyWorkPacks.execute! as (input: unknown) => Promise<unknown>;
    const work = await pack({
      report: 'daily_work_pack',
      branch: 'north',
      ...period,
      asOf: '2026-12-05T00:00:00Z',
    });
    expect(JSON.stringify(work)).toContain('SHRINKAGE');
    expect(JSON.stringify(work)).not.toMatch(/CASH_VARIANCE|TENDER_MISMATCH|GHOST_RETURN/);
    const ask = {
      ...period,
      metricKeys: ['salesMinor', 'cashMinor', 'marginMinor', 'refundsMinor'],
    };
    expect(await metrics(ask)).toMatchObject({
      claims: [
        { value: 90000, scope: { branchIds: ['north', 'south'] } },
        { value: 1000 },
        { value: 500 },
        { value: 3456, scope: { branchIds: ['north'] } },
      ],
    });
    const answer = await close({ branch: 'north', businessDate: period.from });
    expect(answer).toMatchObject({ kind: 'answer', totals });
    expect(JSON.stringify(answer)).not.toMatch(/drawer|finding|narrative|staff|private|counter/);
    assignment.mockResolvedValue([]);
    expect(await close({ branch: 'north', businessDate: period.from })).toMatchObject({
      kind: 'refusal',
    });
    expect(await metrics(ask)).toMatchObject({
      claims: [
        { value: 90000 },
        { value: 1000 },
        { value: 500 },
        { value: null, scope: { branchIds: [] } },
      ],
    });
  });

  it('keeps imported sales readable but only returns assigned imported refunds as a scalar', async () => {
    const { api, assignment, read } = fixture({ wildcard: true });
    readArchive.mockResolvedValue({
      coverage: period,
      days: [{ date: period.from, salesMinor: 5100, refundsMinor: 4242 }],
    });
    const imported = { ...filters, chart: 'importedRate' as const };
    expect(await api.visualChart(imported)).toMatchObject({ financeTotalMinor: 4242, rows: [] });
    expect(readArchive).toHaveBeenLastCalledWith('shop', [
      expect.objectContaining({ id: 'north' }),
    ]);
    await expect(api.visualChart({ ...imported, bucket: 'weekday' })).rejects.toMatchObject(denied);
    expect(assignment).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: 'shop',
          userId: 'member',
          active: true,
          branch: { organizationId: 'shop', active: true },
        },
      })
    );
    assignment.mockResolvedValue([]);
    await expect(api.visualChart(imported)).rejects.toMatchObject(denied);
    for (const chart of ['importedDay', 'importedWeekday'] as const) {
      const sales = await api.visualChart({ ...filters, chart });
      expect(sales).toMatchObject({
        financeSalesOnly: true,
        rows: [{ amount: 5100, value: 5100 }],
      });
      const values = JSON.stringify(read.mock.calls.at(-1)![0].values);
      expect(values).toContain('5100');
      expect(values).not.toContain('4242');
    }
  });

  it('checks the current business before reading any totals', async () => {
    const { api, read } = fixture({ business: 'other-shop' });
    await expect(api.visualChart({ ...filters, chart: 'returnsDay' })).rejects.toMatchObject(
      denied
    );
    await expect(api.exportCsv({ ...period, report: 'period-summary' })).rejects.toMatchObject(
      denied
    );
    await expect(api.commandCentre(period)).rejects.toMatchObject(denied);
    expect(read).not.toHaveBeenCalled();
  });

  it('keeps cash and refund evidence out of the financial anomaly list', async () => {
    const { api } = fixture();
    const signals = await api.anomalySignals(period);
    expect(signals.map((signal) => signal.kind)).toEqual(['SHRINKAGE']);
  });

  it('keeps the offline report tool on the same assigned branches after a revocation', async () => {
    const { db, assignment } = fixture({ wide: true });
    const helpers = createAssistantHelpers(
      {
        organizationId: 'shop',
        userId: 'member',
        role: 'EMPLOYEE',
        enabledModules: ['pharmacy-reports'],
      },
      db as unknown as TRPCContext['db']
    );
    const execute = buildPharmacyReportTools(helpers).askPharmacyReports.execute! as (input: {
      metricKeys: string[];
      from: string;
      to: string;
    }) => Promise<unknown>;
    const query = { ...period, metricKeys: ['cashVarianceMinor', 'refundsMinor'] };
    expect(await execute(query)).toMatchObject({
      kind: 'answer',
      branches: [{ id: 'north' }],
      claims: [{ value: -1234 }, { value: 3456 }],
    });
    assignment.mockResolvedValue([]);
    expect(await execute(query)).toMatchObject({ kind: 'refusal' });
  });

  it('does not fall back to a detail read when the member disappears during authorization', async () => {
    const { api, db, read, actor } = fixture();
    db.user.findUnique.mockImplementation(async ({ select }) => {
      const role = select?.organizationRole?.select;
      return role?.key && !role.permissions ? null : actor;
    });
    await expect(api.visualChart({ ...filters, chart: 'cashShift' })).rejects.toMatchObject(denied);
    expect(read).not.toHaveBeenCalled();
  });

  it('never forwards captured owner text or a daily refund series after a role change', async () => {
    const { db, api } = fixture({ wildcard: true });
    const finance = await api.digestOverview();
    expect(db.pharmacyOwnerDigestCapture.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ metrics: true, rendered: false }),
      })
    );
    expect(finance.history[0]).toMatchObject({ branch: { name: 'North' } });
    expect(finance.history[0]).not.toHaveProperty('metrics');
    expect(finance.history[0].rendered).toContain('5.00');
    expect(JSON.stringify(finance.history)).not.toMatch(/private|2\.34|8\.76|refundsMinor/);
    const owner = await fixture({ role: 'owner' }).api.digestOverview();
    expect(owner.history[0].rendered).toBe('private old close');
  });

  it('retains the owner’s independent detail access', async () => {
    const { api, read } = fixture({ role: 'owner' });
    await api.visualChart({ ...filters, chart: 'cashShift', bucket: 'shift' });
    expect(read.mock.calls[0][0].text).toContain('pharmacy_cash_shifts');
  });

  it('keeps current report denials and owner-only decisions authoritative', async () => {
    const { api, actor, read } = fixture();
    await expect(
      api.acknowledgeAnomaly({ branchId: 'north', signalId: 'signal', reason: 'fixture' })
    ).rejects.toMatchObject(denied);
    actor.permissionOverrides.push({ capability: 'reports:financial', effect: 'DENY' });
    await expect(api.visualChart({ ...filters, chart: 'cashDay' })).rejects.toMatchObject(denied);
    expect(read).not.toHaveBeenCalled();
  });
});
