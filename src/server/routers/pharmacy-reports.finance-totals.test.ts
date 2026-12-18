// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { createAssistantHelpers } from '@/lib/ai/context';
import { buildPharmacyReportTools } from '@/lib/ai/tools/pharmacy-reports';
import { PHARMACY_ROLE_TEMPLATES } from '@/lib/vertical-catalog';
import type { TRPCContext } from '../trpc';
import { pharmacyReportsRouter } from './pharmacy-reports';

vi.mock('server-only', () => ({}));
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
function fixture({ wide = false, business = 'shop', role = 'finance' } = {}) {
  const template = PHARMACY_ROLE_TEMPLATES.find((item) => item.key === role)!;
  const actor = {
    role: role === 'owner' ? 'ADMIN' : 'EMPLOYEE',
    status: 'ACTIVE',
    organization: { vertical: 'PHARMACY' },
    organizationRole: {
      key: role,
      isSystem: true,
      permissions: template.capabilities.map((capability) => ({ capability, effect: 'ALLOW' })),
    },
    permissionOverrides: wide ? [{ capability: 'pharmacy:all-branches', effect: 'ALLOW' }] : [],
  };
  const branches = ['north', 'south'].map((id) => ({ id, name: id }));
  const assignment = vi.fn().mockResolvedValue([{ branchId: 'north' }]);
  const read = vi.fn(async (sql: { text: string; values: unknown[] }) => {
    if (sql.text.includes('"cashVarianceMinor"') || sql.text.includes('"refundsMinor"')) {
      const money = sql.values.includes('south')
        ? { cashVarianceMinor: 9911, refundsMinor: 9922 }
        : totals;
      return [
        {
          ...money,
          salesMinor: 50000,
          marginMinor: 500,
          cashMinor: 1000,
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
    organization: { findUnique: async () => ({ timezone: 'UTC', currency: 'PKR' }) },
    pharmacyAnomalySignal: {
      findMany: async () =>
        ['CASH_VARIANCE', 'TENDER_MISMATCH', 'GHOST_RETURN', 'SHRINKAGE'].map((kind) => ({
          kind,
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
      expect(command.filters.branchIds).toEqual(['north']);
      expect(command.metrics).toMatchObject({ ...totals, safetyQueue: null });
      const file = await api.exportCsv({ ...period, report: 'period-summary' });
      expect(file.content).toContain('34.56');
      expect(file.content).not.toMatch(/private|99\.22/);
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

  it('refuses all total paths when the last assignment is removed but a personal grant remains', async () => {
    const { api, assignment, read } = fixture({ wide: true });
    assignment.mockResolvedValue([]);
    await expect(api.visualChart({ ...filters, chart: 'returnsDay' })).rejects.toMatchObject(
      denied
    );
    await expect(api.visualChart({ ...filters, chart: 'importedDay' })).rejects.toMatchObject(
      denied
    );
    await expect(api.commandCentre({ ...period, dashboard: true })).rejects.toMatchObject(denied);
    await expect(api.dashboardTrade({})).rejects.toMatchObject(denied);
    await expect(api.dailyTrade({ days: 1 })).rejects.toMatchObject(denied);
    await expect(api.exportCsv({ ...period, report: 'period-summary' })).rejects.toMatchObject(
      denied
    );
    expect(read).not.toHaveBeenCalled();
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
