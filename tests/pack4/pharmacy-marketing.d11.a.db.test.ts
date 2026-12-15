// @vitest-environment node
import { expect, it } from 'vitest';
import { PHARMACY_PROCEDURE_GATES } from '@/lib/abac/pharmacy-procedure-gates';
import { SUPPORT_MAY } from '../fixtures/support-session-mutation-policy';
import {
  adminMessage,
  branchMessage,
  caller,
  cases,
  fixtures,
  growth,
  grantAllBranches,
  type Procedure,
  queries,
  refusal,
  router,
  setupDatabase,
  snapshot,
  suite,
  supportStop,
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
        const request = await caller(db, outsider, 'admin', 'normal');
        if (name === 'branches') {
          const ids = (await request.branches()).map(({ id }) => id);
          expect(ids).toEqual([outsider.assigned.branchId]);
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
      it(`${name} refuses a real branch outside the request's branch scope`, async () => {
        await fixtures(async (db, home, outsider) => {
          const before = await snapshot(db, home, outsider);
          const request = await caller(db, home, 'admin', 'normal');
          await refusal(() => run(request, home.other), branchMessage);
          await grantAllBranches(db, home);
          await refusal(
            () => run(request, home.other),
            'Current owner and branch access are required.'
          );
          expect(await snapshot(db, home, outsider)).toEqual(before);
        });
      });
      it(`${name} gives the same refusal for an absent branch and another business's branch`, async () => {
        await fixtures(async (db, home, outsider) => {
          const before = await snapshot(db, home, outsider);
          const request = await caller(db, home, 'admin', 'normal');
          await refusal(() => run(request, target()), branchMessage);
          await refusal(() => run(request, outsider.other), branchMessage);
          expect(await snapshot(db, home, outsider)).toEqual(before);
        });
      });
    } else {
      it(`${name} excludes an inactive branch without touching business state`, async () => {
        await fixtures(async (db, home, outsider) => {
          await caller(db, home, 'admin', 'normal');
          await db.pharmacyBranch.update({
            where: { id: home.other.branchId },
            data: { active: false },
          });
          const before = await snapshot(db, home, outsider);
          const request = await caller(db, home, 'admin', 'normal');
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
      if (name === 'branches') {
        it('branches lists assigned active branches and honors a personal all-branches grant', async () => {
          await fixtures(async (db, home, outsider) => {
            const before = await snapshot(db, home, outsider);
            const request = await caller(db, home, 'admin', 'normal');
            const ids = (await request.branches()).map(({ id }) => id);
            expect(ids).toEqual([home.assigned.branchId]);
            await grantAllBranches(db, home);
            expect((await request.branches()).map(({ id }) => id).sort()).toEqual(
              [home.assigned.branchId, home.other.branchId].sort()
            );
            expect(await snapshot(db, home, outsider)).toEqual(before);
          });
        });
      } else {
        it(`${name} enforces branch assignment before proceeding`, async () => {
          await fixtures(async (db, home, outsider) => {
            const before = await snapshot(db, home, outsider);
            const request = await caller(db, home);
            await refusal(() => run(request, home.other), branchMessage);
            if (name === 'updateSendPolicy' || name === 'resumeSending') {
              await refusal(
                () => run(request, home.assigned),
                'These send limits apply to every branch. Ask the owner to change them or to give you access to all branches.'
              );
            }
            expect(await snapshot(db, home, outsider)).toEqual(before);
          });
        });
      }
    }

    if (!queries.has(name)) {
      it(`${name} permits support to reach the resolver without bypassing admin:access`, async () => {
        await fixtures(async (db, home, outsider) => {
          expect(SUPPORT_MAY.pharmacyMarketing?.split(' ')).toContain(name);
          const before = await snapshot(db, home, outsider);
          try {
            const denied = await caller(db, home, 'adminDenied', 'support');
            await refusal(() => run(denied, home.assigned), adminMessage);
            const permitted = await caller(db, home, 'admin', 'support');
            await expect(run(permitted, home.assigned)).rejects.toMatchObject({
              code: 'INTERNAL_SERVER_ERROR',
              message: supportStop,
            });
          } finally {
            expect(await snapshot(db, home, outsider)).toEqual(before);
          }
        });
      });
    }
  }
});
