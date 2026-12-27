/** @vitest-environment node */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { TRPCError } from '@trpc/server';
import { PHARMACY_PROCEDURE_GATES } from '@/lib/abac/pharmacy-procedure-gates';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  actors,
  asActor,
  branch,
  call,
  caller,
  create,
  customer,
  cycle,
  cycleId,
  databaseUrl,
  fixtures,
  fixturePin,
  prepareApproval,
  prescriptionLine,
  profile,
  withFixtureCredentials,
  id,
  north,
  order,
  orderId,
  ordering,
  person,
  placement,
  request,
  setup,
  snapshot,
  south,
  subscription,
  teardown,
  tenant,
  trpc,
  west,
  type Actor,
  type Caller,
} from './pharmacy-ordering.d16.a';

vi.mock('@/server/audit', async (load) => ({
  ...(await load<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

beforeAll(setup, 60_000);
afterAll(teardown);

type Run = (api: Caller, branchId: string) => Promise<unknown>;
type Case = {
  kind: 'query' | 'mutation';
  gate: 'member' | 'orders' | 'dispense+orders' | 'counter' | 'queue' | 'decision';
  run: Run;
};
const missingPrescriptionReason = 'Non-prescription items only';
const procedures = {
  approveSubscriptionCycle: {
    kind: 'mutation',
    gate: 'orders',
    run: (api, branchId) =>
      api.approveSubscriptionCycle({
        ...cycle,
        branchId,
        pharmacistPin: { staffProfileId: id('placeholder-profile'), pin: '0000' },
        prescriptionLineId: id('placeholder-prescription'),
      }),
  },
  branches: { kind: 'query', gate: 'member', run: (api) => api.branches() },
  cancelMine: {
    kind: 'mutation',
    gate: 'member',
    run: (api, branchId) => api.cancelMine({ ...order, branchId }),
  },
  catalog: { kind: 'query', gate: 'member', run: (api, branchId) => api.catalog({ branchId }) },
  complete: {
    kind: 'mutation',
    gate: 'orders',
    run: (api, branchId) => api.complete({ ...order, branchId }),
  },
  createSubscription: {
    kind: 'mutation',
    gate: 'orders',
    run: (api, branchId) => api.createSubscription({ ...create, branchId }),
  },
  customers: { kind: 'query', gate: 'orders', run: (api) => api.customers() },
  deliveryCommand: {
    kind: 'mutation',
    gate: 'orders',
    run: (api, branchId) =>
      api.deliveryCommand({
        ...order,
        branchId,
        action: 'FAILED',
        reference: 'Synthetic failure',
        requestKey: id('delivery'),
      }),
  },
  mine: { kind: 'query', gate: 'member', run: (api) => api.mine() },
  openDueSubscriptionCycles: {
    kind: 'mutation',
    gate: 'orders',
    run: (api, branchId) => api.openDueSubscriptionCycles({ branchId }),
  },
  openSubscriptionCycle: {
    kind: 'mutation',
    gate: 'orders',
    run: (api, branchId) => api.openSubscriptionCycle({ ...subscription, branchId }),
  },
  place: {
    kind: 'mutation',
    gate: 'orders',
    run: (api, branchId) => api.place({ ...placement, branchId, lines: [...placement.lines] }),
  },
  portalConfirmPayment: {
    kind: 'mutation',
    gate: 'counter',
    run: (api, branchId) => api.portalConfirmPayment({ ...request, branchId }),
  },
  portalDecide: {
    kind: 'mutation',
    gate: 'decision',
    run: (api, branchId) => api.portalDecide({ ...request, branchId, decision: 'REJECT' }),
  },
  portalLink: {
    kind: 'mutation',
    gate: 'orders',
    run: (api, branchId) => api.portalLink({ ...person, branchId }),
  },
  portalQueue: {
    kind: 'query',
    gate: 'queue',
    run: (api, branchId) => api.portalQueue({ branchId }),
  },
  refillProgram: {
    kind: 'query',
    gate: 'orders',
    run: (api, branchId) => api.refillProgram({ branchId }),
  },
  releaseSubscriptionCycle: {
    kind: 'mutation',
    gate: 'orders',
    run: (api, branchId) => api.releaseSubscriptionCycle({ ...cycle, branchId }),
  },
  runners: { kind: 'query', gate: 'orders', run: (api) => api.runners() },
  setSubscriptionStatus: {
    kind: 'mutation',
    gate: 'orders',
    run: (api, branchId) =>
      api.setSubscriptionStatus({ ...subscription, branchId, action: 'cancel' }),
  },
  shopQueue: { kind: 'query', gate: 'orders', run: (api, branchId) => api.shopQueue({ branchId }) },
  shopPrescription: {
    kind: 'query',
    gate: 'dispense+orders',
    run: (api, branchId) => api.shopPrescription({ ...request, branchId }),
  },
  shopDecide: {
    kind: 'mutation',
    gate: 'orders',
    run: (api, branchId) => api.shopDecide({ ...request, branchId, decision: 'REJECT' }),
  },
  shopDispenseOptions: {
    kind: 'query',
    gate: 'dispense+orders',
    run: (api, branchId) => api.shopDispenseOptions({ ...order, branchId }),
  },
  shopDispense: {
    kind: 'mutation',
    gate: 'dispense+orders',
    run: (api, branchId) =>
      api.shopDispense({
        ...order,
        branchId,
        references: [{ orderLineId: id('order-line'), prescriptionLineId: prescriptionLine }],
      }),
  },
  staffQueue: {
    kind: 'query',
    gate: 'orders',
    run: (api, branchId) => api.staffQueue({ branchId }),
  },
  startCheckout: {
    kind: 'mutation',
    gate: 'orders',
    run: (api, branchId) => api.startCheckout({ ...order, branchId }),
  },
  startSubscriptionCycleCheckout: {
    kind: 'mutation',
    gate: 'orders',
    run: (api, branchId) => api.startSubscriptionCycleCheckout({ ...cycle, branchId }),
  },
  subscriptionCatalog: {
    kind: 'query',
    gate: 'orders',
    run: (api, branchId) => api.subscriptionCatalog({ branchId }),
  },
  subscriptionCycleApprovers: {
    kind: 'query',
    gate: 'orders',
    run: (api, branchId) => api.subscriptionCycleApprovers({ branchId }),
  },
  subscriptionCyclePrescriptions: {
    kind: 'query',
    gate: 'dispense+orders',
    run: (api, branchId) => api.subscriptionCyclePrescriptions({ ...cycle, branchId }),
  },
  subscriptions: {
    kind: 'query',
    gate: 'orders',
    run: (api, branchId) => api.subscriptions({ branchId }),
  },
  transition: {
    kind: 'mutation',
    gate: 'orders',
    run: (api, branchId) =>
      api.transition({ ...order, branchId, action: 'accept', missingPrescriptionReason }),
  },
} satisfies Record<keyof Caller, Case>;

const noBranchInput = new Set(['branches', 'mine', 'runners', 'customers']);
const signature = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (error: TRPCError) => ({ code: error.code, message: error.message })
  );

async function readOwnDirectory(db: ScopedDb, actor: Actor, name: string) {
  if (name === 'branches') {
    const result = await call(db, actor, (api) => api.branches());
    expect(result.customer?.id).toBe(customer(actor));
    // A staff member (pharmacy:orders) is offered only their assigned branch; a portal
    // customer sees every active branch of their pharmacy.
    const staff = (actor.grants as readonly string[]).includes('pharmacy:orders');
    const visible = actor.org !== tenant ? [west] : staff ? [actor.branch] : [north, south];
    expect(result.branches.map((entry) => entry.id).sort()).toEqual(visible.sort());
  }
  if (name === 'mine') {
    const result = await call(db, actor, (api) => api.mine());
    expect(result.map((entry) => entry.id)).toEqual([orderId(actor)]);
  }
  if (name === 'runners') {
    const result = await call(db, actor, (api) => api.runners());
    expect(result.map((entry) => entry.id)).toEqual([actor.user]);
  }
  if (name === 'customers') {
    const result = await call(db, actor, (api) => api.customers());
    expect(result.map((entry) => entry.id)).toEqual([customer(actor)]);
  }
}

describe.skipIf(!databaseUrl)('D16 pharmacyOrdering with PostgreSQL runtime RLS', () => {
  it('covers every mounted procedure and reviewed gate', () => {
    const names = Object.keys(procedures).sort();
    expect(names).toEqual(Object.keys(ordering._def.procedures).sort());
    expect(names.map((name) => `pharmacyOrdering.${name}`)).toEqual(
      Object.keys(PHARMACY_PROCEDURE_GATES)
        .filter((path) => path.startsWith('pharmacyOrdering.'))
        .sort()
    );
    for (const [name, entry] of Object.entries(procedures)) {
      expect(ordering._def.procedures[name as keyof Caller]._def.type).toBe(entry.kind);
    }
  });

  // Staff scope checks branch existence before assignment, producing different refusals.
  it.fails('staff branch refusal must not disclose whether a branch exists', () =>
    fixtures(async (db) => {
      const existing = await signature(
        call(db, actors.south, (api) => api.staffQueue({ branchId: north }))
      );
      const missing = await signature(
        call(db, actors.south, (api) => api.staffQueue({ branchId: id('missing-branch') }))
      );
      expect(existing).toEqual(missing);
    })
  );

  for (const [name, entry] of Object.entries<Case>(procedures)) {
    it(`${name}: another tenant cannot see or change this tenant's data`, () =>
      fixtures(async (db) => {
        const before = entry.kind === 'mutation' ? await snapshot(db, actors.north) : null;
        const ownBefore = entry.kind === 'mutation' ? await snapshot(db, actors.foreign) : null;
        if (noBranchInput.has(name)) {
          await readOwnDirectory(db, actors.foreign, name);
        } else {
          const refused = await signature(call(db, actors.foreign, (api) => entry.run(api, north)));
          expect(refused).toEqual({
            code: 'BAD_REQUEST',
            message: 'That record is not in this workspace.',
          });
          expect(refused).toEqual(
            await signature(call(db, actors.foreign, (api) => entry.run(api, id('missing-branch'))))
          );
        }
        if (before) expect(await snapshot(db, actors.north)).toEqual(before);
        if (ownBefore) expect(await snapshot(db, actors.foreign)).toEqual(ownBefore);
      }));

    // pharmacy-refill-branch.db.test.ts already exercises both refusals through the runtime caller.
    if (name !== 'approveSubscriptionCycle' && name !== 'refillProgram') {
      it(`${name}: unassigned member is scoped by the published gate`, () =>
        fixtures(async (db) => {
          if (noBranchInput.has(name)) return readOwnDirectory(db, actors.south, name);
          const before = entry.kind === 'mutation' ? await snapshot(db, actors.north) : null;
          const refused = await signature(call(db, actors.south, (api) => entry.run(api, north)));
          if (name === 'cancelMine') {
            expect(refused).toEqual({ code: 'NOT_FOUND', message: 'ORDER_NOT_FOUND' });
            expect(refused).toEqual(
              await signature(
                call(db, actors.south, (api) =>
                  api.cancelMine({ ...branch, orderId: id('missing-order') })
                )
              )
            );
          } else {
            expect(refused).toEqual({
              code: 'FORBIDDEN',
              message: 'Branch is outside your scope.',
            });
          }
          if (before) expect(await snapshot(db, actors.north)).toEqual(before);
        }));
    }

    if (entry.gate !== 'member') {
      it(`${name}: refuses an assigned member without the named capability`, () =>
        fixtures(async (db) => {
          const before = entry.kind === 'mutation' ? await snapshot(db, actors.north) : null;
          const actor = entry.gate === 'dispense+orders' ? actors.clerk : actors.member;
          const refused = await signature(call(db, actor, (api) => entry.run(api, north)));
          expect(refused?.code).toBe('FORBIDDEN');
          if (before) expect(await snapshot(db, actors.north)).toEqual(before);
        }));
    }
    if (entry.kind === 'mutation' || name.startsWith('shop')) {
      if (name === 'portalLink' || name.startsWith('shop')) {
        it(`${name}: a support caller is refused before customer lookup`, () =>
          fixtures(async (db) => {
            const before = await snapshot(db, actors.north);
            const { SUPPORT_SESSION_REFUSED_MESSAGE } =
              await import('@/lib/tenancy/support-session-rule');
            await asActor(db, actors.north, async (tx) => {
              await expect(entry.run(caller(tx, actors.north, true), north)).rejects.toMatchObject({
                code: 'FORBIDDEN',
                message: SUPPORT_SESSION_REFUSED_MESSAGE,
              });
            });
            expect(await snapshot(db, actors.north)).toEqual(before);
          }));
      } else {
        // tests/fixtures/support-session-mutation-policy.ts lists this mutation as allowed.
        it(`${name}: support policy leaves the mutation enabled`, () => {
          // tRPC's public procedure type omits the middleware list that the policy inspects.
          const procedure = ordering._def.procedures[name as keyof Caller] as unknown as Parameters<
            typeof trpc.procedureRefusesSupportSession
          >[0];
          expect(trpc.procedureRefusesSupportSession(procedure)).toBe(false);
        });
      }
    }
  }
});

type ReplayCase = {
  name: string;
  prepare?: (db: ScopedDb) => Promise<void>;
  run?: Run;
  second?: string;
  stock?: boolean;
  finding?: boolean;
};

const asNorth = <T>(db: ScopedDb, run: (scoped: ScopedDb) => Promise<T>) =>
  asActor(db, actors.north, run, north);

async function readyOrder(db: ScopedDb) {
  await asNorth(db, async (tx) => {
    for (const data of [
      { status: 'ACCEPTED', acceptedAt: new Date() },
      { status: 'PACKING', packedAt: new Date() },
      { status: 'READY_FOR_COLLECTION', readyAt: new Date() },
    ] as const) {
      await tx.pharmacyCustomerOrder.update({ where: { id: order.orderId }, data });
    }
  });
}

// A failed delivery can only be recorded on a delivery order that is out with a runner.
const DELIVERY_ORDER_ID = `${actors.north.user}-delivery-order`;
async function outForDeliveryOrder(db: ScopedDb) {
  await asNorth(db, async (tx) => {
    await tx.pharmacyCustomerOrder.create({
      data: {
        id: DELIVERY_ORDER_ID,
        branchId: actors.north.branch,
        customerId: customer(actors.north),
        placedByUserId: actors.north.user,
        fulfillment: 'DELIVER',
        addressLine: '1 Synthetic Lane',
        city: 'Synthetic City',
        intendedPaymentMethod: 'CASH',
        reservationExpiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    for (const data of [
      { status: 'ACCEPTED', acceptedAt: new Date() },
      { status: 'PACKING', packedAt: new Date() },
      {
        status: 'OUT_FOR_DELIVERY',
        outForDeliveryAt: new Date(),
        runnerUserId: actors.north.user,
      },
    ] as const) {
      await tx.pharmacyCustomerOrder.update({ where: { id: DELIVERY_ORDER_ID }, data });
    }
  });
}

async function refillWithStock(db: ScopedDb) {
  await asNorth(db, async (tx) => {
    await tx.pharmacyRefillSubscriptionCycle.update({
      where: { id: cycleId },
      data: { status: 'RELEASED', releasedAt: new Date() },
    });
  });
}

const replays: readonly ReplayCase[] = [
  { name: 'cancelMine', second: 'INVALID_STATE' },
  {
    name: 'complete',
    second: 'SALE_NOT_COMPLETED',
    prepare: async (db) => {
      await readyOrder(db);
      await asNorth(db, async (tx) => {
        const sale = await tx.pharmacySale.create({
          data: {
            ...branch,
            createdByUserId: actors.north.user,
            status: 'COMPLETED',
            completedAt: new Date(),
          },
        });
        await tx.pharmacyCustomerOrder.update({
          where: { id: order.orderId },
          data: { counterSaleId: sale.id },
        });
      });
    },
  },
  // Repeating subscription creation inserts a second active subscription.
  { name: 'createSubscription', finding: true },
  {
    name: 'deliveryCommand',
    prepare: outForDeliveryOrder,
    run: (api, branchId) =>
      api.deliveryCommand({
        branchId,
        orderId: DELIVERY_ORDER_ID,
        action: 'FAILED',
        reference: 'Synthetic failure',
        requestKey: id('delivery'),
      }),
  },
  { name: 'openDueSubscriptionCycles', prepare: refillWithStock, stock: true },
  {
    name: 'openSubscriptionCycle',
    prepare: refillWithStock,
    stock: true,
    second: 'CYCLE_ALREADY_OPEN',
  },
  { name: 'place', stock: true },
  {
    name: 'portalConfirmPayment',
    second: 'INVALID_STATE',
    prepare: async (db) => {
      await asNorth(db, async (tx) => {
        const account = await tx.pharmacyFamilyAccount.create({
          data: {
            ...branch,
            payerCustomerId: customer(actors.north),
            displayName: 'Synthetic Account',
          },
        });
        const member = await tx.pharmacyFamilyMember.create({
          data: { ...branch, familyAccountId: account.id, customerId: customer(actors.north) },
        });
        await tx.pharmacyKhataEvent.create({
          data: {
            ...branch,
            familyAccountId: account.id,
            kind: 'CHARGE',
            memberId: member.id,
            dueAt: new Date(),
            amountMinor: 500,
            actorId: actors.north.user,
          },
        });
        await tx.pharmacyCustomerPortalRequest.update({
          where: { id: request.requestId },
          data: {
            kind: 'KHATA_PAYMENT',
            familyAccountId: account.id,
            amountMinor: 250,
            payerReference: '000001',
            prescriptionFileRef: null,
          },
        });
      });
    },
  },
  { name: 'portalDecide', second: 'INVALID_STATE' },
  // Minting again after a lost response creates another usable link instead of replaying it.
  {
    name: 'portalLink',
    finding: true,
    prepare: async (db) => {
      await asNorth(db, async (tx) => {
        const entry = await tx.pharmacyCustomer.findUniqueOrThrow({
          where: { id: customer(actors.north) },
        });
        // Fictional number. Minting a local link never sends an OTP.
        await tx.pharmacyPatient.update({
          where: { id: entry.patientId },
          data: { phone: '+12025550100' },
        });
      });
    },
  },
  { name: 'releaseSubscriptionCycle', second: 'INVALID_STATE' },
  { name: 'setSubscriptionStatus' },
  // Pause rewrites updatedAt even when the subscription is already paused.
  {
    name: 'setSubscriptionStatus (pause)',
    finding: true,
    run: (api) =>
      api.setSubscriptionStatus({
        ...subscription,
        action: 'pause',
      }),
  },
  { name: 'startCheckout', stock: true },
  { name: 'startSubscriptionCycleCheckout', stock: true, prepare: refillWithStock },
  { name: 'transition', second: 'INVALID_STATE' },
];

describe.skipIf(!databaseUrl)('D16 mutation replays', () => {
  // A repeat approval of the same prescription keeps the first approval and its one audit entry.
  it(
    'approveSubscriptionCycle: identical approval changes business data once',
    () =>
      fixtures(async (db) => {
        await asNorth(db, prepareApproval);
        const approve = () =>
          asActor(db, actors.north, (tx) =>
            withFixtureCredentials(tx, () =>
              caller(tx, actors.north).approveSubscriptionCycle({
                ...cycle,
                pharmacistPin: { staffProfileId: profile, pin: fixturePin },
                prescriptionLineId: prescriptionLine,
              })
            )
          );
        await expect(approve()).resolves.toMatchObject({
          status: 'RESERVED',
          prescriptionLineId: prescriptionLine,
        });
        const once = await snapshot(db, actors.north);
        expect(once.approvalAudit).toHaveLength(1);
        await approve();
        expect(await snapshot(db, actors.north)).toEqual(once);
      }),
    30_000
  );

  for (const entry of replays) {
    const name = entry.name;
    const register = entry.finding ? it.fails : it;
    register(
      `${name}: the same call twice changes business data once`,
      () =>
        fixtures(async (db) => {
          let run = entry.run ?? (procedures as Record<string, Case>)[name]!.run;
          await entry.prepare?.(db);
          if (name === 'startCheckout') {
            const placed = await call(db, actors.north, (api) =>
              api.place({ ...placement, lines: [...placement.lines] })
            );
            if (!placed) throw new Error('The synthetic order was not created.');
            const orderInput = { ...branch, orderId: placed.id };
            for (const action of ['accept', 'pack', 'ready'] as const) {
              await call(db, actors.north, (api) =>
                api.transition({
                  ...orderInput,
                  action,
                  missingPrescriptionReason:
                    action === 'accept' ? missingPrescriptionReason : undefined,
                })
              );
            }
            run = (api) => api.startCheckout(orderInput);
          }
          if (name === 'startSubscriptionCycleCheckout') {
            const opened = await call(db, actors.north, (api) =>
              api.openSubscriptionCycle(subscription)
            );
            run = (api) => api.startSubscriptionCycleCheckout({ ...branch, cycleId: opened.id });
          }
          const before = await snapshot(db, actors.north);
          const first = await call(db, actors.north, (api) => run(api, north));
          const once = await snapshot(db, actors.north);
          expect(once).not.toEqual(before);

          if (entry.second) {
            await expect(call(db, actors.north, (api) => run(api, north))).rejects.toMatchObject({
              code: 'BAD_REQUEST',
              message: entry.second,
            });
          } else {
            const second = await call(db, actors.north, (api) => run(api, north));
            if (name === 'deliveryCommand') {
              expect(first).toMatchObject({ replayed: false });
              expect(second).toMatchObject({
                replayed: true,
                evidence: (first as { evidence: unknown }).evidence,
              });
            }
            if (name === 'startCheckout' || name === 'startSubscriptionCycleCheckout') {
              expect(first).toMatchObject({ replayed: false });
              expect(second).toMatchObject({
                replayed: true,
                saleId: (first as { saleId: string }).saleId,
              });
            }
          }
          expect(await snapshot(db, actors.north)).toEqual(once);
        }, entry.stock),
      30_000
    );
  }
});
