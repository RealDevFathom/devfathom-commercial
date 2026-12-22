// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { TenantOrganization } from '@/lib/tenancy/host';

const runtimeUrl = process.env.TEST_DATABASE_URL;
const queries = ['catalog', 'list', 'get'] as const;
const mutations = ['createDraft', 'updateDraft', 'cancelDraft', 'post', 'reverse'] as const;
const procedures = [...queries, ...mutations];
type Procedure = (typeof procedures)[number];
type Right = 'admin:access' | 'finance:read' | 'finance:manage';
const rights: Right[] = ['admin:access', 'finance:read', 'finance:manage'];
const missing = 'd8-missing';
const reason = 'Synthetic accrual correction';
const at = '2025-03-10T09:00:00.000Z';
const branchMessage = 'Branch is outside your finance scope.';

function draft(branchId: string, reference: string) {
  return {
    branchId,
    reference,
    purpose: 'NONTRADE_OPERATING_ACCRUAL' as const,
    occurredAt: at,
    reason: 'Synthetic operating accrual',
    evidenceReference: 'D8-FIXTURE',
    lines: [
      { accountCode: 'OPERATING_EXPENSE', side: 'DEBIT' as const, amountMinor: 100 },
      { accountCode: 'MANUAL_NONTRADE_ACCRUAL', side: 'CREDIT' as const, amountMinor: 100 },
    ],
  };
}

async function dependencies() {
  const [scope, { router }, { pharmacyGeneralJournalRouter }] = await Promise.all([
    import('@/lib/tenancy/scoped-db'),
    import('@/server/trpc'),
    import('@/server/routers/pharmacy-general-journal'),
  ]);
  return { ...scope, app: router({ pharmacyGeneralJournal: pharmacyGeneralJournalRouter }) };
}
let deps: Awaited<ReturnType<typeof dependencies>>;

type Actor = { org: TenantOrganization; userId: string; branchId: string; email: string };

async function seedActor(db: ScopedDb, label: string): Promise<Actor> {
  const org = await db.organization.create({
    data: {
      slug: 'd8-' + randomUUID(),
      legalName: label,
      displayName: label,
      vertical: 'PHARMACY',
      status: 'ACTIVE',
    },
  });
  await db.organizationDepartment.create({
    data: { organizationId: org.id, key: 'd8', name: 'D8' },
  });
  const user = await db.user.create({
    data: {
      organizationId: org.id,
      department: 'd8',
      role: 'ADMIN',
      name: label,
      title: 'Fixture',
      email: randomUUID() + '@example.invalid',
    },
  });
  await db.userPermissionOverride.createMany({
    data: rights.map((capability) => ({
      organizationId: org.id,
      userId: user.id,
      capability,
      effect: 'ALLOW' as const,
      reason: 'D8 test grant',
    })),
  });
  const branch = await seedBranch(db, org.id, 'assigned');
  await db.pharmacyBranchAssignment.create({
    data: { organizationId: org.id, userId: user.id, branchId: branch.id },
  });
  return { org, userId: user.id, branchId: branch.id, email: user.email };
}

function seedBranch(db: ScopedDb, organizationId: string, code: string) {
  return db.pharmacyBranch.create({
    data: {
      organizationId,
      code,
      name: 'D8 ' + code,
      addressLine: 'Fixture block',
      city: 'Test city',
      provinceCode: 'PB',
    },
  });
}

type Fence = 'branch' | 'support';
const boundaryStop = 'D8 stopped before protected data access';

// Intercept the known broad branch lookup before it reaches PostgreSQL. A narrowed
// lookup may only see assigned branches. Support callers never enter a write transaction.
function fencedDb(db: ScopedDb, actor: Actor, fence: Fence) {
  return new Proxy(db, {
    get(target, key) {
      if (fence === 'support' && key === '$transaction')
        return () => {
          throw new Error(boundaryStop);
        };
      if (fence === 'branch' && key === 'pharmacyBranch') {
        return new Proxy(target.pharmacyBranch, {
          get(delegate, method) {
            if (method !== 'findFirst') return Reflect.get(delegate, method);
            return (args: {
              where: NonNullable<Parameters<typeof delegate.findFirst>[0]>['where'];
            }) => {
              const where = args.where ?? {};
              if (
                where.id !== missing &&
                (where.branchAssignments?.some?.userId !== actor.userId ||
                  where.branchAssignments.some.active !== true)
              ) {
                throw new Error(boundaryStop);
              }
              return delegate.findFirst(args);
            };
          },
        });
      }
      return Reflect.get(target, key);
    },
  });
}

function caller(db: ScopedDb, actor: Actor, fence?: Fence) {
  return deps.app.createCaller({
    db: fence ? fencedDb(db, actor, fence) : db,
    audit: { db, detail: {} },
    entitlements: {
      organizationId: actor.org.id,
      enabledModules: ['pharmacy-finance'],
      modules: [],
      limits: {},
      seatLimit: 10,
      activeSeats: 1,
    },
    organization: actor.org,
    session: {
      expires: '2099-01-01T00:00:00.000Z',
      user: {
        id: actor.userId,
        role: 'ADMIN',
        status: 'ACTIVE',
        organizationId: actor.org.id,
        organizationSlug: actor.org.slug,
        organizationStatus: actor.org.status,
        name: actor.org.displayName,
        department: 'd8',
        title: 'Fixture',
        email: actor.email,
        ...(fence === 'support'
          ? {
              isSupportSession: true,
              supportSessionId: 'd8-session',
              platformUserId: 'd8-operator',
            }
          : {}),
      },
    },
    support: null,
    requestMeta: { ip: null, userAgent: null },
  }).pharmacyGeneralJournal;
}

function asActor<T>(
  db: ScopedDb,
  actor: Actor,
  work: (api: ReturnType<typeof caller>) => Promise<T>,
  fence?: Fence
) {
  return deps.withOrganizationDefaults(db, actor.org.id, async (tenant) => {
    await tenant.$queryRaw`SELECT set_config('app.current_user_id', ${actor.userId}, true)`;
    return work(caller(tenant, actor, fence));
  });
}

function invoke(
  api: ReturnType<typeof caller>,
  name: Procedure,
  branchId: string,
  voucherId: string
) {
  const fields = draft(branchId, 'D8-command');
  const target = { branchId, voucherId };
  switch (name) {
    case 'catalog':
      return api.catalog({ branchId });
    case 'list':
      return api.list({ branchId });
    case 'get':
      return api.get(target);
    case 'createDraft':
      return api.createDraft({ ...fields, createKey: 'd8-create-command' });
    case 'updateDraft':
      return api.updateDraft({ ...fields, ...target, expectedVersion: 1 });
    case 'cancelDraft':
      return api.cancelDraft({ ...target, expectedVersion: 1, reason });
    case 'post':
      return api.post({ ...target, expectedVersion: 1, commandKey: 'd8-post-command' });
    case 'reverse':
      return api.reverse({ ...target, reason, at, commandKey: 'd8-reverse-command' });
  }
}

async function snapshot(db: ScopedDb, orgIds: string[]) {
  const snapshots = [];
  for (const organizationId of orgIds) {
    snapshots.push(
      await deps.withOrganizationDefaults(db, organizationId, async (tenant) => {
        const where = { organizationId };
        const rows = {
          where,
          orderBy: { id: 'asc' as const },
          include: { lines: { orderBy: { id: 'asc' as const } } },
        };
        return {
          vouchers: await tenant.pharmacyJournalVoucher.findMany(rows),
          entries: await tenant.financeJournalEntry.findMany(rows),
        };
      })
    );
  }
  return {
    vouchers: snapshots.flatMap((s) => s.vouchers),
    entries: snapshots.flatMap((s) => s.entries),
  };
}

async function setup(db: ScopedDb) {
  const actor = await seedActor(db, 'D8 primary');
  const other = await seedActor(db, 'D8 secondary');
  const seedVoucher = (owner: Actor) =>
    asActor(db, owner, (api) =>
      api.createDraft({
        ...draft(owner.branchId, 'D8-seeded'),
        createKey: 'd8-seeded-create',
      })
    );
  const voucher = await seedVoucher(actor);
  const foreign = await seedVoucher(other);
  const unassigned = await seedBranch(db, actor.org.id, 'unassigned');
  const assignment = await db.pharmacyBranchAssignment.create({
    data: { organizationId: actor.org.id, userId: actor.userId, branchId: unassigned.id },
  });
  const hidden = await asActor(db, actor, (api) =>
    api.createDraft({
      ...draft(unassigned.id, 'D8-prior-branch'),
      createKey: 'd8-prior-branch',
    })
  );
  await db.pharmacyBranchAssignment.delete({ where: { id: assignment.id } });
  expect(
    await db.pharmacyBranchAssignment.count({
      where: { userId: actor.userId, branchId: unassigned.id, active: true },
    })
  ).toBe(0);

  return {
    db,
    actor,
    other,
    voucher,
    foreign,
    unassigned,
    hidden,
    state: () => snapshot(db, [actor.org.id, other.org.id]),
  };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

// Keep even immutable ledger and audit rows inside one disposable transaction.
// Requests switch to their own tenant and user before constructing the tRPC caller.
async function inFixture(work: (f: Fixture) => Promise<void>) {
  const rollback = new Error('D8 fixture complete');
  try {
    await deps.withPlatformDb(
      async (db) => {
        await work(await setup(db));
        throw rollback;
      },
      { timeout: 60_000 }
    );
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (!(error instanceof TRPCError)) throw error;
    return { code: error.code, message: error.message };
  }
  throw new Error('Expected the caller to refuse the request');
}

describe.skipIf(!runtimeUrl)('D8 general journal through the tenant tRPC caller', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = runtimeUrl!;
    deps = await dependencies();
    await deps.withPlatformDb(async (db) => {
      const [row] = await db.$queryRaw<
        {
          version: number;
          ownerRestricted: boolean;
          runtimeRestricted: boolean;
          distinctRoles: boolean;
        }[]
      >`
        SELECT current_setting('server_version_num')::int / 10000 AS version,
               NOT o.rolsuper AND NOT o.rolbypassrls AS "ownerRestricted",
               NOT r.rolsuper AND NOT r.rolbypassrls AS "runtimeRestricted",
               r.oid <> o.oid AS "distinctRoles"
          FROM pg_database d JOIN pg_roles o ON o.oid = d.datdba
          JOIN pg_roles r ON r.rolname = current_user WHERE d.datname = current_database()`;
      expect(row).toEqual({
        version: 16,
        ownerRestricted: true,
        runtimeRestricted: true,
        distinctRoles: true,
      });
    });
    expect(Object.keys(deps.app._def.record.pharmacyGeneralJournal).sort()).toEqual(
      [...procedures].sort()
    );
  }, 60_000);

  it('serves all three queries to the assigned administrator and lists only that branch', async () => {
    await inFixture(async ({ db, actor, voucher }) => {
      await asActor(db, actor, async (api) => {
        expect((await api.catalog({ branchId: actor.branchId })).length).toBeGreaterThan(0);
        const list = await api.list({ branchId: actor.branchId });
        expect(list.scope).toEqual({ organizationId: actor.org.id, branchId: actor.branchId });
        expect(list.vouchers.map((row) => row.id)).toEqual([voucher.id]);
        expect(await api.get({ branchId: actor.branchId, voucherId: voucher.id })).toMatchObject({
          id: voucher.id,
        });
      });
    });
  });

  describe.each(procedures)('%s', (name) => {
    it('refuses another business identically to a missing branch and leaves both ledgers unchanged', async () => {
      await inFixture(async ({ db, actor, other, foreign, state }) => {
        const before = await state();
        for (const [branchId, voucherId] of [
          [other.branchId, foreign.id],
          [missing, missing],
        ] as const) {
          const result = await asActor(db, actor, (api) =>
            refusal(invoke(api, name, branchId, voucherId))
          );
          expect(result).toEqual({ code: 'FORBIDDEN', message: branchMessage });
        }
        expect(await state()).toEqual(before);
      });
    });

    if (name !== 'catalog' && name !== 'list' && name !== 'createDraft') {
      it('hides foreign and unassigned voucher identities within the caller’s assigned branch', async () => {
        await inFixture(async ({ db, actor, foreign, hidden, state }) => {
          const before = await state();
          for (const id of [foreign.id, hidden.id, missing]) {
            expect(
              await asActor(db, actor, (api) => refusal(invoke(api, name, actor.branchId, id)))
            ).toEqual({ code: 'NOT_FOUND', message: 'NOT_FOUND' });
          }
          expect(await state()).toEqual(before);
        });
      });
    }

    for (const right of rights.filter(
      (right) => right !== 'finance:manage' || mutations.some((m) => m === name)
    )) {
      it('refuses a signed-in administrator denied only ' + right, async () => {
        await inFixture(async ({ db, actor, voucher, state }) => {
          const before = await state();
          await db.userPermissionOverride.update({
            where: { userId_capability: { userId: actor.userId, capability: right } },
            data: { effect: 'DENY' },
          });
          for (const id of [voucher.id, missing]) {
            expect(
              await asActor(db, actor, (api) => refusal(invoke(api, name, actor.branchId, id)))
            ).toEqual({
              code: 'FORBIDDEN',
              message:
                right === 'admin:access'
                  ? 'You do not have permission for this action.'
                  : 'Finance permission is required.',
            });
          }
          expect(await state()).toEqual(before);
        });
      });
    }

    describe('unassigned branch', () => {
      let outcomes: Awaited<ReturnType<typeof refusal>>[];
      beforeAll(async () => {
        await inFixture(async ({ db, actor, unassigned, hidden, state }) => {
          const before = await state();
          outcomes = [];
          for (const [branch, id] of [
            [unassigned.id, hidden.id],
            [missing, missing],
          ] as const) {
            outcomes.push(
              await asActor(db, actor, (api) => refusal(invoke(api, name, branch, id)), 'branch')
            );
          }
          expect(outcomes[1]).toEqual({ code: 'FORBIDDEN', message: branchMessage });
          expect([boundaryStop, outcomes[1]!.message]).toContain(outcomes[0]!.message);
          expect(await state()).toEqual(before);
        });
      });
      // OW4: authorizeGeneralJournal checks the actor's branch reach before it reads the branch.
      it('gives the same refusal for an unassigned and absent branch', () => {
        expect(outcomes[0]).toEqual(outcomes[1]);
      });

      it('does not give a mere administrator the all-branches reach, only the owner or a holder', async () => {
        await inFixture(async ({ db, actor, unassigned, hidden }) => {
          // A mere administrator with every finance right is refused at the unassigned branch.
          await expect(
            asActor(
              db,
              actor,
              (api) => invoke(api, name, unassigned.id, hidden.id) as Promise<unknown>
            )
          ).rejects.toMatchObject({ code: 'FORBIDDEN', message: branchMessage });
          // The owner's own grant of the all-branches access admits them there.
          await db.userPermissionOverride.create({
            data: {
              organizationId: actor.org.id,
              userId: actor.userId,
              capability: 'pharmacy:all-branches',
              effect: 'ALLOW',
              reason: 'D8 owner-given all-branches access',
            },
          });
          // The call may succeed or fail on its own merits; it is never the branch refusal.
          const admitted = await asActor(
            db,
            actor,
            (api) => invoke(api, name, unassigned.id, hidden.id) as Promise<unknown>
          ).then(
            () => null,
            (error: unknown) => error
          );
          expect((admitted as { message?: string } | null)?.message).not.toBe(branchMessage);
        });
      });
    });
  });

  describe.each(mutations)('%s support session', (name) => {
    let result: Awaited<ReturnType<typeof refusal>>;
    beforeAll(async () => {
      await inFixture(async ({ db, actor, voucher, state }) => {
        const before = await state();
        result = await asActor(
          db,
          actor,
          (api) => refusal(invoke(api, name, actor.branchId, voucher.id)),
          'support'
        );
        if (result.code !== 'FORBIDDEN')
          expect(result).toEqual({ code: 'INTERNAL_SERVER_ERROR', message: boundaryStop });
        expect(await state()).toEqual(before);
      });
    });
    // Intended: support may run every pharmacyGeneralJournal mutation (tests/fixtures/support-session-mutation-policy.ts:257).
    it('lets a support session with full finance grants reach the financial transaction', () => {
      expect(result).toEqual({ code: 'INTERNAL_SERVER_ERROR', message: boundaryStop });
    });
  });

  it.each(mutations)('%s changes voucher and ledger state only once on retry', async (name) => {
    await inFixture(async ({ db, actor, voucher, state }) => {
      if (name === 'reverse') {
        await asActor(db, actor, (api) =>
          api.post({
            branchId: actor.branchId,
            voucherId: voucher.id,
            expectedVersion: 1,
            commandKey: 'd8-prepare-reversal',
          })
        );
      }
      const before = await state();
      const execute = () =>
        asActor(db, actor, async (api) => invoke(api, name, actor.branchId, voucher.id));
      const first = await execute();
      const after = await state();
      expect(after).not.toEqual(before);
      switch (name) {
        case 'createDraft':
          expect(after.vouchers).toHaveLength(before.vouchers.length + 1);
          expect(first).toMatchObject({ reference: 'D8-command', status: 'DRAFT', version: 1 });
          break;
        case 'updateDraft':
          expect(first).toMatchObject({ id: voucher.id, reference: 'D8-command', version: 2 });
          break;
        case 'cancelDraft':
          expect(first).toMatchObject({ id: voucher.id, status: 'CANCELLED' });
          break;
        case 'post':
        case 'reverse':
          expect(after.entries).toHaveLength(before.entries.length + 1);
          expect(first).toMatchObject({
            id: voucher.id,
            status: name === 'post' ? 'POSTED' : 'REVERSED',
          });
          break;
      }
      if (name === 'updateDraft')
        expect(await refusal(execute())).toEqual({ code: 'CONFLICT', message: 'STALE_VERSION' });
      else expect(await execute()).toEqual(first);
      expect(await state()).toEqual(after);
    });
  });

  describe.each(['post', 'reverse'] as const)('%s transactional audit', (name) => {
    let afterRetry: number;
    let replayFlags: unknown[];
    beforeAll(async () => {
      await inFixture(async ({ db, actor, voucher }) => {
        if (name === 'reverse')
          await asActor(db, actor, (api) =>
            api.post({
              branchId: actor.branchId,
              voucherId: voucher.id,
              expectedVersion: 1,
              commandKey: 'd8-prepare-reversal',
            })
          );
        const count = () =>
          db.auditLog.count({
            where: {
              organizationId: actor.org.id,
              targetId: voucher.id,
              action: 'pharmacyGeneralJournal.' + name,
              operation: 'EXECUTE',
            },
          });
        expect(await count()).toBe(0);
        const run = () =>
          asActor(db, actor, async (api) => invoke(api, name, actor.branchId, voucher.id));
        await run();
        expect(await count()).toBe(1);
        await run();
        afterRetry = await count();
        const rows = await db.auditLog.findMany({
          where: {
            organizationId: actor.org.id,
            targetId: voucher.id,
            action: 'pharmacyGeneralJournal.' + name,
            operation: 'EXECUTE',
          },
          orderBy: { createdAt: 'asc' },
          select: { result: true },
        });
        replayFlags = rows.map((row) => (row.result as { replayed?: unknown } | null)?.replayed);
      });
    });
    // Intended: a replay appends a second EXECUTE audit row whose result carries replayed: true (src/server/pharmacy-general-journal-security.ts:106-111).
    it('records a second audit row marked replayed for the replayed request', () => {
      expect(afterRetry).toBe(2);
      expect(replayFlags).toEqual([false, true]);
    });
  });
});
