// @vitest-environment node
import { expect, it } from 'vitest';
import { PHARMACY_PROCEDURE_GATES } from '@/lib/abac/pharmacy-procedure-gates';
import { SUPPORT_SESSION_REFUSED_MESSAGE } from '@/lib/tenancy/support-session-rule';
import {
  adminMessage,
  branchMessage,
  caller,
  cases,
  fixtures,
  growth,
  type Procedure,
  queries,
  refusal,
  router,
  setupDatabase,
  snapshot,
  suite,
  target,
} from './pharmacy-marketing.d11.fixtures';

suite('D11 pharmacy marketing authorization through the restricted runtime caller', () => {
  setupDatabase();
  it('inventories every router procedure and its documented permission', () => {
    expect(Object.keys(router._def.procedures).sort()).toEqual(Object.keys(cases).sort());
    for (const name of Object.keys(cases) as Procedure[]) {
      expect(router._def.procedures[name]._def.type).toBe(queries.has(name) ? 'query' : 'mutation');
      const gate = PHARMACY_PROCEDURE_GATES[`pharmacyMarketing.${name}`]?.gate;
      expect(gate).toContain('admin:access');
      expect(
        Boolean(gate?.includes('reports:operational') && gate.includes('reports:financial'))
      ).toBe(growth.has(name));
    }
  });

  for (const [name, run] of Object.entries(cases) as [Procedure, (typeof cases)[Procedure]][]) {
    const gate = PHARMACY_PROCEDURE_GATES[`pharmacyMarketing.${name}`]!;
    const isGrowth = gate.gate.includes('reports:financial');

    it(`${name} hides another business and leaves both businesses unchanged`, async () => {
      await fixtures(async (db, home, outsider) => {
        const before = await snapshot(db, home, outsider);
        const request = await caller(
          db,
          outsider,
          'admin',
          name === 'branches' ? 'assigned-only' : 'normal'
        );
        if (name === 'branches') {
          const ids = (await request.branches()).map(({ id }) => id);
          expect(ids).toContain(outsider.assigned.branchId);
          expect(
            ids.every((id) => id === outsider.assigned.branchId || id === outsider.other.branchId)
          ).toBe(true);
        } else {
          await refusal(() => run(request, home.assigned), branchMessage);
          await refusal(() => run(request, target()), branchMessage);
        }
        expect(await snapshot(db, home, outsider)).toEqual(before);
      });
    });

    it(`${name} refuses an explicit admin:access DENY`, async () => {
      await fixtures(async (db, home, outsider) => {
        const before = await snapshot(db, home, outsider);
        const request = await caller(db, home, 'adminDenied');
        await refusal(() => run(request, home.assigned), adminMessage);
        expect(await snapshot(db, home, outsider)).toEqual(before);
      });
    });

    if (isGrowth) {
      for (const role of ['financialDenied', 'operationalDenied'] as const) {
        it(`${name} refuses ${role}`, async () => {
          await fixtures(async (db, home, outsider) => {
            const before = await snapshot(db, home, outsider);
            const request = await caller(db, home, role);
            await refusal(
              () => run(request, home.assigned),
              'Financial report permission is required.'
            );
            expect(await snapshot(db, home, outsider)).toEqual(before);
          });
        });
      }
      it(`${name} refuses a different assigned branch without returning business data`, async () => {
        await fixtures(async (db, home, outsider) => {
          const before = await snapshot(db, home, outsider);
          // Equal public responses via an assignment-filtered branch read. The real
          // growth GUC check uses a stubbed branch lookup and no real sibling branch.
          const filtered = await caller(db, home, 'admin', 'assigned-only');
          await refusal(() => run(filtered, home.other), branchMessage);
          await refusal(() => run(filtered, target()), branchMessage);
          const request = await caller(db, home, 'admin', 'growth-stub');
          await refusal(
            () => run(request, target()),
            'Current owner and branch access are required.'
          );
          expect(await snapshot(db, home, outsider)).toEqual(before);
        });
      });
      // Defect: the growth branch-match refusal differs from the absent-branch refusal.
      it.fails(
        `${name} gives the same branch refusal for an existing unassigned or absent branch`,
        async () => {
          await fixtures(async (db, home) => {
            const request = await caller(db, home, 'admin', 'growth-stub');
            await refusal(() => run(request, target()), branchMessage);
          });
        }
      );
    } else {
      it(`${name} respects a scoped branch lookup without touching business state`, async () => {
        await fixtures(async (db, home, outsider) => {
          const before = await snapshot(db, home, outsider);
          const request = await caller(db, home, 'admin', 'assigned-only');
          if (name === 'branches') {
            expect(await request.branches()).toEqual([
              { id: home.assigned.branchId, name: 'Synthetic D11 branch' },
            ]);
          } else {
            await refusal(() => run(request, home.other), branchMessage);
            await refusal(() => run(request, target()), branchMessage);
          }
          expect(await snapshot(db, home, outsider)).toEqual(before);
        });
      });
      // Defect: marketing branches/scope do not constrain the lookup by the actor's assignments.
      it.fails(`${name} enforces branch assignment before proceeding`, async () => {
        await fixtures(async (db, home) => {
          const request = await caller(db, home, 'admin', 'stop-at-branch');
          if (name === 'branches') {
            expect(await request.branches()).toEqual([
              { id: home.assigned.branchId, name: 'Synthetic D11 branch' },
            ]);
          } else {
            await refusal(() => run(request, home.other), branchMessage);
          }
        });
      });
    }

    if (!queries.has(name)) {
      // Defect: the marketing mutation lacks the support-session refusal metadata.
      it.fails(`${name} refuses support before any resolver database access`, async () => {
        await fixtures(async (db, home, outsider) => {
          const before = await snapshot(db, home, outsider);
          const request = await caller(db, home, 'admin', 'support');
          try {
            await refusal(() => run(request, home.assigned), SUPPORT_SESSION_REFUSED_MESSAGE);
          } finally {
            expect(await snapshot(db, home, outsider)).toEqual(before);
          }
        });
      });
    }
  }
});
