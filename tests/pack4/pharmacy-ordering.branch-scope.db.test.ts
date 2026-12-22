/** @vitest-environment node */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { TRPCError } from '@trpc/server';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  actors,
  asActor,
  call,
  databaseUrl,
  fixtures,
  id,
  north,
  placement,
  setup,
  south,
  teardown,
  tenant,
  type Actor,
} from './pharmacy-ordering.d16.a';

vi.mock('@/server/audit', async (load) => ({
  ...(await load<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

beforeAll(setup, 60_000);
afterAll(teardown);

const outside = { code: 'FORBIDDEN', message: 'Branch is outside your scope.' };
const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (error: TRPCError) => ({ code: error.code, message: error.message })
  );

/** A branch-less staff member who reaches every branch: the owner, or an all-branches holder. */
async function wideActor(db: ScopedDb, kind: 'owner' | 'holder'): Promise<Actor> {
  const user = id(`${kind}-user`);
  const actor = {
    user,
    org: tenant,
    branch: north,
    grants: ['pharmacy:orders'],
  } as Actor;
  await asActor(db, actors.north, async (tx) => {
    await tx.organizationRole.create({
      data: {
        id: user,
        key: kind === 'owner' ? 'owner' : user,
        isSystem: kind === 'owner',
        name: user,
        permissions: { create: [{ capability: 'pharmacy:orders', effect: 'ALLOW' }] },
      },
    });
    await tx.user.create({
      data: {
        id: user,
        name: user,
        email: `${user}@example.test`,
        department: 'LEADERSHIP',
        title: 'Synthetic',
        role: kind === 'owner' ? 'ADMIN' : 'EMPLOYEE',
        status: 'ACTIVE',
        organizationRoleId: user,
      },
    });
    if (kind === 'holder')
      await tx.userPermissionOverride.create({
        data: {
          userId: user,
          capability: 'pharmacy:all-branches',
          effect: 'ALLOW',
          reason: 'OW3 personal all-branches grant',
        },
      });
  });
  return actor;
}

const order = (branchId: string, key: string) => ({
  ...placement,
  branchId,
  clientRequestKey: key,
  lines: [...placement.lines],
});

describe.skipIf(!databaseUrl)(
  'pharmacyOrdering catalog and place honour the staff branch scope',
  () => {
    it('a branch-B cashier is refused the branch-A catalog but reads their own branch', () =>
      fixtures(async (db) => {
        expect(
          await refusal(call(db, actors.south, (api) => api.catalog({ branchId: north })))
        ).toEqual(outside);
        await expect(
          call(db, actors.south, (api) => api.catalog({ branchId: south }))
        ).resolves.toBeDefined();
      }, true));

    it('a branch-B cashier is refused placing at branch A and nothing is written', () =>
      fixtures(async (db) => {
        const count = () =>
          asActor(db, actors.north, (tx) => tx.pharmacyCustomerOrder.count(), north);
        const before = await count();
        expect(
          await refusal(
            call(db, actors.south, (api) => api.place(order(north, 'branch-scope-place-0001')))
          )
        ).toEqual(outside);
        expect(await count()).toBe(before);
      }, true));

    for (const kind of ['owner', 'holder'] as const) {
      it(`the ${kind} reads the catalog and places for either branch`, () =>
        fixtures(async (db) => {
          const actor = await wideActor(db, kind);
          for (const branchId of [north, south]) {
            await expect(
              call(db, actor, (api) => api.catalog({ branchId }))
            ).resolves.toBeDefined();
          }
          await expect(
            call(db, actor, (api) => api.place(order(north, `branch-scope-${kind}-0001`)))
          ).resolves.toBeDefined();
          // The south branch holds no stock in the fixture, so placement there may be refused for
          // stock, but never for branch scope.
          const southResult = await refusal(
            call(db, actor, (api) => api.place(order(south, `branch-scope-${kind}-0002`)))
          );
          expect(southResult?.message).not.toBe(outside.message);
        }, true));
    }
  }
);
