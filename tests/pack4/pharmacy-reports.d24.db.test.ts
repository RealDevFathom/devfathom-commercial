import { describe, expect, it, vi } from 'vitest';
import { PHARMACY_PROCEDURE_GATES } from '@/lib/abac/pharmacy-procedure-gates';
import { pharmacyDashboardDefault } from '@/lib/pharmacy/dashboard';
import { SUPPORT_SESSION_REFUSED_MESSAGE } from '@/lib/tenancy/support-session-rule';
import {
  dates,
  day,
  evidence,
  fixture,
  now,
  period,
  runtimeUrl,
  seedRetryEvidence,
  type Api,
  type Evidence,
  type Gate,
} from './pharmacy-reports.d24.b';

// Request audit normally writes asynchronously, outside the fixture transaction.
// Domain events and every report read/write still use the real request transaction.
vi.mock('@/server/audit', async (load) => ({
  ...(await load<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

type Mode =
  | 'explicit'
  | 'manager'
  | 'bounded'
  | 'comparison'
  | 'branches'
  | 'digest'
  | 'supplier'
  | 'catalog'
  | 'layout';
type Case = {
  run: (api: Api, target: Evidence) => Promise<unknown>;
  gate: Gate;
  mode: Mode;
  mutation?: true;
  record?: true;
};

const asOf = now.toISOString();
const filters = ({ branchId }: Evidence) => ({ branchId, ...period });
const decision = ({ branchId, signal }: Evidence) => ({
  branchId,
  signalId: signal,
  reason: 'Synthetic review',
});
const filing = ({ branchId }: Evidence) => ({
  branchId,
  occurredAt: dates.from,
  kind: 'ADVERSE_DRUG_REACTION' as const,
  assertedDescription: 'Synthetic report for D24',
});
const calendar = ({ branchId }: Evidence) => ({
  branchId,
  kind: 'CUSTOM' as const,
  label: 'Synthetic calendar edit',
  startDate: period.from,
  endDateExclusive: now.toISOString().slice(0, 10),
});
const layout = pharmacyDashboardDefault('ADMIN');
layout.widgets[0]!.span = layout.widgets[0]!.span === 'wide' ? 'compact' : 'wide';

const matrix = {
  exportCsv: {
    gate: 'financial',
    mode: 'explicit',
    run: (api, e) => api.exportCsv({ ...filters(e), report: 'period-summary' }),
  },
  visualChart: {
    gate: 'financial',
    mode: 'explicit',
    run: (api, e) => api.visualChart({ chart: 'salesDay', preset: 'today', branchId: e.branchId }),
  },
  categoryGrowth: {
    gate: 'financial',
    mode: 'bounded',
    run: (api, e) => api.categoryGrowth({ ...filters(e), configuration: [] }),
  },
  marketing: { gate: 'financial', mode: 'bounded', run: (api, e) => api.marketing(filters(e)) },
  winBackPreview: {
    gate: 'financial',
    mode: 'bounded',
    run: (api, e) => api.winBackPreview({ branchId: e.branchId, page: 1 }),
  },
  lostSalesRecovery: {
    gate: 'financial',
    mode: 'bounded',
    run: (api, e) => api.lostSalesRecovery(filters(e)),
  },
  createPharmacovigilanceReport: {
    gate: 'filing',
    mode: 'explicit',
    mutation: true,
    // X11b: the same attempt reuses its key. Two unkeyed filings represent separate reports.
    run: (api, e) =>
      api.createPharmacovigilanceReport({ ...filing(e), clientRequestKey: 'd24-filing-attempt' }),
  },
  transitionPharmacovigilanceReport: {
    gate: 'safety',
    mode: 'explicit',
    mutation: true,
    record: true,
    run: (api, e) =>
      api.transitionPharmacovigilanceReport({
        branchId: e.branchId,
        id: e.pv,
        state: 'UNDER_REVIEW',
      }),
  },
  recordPharmacovigilanceSubmission: {
    gate: 'safety',
    mode: 'explicit',
    mutation: true,
    record: true,
    run: (api, e) =>
      api.recordPharmacovigilanceSubmission({
        branchId: e.branchId,
        id: e.ready,
        state: 'SUBMITTED',
        externalReference: 'D24-FIXTURE',
      }),
  },
  exportPharmacovigilanceDrap: {
    gate: 'safety',
    mode: 'explicit',
    run: (api, e) => api.exportPharmacovigilanceDrap({ branchId: e.branchId, ...dates }),
  },
  branches: { gate: 'module', mode: 'branches', run: (api) => api.branches({ dashboard: true }) },
  suppliers: { gate: 'operational', mode: 'supplier', run: (api) => api.suppliers() },
  filterOptions: {
    gate: 'operational',
    mode: 'manager',
    run: (api, { branchId }) => api.filterOptions({ dimension: 'batch', branchId, search: '' }),
  },
  replenishment: {
    gate: 'operational',
    mode: 'manager',
    run: (api, e) =>
      api.replenishment({
        branchId: e.branchId,
        medicineId: 'synthetic-medicine',
        historyStartDate: period.from,
        originDate: period.to,
        horizonDays: 1,
        method: 'RECENT_MEAN',
      }),
  },
  seasonalCalendar: {
    gate: 'operational',
    mode: 'bounded',
    run: (api, e) => api.seasonalCalendar({ branchId: e.branchId }),
  },
  saveSeasonalWindow: {
    gate: 'financial',
    mode: 'bounded',
    mutation: true,
    record: true,
    run: (api, e) => api.saveSeasonalWindow({ ...calendar(e), id: e.window }),
  },
  deleteSeasonalWindow: {
    gate: 'financial',
    mode: 'bounded',
    mutation: true,
    record: true,
    run: (api, e) => api.deleteSeasonalWindow({ branchId: e.branchId, id: e.window }),
  },
  saltSpikes: { gate: 'operational', mode: 'bounded', run: (api, e) => api.saltSpikes(filters(e)) },
  dailyWorkPack: {
    gate: 'operational',
    mode: 'manager',
    run: (api, e) => api.dailyWorkPack({ ...filters(e), asOf }),
  },
  catalog: { gate: 'operational', mode: 'catalog', run: (api) => api.catalog() },
  branchComparison: {
    gate: 'financial',
    mode: 'comparison',
    run: (api) => api.branchComparison({ ...period, dashboard: true }),
  },
  staffingSuggestions: {
    gate: 'operational',
    mode: 'bounded',
    run: (api, e) => api.staffingSuggestions(filters(e)),
  },
  repeatPurchasing: {
    gate: 'financial',
    mode: 'bounded',
    run: (api, e) => api.repeatPurchasing({ ...filters(e), asOf }),
  },
  ownerWatch: {
    gate: 'operational',
    mode: 'explicit',
    run: (api, e) => api.ownerWatch({ section: 'approvals', branchId: e.branchId }),
  },
  dailyTrade: {
    gate: 'financial',
    mode: 'explicit',
    run: (api, e) => api.dailyTrade({ days: 1, branchId: e.branchId }),
  },
  dashboardTrade: {
    gate: 'financial',
    mode: 'explicit',
    run: (api, e) => api.dashboardTrade({ view: 'live', preset: 'today', branchId: e.branchId }),
  },
  ownerTrading: {
    gate: 'operational',
    mode: 'explicit',
    run: (api, e) => api.ownerTrading({ section: 'branches', branchId: e.branchId }),
  },
  commandCentre: {
    gate: 'operational',
    mode: 'explicit',
    run: (api, e) => api.commandCentre({ ...filters(e), dashboard: true }),
  },
  anomalySignals: {
    gate: 'financial',
    mode: 'bounded',
    run: (api, e) => api.anomalySignals(filters(e)),
  },
  expiryAdvice: {
    gate: 'financial',
    mode: 'bounded',
    run: (api, e) => api.expiryAdvice(filters(e)),
  },
  proposeExpiryReturn: {
    gate: 'financial',
    mode: 'bounded',
    mutation: true,
    run: (api, e) => api.proposeExpiryReturn({ branchId: e.branchId, lotId: e.lot }),
  },
  packAuthenticationFlags: {
    gate: 'financial',
    mode: 'bounded',
    run: (api, e) => api.packAuthenticationFlags(filters(e)),
  },
  acknowledgePackAuthenticationFlag: {
    gate: 'financial',
    mode: 'bounded',
    mutation: true,
    record: true,
    run: (api, e) => api.acknowledgePackAuthenticationFlag({ ...decision(e), signalId: e.scan }),
  },
  refreshAnomalies: {
    gate: 'financial',
    mode: 'bounded',
    mutation: true,
    run: (api, e) => api.refreshAnomalies(filters(e)),
  },
  acknowledgeAnomaly: {
    gate: 'financial',
    mode: 'bounded',
    mutation: true,
    record: true,
    run: (api, e) => api.acknowledgeAnomaly(decision(e)),
  },
  snoozeAnomaly: {
    gate: 'financial',
    mode: 'bounded',
    mutation: true,
    record: true,
    run: (api, e) =>
      api.snoozeAnomaly({
        ...decision(e),
        snoozedUntil: new Date(now.getTime() + day).toISOString(),
      }),
  },
  digestOverview: { gate: 'financial', mode: 'digest', run: (api) => api.digestOverview() },
  updateDigestSetting: {
    gate: 'financial',
    mode: 'bounded',
    mutation: true,
    run: (api, e) =>
      api.updateDigestSetting({ branchId: e.branchId, enabled: true, time: '08:30' }),
  },
  getPreferences: { gate: 'operational', mode: 'layout', run: (api) => api.getPreferences() },
  updatePreferences: {
    gate: 'operational',
    mode: 'layout',
    mutation: true,
    run: (api) => api.updatePreferences(layout),
  },
} satisfies Record<keyof Api, Case>;

const entries = Object.entries<Case>(matrix);
const mutations = entries.filter(([, entry]) => entry.mutation);
type Mutation = {
  [K in keyof typeof matrix]: (typeof matrix)[K] extends { mutation: true } ? K : never;
}[keyof typeof matrix];

async function outcome(work: Promise<unknown>) {
  try {
    return { ok: true as const, value: await work };
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error)) throw error;
    return { ok: false as const, code: error.code, message: error.message };
  }
}

const suite = runtimeUrl ? describe : describe.skip;
suite('D24 pharmacy Reports caller under runtime RLS', () => {
  it('keeps the procedure matrix and gate inventory complete', async () => {
    const { pharmacyReportsRouter } = await import('@/server/routers/pharmacy-reports');
    const procedures = pharmacyReportsRouter._def.procedures;
    expect(Object.keys(matrix).sort()).toEqual(Object.keys(procedures).sort());
    expect(mutations.map(([name]) => name).sort()).toEqual(
      Object.entries(procedures)
        .filter(([, procedure]) => procedure._def.type === 'mutation')
        .map(([name]) => name)
        .sort()
    );
    expect(
      Object.keys(PHARMACY_PROCEDURE_GATES)
        .filter((key) => key.startsWith('pharmacyReports.'))
        .sort()
    ).toEqual(
      Object.keys(matrix)
        .map((key) => `pharmacyReports.${key}`)
        .sort()
    );
  });

  it('filterOptions: returns catalogue and manufacturing IDs only in the caller’s scope', async () => {
    await fixture(async ({ target, foreign, withApi, state, seed }) => {
      const { ingredient, batchId } = await seed(async (db, org) => {
        await seedRetryEvidence(db, org, 'proposeExpiryReturn');
        const ingredient = await db.ingredient.create({ data: { name: 'Synthetic salt' } });
        const lot = await db.pharmacyInventoryLot.findUniqueOrThrow({
          where: { id: org.assigned.lot },
        });
        return { ingredient, batchId: lot.manufacturingBatchId };
      });
      const before = await state(target);
      const read = async (api: Api) => [
        await api.filterOptions({
          dimension: 'ingredient',
          search: 'SALT',
          selectedId: ingredient.id,
        }),
        await api.filterOptions({ dimension: 'batch', search: 'd24', selectedId: batchId }),
      ];
      expect(await withApi(target, target.member, {}, read)).toEqual([
        { options: [{ id: ingredient.id, label: ingredient.name }], more: false, hasMatches: true },
        {
          options: [{ id: batchId, label: expect.stringContaining('Batch D24') }],
          more: false,
          hasMatches: true,
        },
      ]);
      const empty = { options: [], more: false, hasMatches: false };
      expect(await withApi(foreign, foreign.member, {}, read)).toEqual([empty, empty]);
      expect(await state(target)).toEqual(before);
    });
  });

  it('exportCsv: exports the assigned period summary without changing branch data', async () => {
    await fixture(async ({ target, withApi, state }) => {
      const before = await state(target);
      const file = await withApi(target, target.member, {}, (api) =>
        matrix.exportCsv.run(api, target.assigned)
      );
      expect(file.filename).toBe(`pharmacy-period-summary-${period.from}-to-${period.to}.csv`);
      expect(file.contentType).toBe('text/csv; charset=utf-8');
      expect(file.content).toContain(`Branch scope,${target.assigned.branchId}\r\n`);
      expect(file.content).not.toContain(target.sibling.branchId);
      expect(await state(target)).toEqual(before);
    });
  });

  it('exportCsv: a support session cannot bypass the member’s report permissions', async () => {
    await fixture(async ({ target, withApi, state }) => {
      const before = await state(target);
      const out = await withApi(target, target.denied.financial, { support: true }, (api) =>
        outcome(matrix.exportCsv.run(api, target.assigned))
      );
      expect(out).toEqual({
        ok: false,
        code: 'FORBIDDEN',
        message: 'You do not have permission for this action.',
      });
      expect(await state(target)).toEqual(before);
    });
  });

  it('visualChart reads the assigned branch without changing its data', async () => {
    await fixture(async ({ target, withApi, state }) => {
      const before = await state(target);
      const result = await withApi(target, target.member, {}, (api) =>
        matrix.visualChart.run(api, target.assigned)
      );
      expect(result).toMatchObject({ rows: expect.any(Array), more: false });
      expect(await state(target)).toEqual(before);
    });
  });

  for (const [name, entry] of entries) {
    const { mode, run, gate } = entry;
    it(`${name}: isolates the foreign tenant without changing the target`, async () => {
      await fixture(async ({ target, foreign, withApi, state }) => {
        const before = await state(target);
        const foreignBefore = await state(foreign);
        const ask = (e: Evidence) =>
          withApi(foreign, foreign.member, {}, (api) => outcome(run(api, e)));
        if (['explicit', 'manager', 'bounded'].includes(mode)) {
          const out = await ask(target.assigned);
          const missing = await ask(evidence(`${target.id}_missing`));
          expect(out).toMatchObject({ ok: false, code: 'FORBIDDEN' });
          expect(out).toEqual(missing);
          expect(await state(foreign)).toEqual(foreignBefore);
        } else {
          // These procedures have no target parameter. A signed-in caller sees only
          // their tenant or their own preferences, never the target tenant's data.
          const out = await ask(target.assigned);
          expect(out).toMatchObject({ ok: true });
          expect(JSON.stringify(out)).not.toContain(target.id);
          if (mode === 'supplier')
            expect(out).toEqual({
              ok: true,
              value: [{ id: foreign.supplier.id, name: foreign.supplier.name }],
            });
          if (mode === 'catalog')
            expect(out).toMatchObject({ value: { currency: foreign.currency } });
          if (mode === 'layout')
            expect(out).toEqual({
              ok: true,
              value: name === 'getPreferences' ? pharmacyDashboardDefault('ADMIN') : layout,
            });
          const foreignAfter = await state(foreign);
          if (entry.mutation) {
            expect(
              foreignAfter.users.find((user) => user.id === foreign.member)?.preferences
            ).toEqual({ pharmacyDashboard: layout });
            expect(foreignAfter.users.filter((user) => user.id !== foreign.member)).toEqual(
              foreignBefore.users.filter((user) => user.id !== foreign.member)
            );
            expect({ ...foreignAfter, users: foreignBefore.users }).toEqual(foreignBefore);
          } else {
            expect(foreignAfter).toEqual(foreignBefore);
          }
        }
        expect(await state(target)).toEqual(before);
      });
    });

    it(`${name}: missing ${gate} admission is forbidden on the assigned branch`, async () => {
      await fixture(async ({ target, withApi, state }) => {
        const before = await state(target);
        const out = await withApi(
          target,
          target.denied[gate],
          { licensed: gate !== 'module' },
          (api) => outcome(run(api, target.assigned))
        );
        expect(await state(target)).toEqual(before);
        expect(out).toMatchObject({ ok: false, code: 'FORBIDDEN' });
      });
    });

    it(`${name}: excludes sibling branch data${['bounded', 'digest'].includes(mode) ? ' in an assignment-scoped caller' : ''}`, async () => {
      await fixture(async ({ target, withApi, state }) => {
        const before = await state(target);
        const options =
          mode === 'manager'
            ? { manager: true }
            : ['bounded', 'digest'].includes(mode)
              ? { branchScope: target.assigned.branchId }
              : {};
        const ask = (e: Evidence) =>
          withApi(target, mode === 'manager' ? target.manager : target.member, options, (api) =>
            outcome(run(api, e))
          );
        const out = await ask(target.sibling);
        if (['explicit', 'manager', 'bounded'].includes(mode)) {
          expect(out).toMatchObject({ ok: false, code: 'FORBIDDEN' });
          expect(out).toEqual(await ask(evidence(`${target.id}_missing`)));
        } else {
          expect(out).toMatchObject({ ok: true });
          expect(JSON.stringify(out)).not.toContain(target.sibling.branchId);
          if (['comparison', 'branches', 'digest'].includes(mode)) {
            expect(JSON.stringify(out)).toContain(target.assigned.branchId);
          }
          if (mode === 'supplier')
            expect(out).toEqual({
              ok: true,
              value: [{ id: target.supplier.id, name: target.supplier.name }],
            });
          if (mode === 'catalog')
            expect(out).toMatchObject({ value: { currency: target.currency } });
          if (mode === 'layout')
            expect(out).toEqual({
              ok: true,
              value: name === 'getPreferences' ? pharmacyDashboardDefault('ADMIN') : layout,
            });
        }
        const after = await state(target);
        if (name === 'updatePreferences') {
          expect(after.users.filter((u) => u.id !== target.member)).toEqual(
            before.users.filter((u) => u.id !== target.member)
          );
          expect(after.users.find((u) => u.id === target.member)?.preferences).toEqual({
            pharmacyDashboard: layout,
          });
          expect({ ...after, users: before.users }).toEqual(before);
        } else {
          expect(after).toEqual(before);
        }
      });
    });

    if (entry.record) {
      it(`${name}: an out-of-scope record matches the missing-record refusal`, async () => {
        await fixture(async ({ target, foreign, withApi, state }) => {
          const before = await state(target);
          const foreignBefore = await state(foreign);
          const ask = (e: Evidence) =>
            withApi(target, target.member, {}, (api) =>
              outcome(run(api, { ...e, branchId: target.assigned.branchId }))
            );
          const missing = await ask(evidence(`${target.id}_missing`));
          expect(missing).toMatchObject({ ok: false });
          expect(missing).not.toMatchObject({ code: 'FORBIDDEN' });
          expect(await ask(target.sibling)).toEqual(missing);
          expect(await ask(foreign.assigned)).toEqual(missing);
          expect(await state(target)).toEqual(before);
          expect(await state(foreign)).toEqual(foreignBefore);
        });
      });
    }
  }

  for (const [name, { run }] of mutations) {
    // Intended: support may run every pharmacyReports mutation (tests/fixtures/support-session-mutation-policy.ts:277-278); a denied actor stands in so no supported write runs.
    it(`${name}: leaves the support session to the member permissions`, async () => {
      await fixture(async ({ target, withApi, state }) => {
        const before = await state(target);
        const out = await withApi(target, target.support, { support: true }, (api) =>
          outcome(run(api, target.assigned))
        );
        expect(await state(target)).toEqual(before);
        expect(out).toEqual({
          ok: false,
          code: 'FORBIDDEN',
          message: 'You do not have permission for this action.',
        });
        expect(out).not.toMatchObject({ message: SUPPORT_SESSION_REFUSED_MESSAGE });
      });
    });
  }

  it('keeps different seasonal occurrences distinct even when their dates overlap', async () => {
    await fixture(async ({ target, withApi }) => {
      const occurrence = calendar(target.assigned);
      const save = (input: typeof occurrence) =>
        withApi(target, target.member, {}, (api) => api.saveSeasonalWindow(input));
      const first = await save(occurrence);
      const other = await save({ ...occurrence, label: 'Another season' });
      expect(other.id).not.toBe(first.id);
      expect(await save(occurrence)).toEqual(first);
    });
  });

  it('leaves an already due digest for the scheduler and applies explicit schedule changes', async () => {
    await fixture(async ({ target, withApi, seed }) => {
      const branchId = target.assigned.branchId;
      const save = (enabled: boolean, time: string) =>
        withApi(target, target.member, {}, (api) =>
          api.updateDigestSetting({ branchId, enabled, time })
        );
      await save(true, '08:30');
      const due = dates.from;
      await seed((db) =>
        db.pharmacyOwnerDigestSetting.update({
          where: {
            organizationId_userId_branchId: {
              organizationId: target.id,
              userId: target.member,
              branchId,
            },
          },
          data: { nextDueAt: due },
        })
      );
      expect((await save(true, '08:30')).nextDueAt).toEqual(due);
      expect(await save(true, '11:15')).toMatchObject({
        timeMinutes: 675,
        nextDueAt: expect.any(Date),
      });
      expect(await save(false, '11:15')).toMatchObject({ enabled: false, nextDueAt: null });
    });
  });

  it('updates a changed dashboard without losing other preferences', async () => {
    await fixture(async ({ target, withApi, seed, state }) => {
      await seed((db) =>
        db.user.update({
          where: { id: target.member },
          data: { preferences: { unrelated: true, pharmacyDashboard: layout } },
        })
      );
      const next = pharmacyDashboardDefault('ADMIN');
      await withApi(target, target.member, {}, (api) => api.updatePreferences(next));
      expect(
        (await state(target)).users.find((user) => user.id === target.member)?.preferences
      ).toEqual({ unrelated: true, pharmacyDashboard: next });
    });
  });

  // These three event-producing actions have no attempt key. Equal inputs alone cannot
  // distinguish a network retry from a new evaluation or an intentional human decision.
  const retries: Record<Mutation, 'stable' | 'same-result' | 'rewrites'> = {
    acknowledgeAnomaly: 'rewrites', // Retry appends another acknowledgement event.
    acknowledgePackAuthenticationFlag: 'stable',
    createPharmacovigilanceReport: 'same-result',
    deleteSeasonalWindow: 'stable',
    proposeExpiryReturn: 'stable',
    recordPharmacovigilanceSubmission: 'stable',
    refreshAnomalies: 'rewrites', // Retry refreshes the same signal and appends a second event.
    saveSeasonalWindow: 'same-result',
    snoozeAnomaly: 'rewrites', // Retry appends another snooze event.
    transitionPharmacovigilanceReport: 'stable',
    updateDigestSetting: 'same-result',
    updatePreferences: 'same-result',
  };

  for (const [name, entry] of mutations) {
    const replay = retries[name as Mutation];
    const check = replay === 'rewrites' ? it.fails : it;
    check(`${name}: identical retry does not change persisted data twice`, async () => {
      await fixture(async ({ target, withApi, state, seed }) => {
        if (name === 'proposeExpiryReturn' || name === 'refreshAnomalies') {
          await seed((db, org) => seedRetryEvidence(db, org, name));
        }
        const run = (api: Api) =>
          name === 'saveSeasonalWindow'
            ? api.saveSeasonalWindow(calendar(target.assigned))
            : entry.run(api, target.assigned);
        const before = await state(target);
        const first = await withApi(target, target.member, {}, run);
        expect(first).toBeDefined();
        const afterFirst = await state(target);
        expect(afterFirst).not.toEqual(before);
        const retry = await withApi(target, target.member, {}, (api) => outcome(run(api)));
        if (replay === 'same-result') expect(retry).toEqual({ ok: true, value: first });
        expect(await state(target)).toEqual(afterFirst);
      });
    });
  }
});
