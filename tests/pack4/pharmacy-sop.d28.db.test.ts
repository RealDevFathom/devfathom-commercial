// @vitest-environment node
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { PHARMACY_PROCEDURE_GATES } from '@/lib/abac/pharmacy-procedure-gates';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { SUPPORT_SESSION_REFUSED_MESSAGE } from '@/lib/tenancy/support-session-rule';

import {
  loadHarness,
  seedBusiness,
  snapshot,
  today,
  type Business,
  type Caller,
  type Harness,
} from './pharmacy-sop-fixtures.d28';

vi.mock('server-only', () => ({}));

const runtimeUrl = process.env.TEST_DATABASE_URL;
const oldUrl = process.env.DATABASE_URL;
const DATABASE_CASE_TIMEOUT_MS = 30_000;
const branchRefusal = { code: 'FORBIDDEN', message: 'This pharmacy branch is outside your scope.' };
const capabilityRefusal = {
  code: 'FORBIDDEN',
  message: 'You do not have permission for this action.',
};
const supportRefusal = { code: 'FORBIDDEN', message: SUPPORT_SESSION_REFUSED_MESSAGE };
const blockedStorage = 'D28 stopped before reaching SOP storage';
const never = () => {
  throw new Error(blockedStorage);
};

type Run = (caller: Caller, fixture: Business, pharmacyBranchId?: string) => Promise<unknown>;

const site = (business: Business, branch = business.target.id) => ({ pharmacyBranchId: branch });
const occurrence = (business: Business, occurrenceId: string, branch?: string) => ({
  ...site(business, branch),
  occurrenceId,
});
const calls = {
  access: (c) => c.access(),
  addReworkNote: (c, b, s) =>
    c.addReworkNote({ ...occurrence(b, b.rework, s), note: 'Synthetic correction' }),
  assignments: (c, b, s) => c.assignments(site(b, s)),
  board: (c, b, s) => c.board(site(b, s)),
  branches: (c) => c.branches(),
  claim: (c, b, s) => c.claim(occurrence(b, b.claimable, s)),
  completeStep: (c, b, s) =>
    c.completeStep({
      ...occurrence(b, b.inProgress, s),
      templateStepId: b.hygiene.steps[0].id,
      note: 'Synthetic check',
    }),
  createAssignment: (c, b, s) =>
    c.createAssignment({
      ...site(b, s),
      templateId: b.hygiene.id,
      target: { type: 'ROLE', roleKey: 'pharmacy-assistant' },
      frequency: 'DAILY',
      dueTimeMinutes: 840,
      startDate: today(),
    }),
  enableSite: (c, b, s = b.disabled.id) => c.enableSite({ ...site(b, s), timezone: 'UTC' }),
  evidenceTarget: (c, b, s) => c.evidenceTarget(occurrence(b, b.inProgress, s)),
  generate: (c, b, s) => c.generate(site(b, s)),
  installLibrary: (c) => c.installLibrary(),
  joinSite: (c, b, s) => c.joinSite(site(b, s)),
  linkRecord: (c, b, s) =>
    c.linkRecord({
      ...occurrence(b, b.linking, s),
      recordType: 'TEMPERATURE_LOG',
      recordId: b.reading.id,
    }),
  linkableRecords: (c, b, s) =>
    c.linkableRecords({
      ...occurrence(b, b.linking, s),
      recordType: 'TEMPERATURE_LOG',
    }),
  occurrence: (c, b, s) => c.occurrence(occurrence(b, b.inProgress, s)),
  onDemandTemplates: (c, b, s) => c.onDemandTemplates(site(b, s)),
  overdueEscalation: (c, b, s) => c.overdueEscalation(site(b, s)),
  reject: (c, b, s) => c.reject({ ...occurrence(b, b.submitted, s), reason: 'Synthetic review' }),
  report: (c, b, s) => c.report({ ...site(b, s), from: today(), to: today() }),
  roleHoldings: (c, b, s) => c.roleHoldings(site(b, s)),
  setAssignmentActive: (c, b, s) =>
    c.setAssignmentActive({
      ...site(b, s),
      assignmentId: b.daily.id,
      active: false,
    }),
  setAutoSchedule: (c, b, s) => c.setAutoSchedule({ ...site(b, s), enabled: true }),
  setOverdueEscalation: (c, b, s) =>
    c.setOverdueEscalation({
      ...site(b, s),
      enabled: true,
      delayMinutes: 30,
    }),
  setRoleHolding: (c, b, s) =>
    c.setRoleHolding({
      ...site(b, s),
      userId: b.reviewer,
      roleKey: 'pharmacy-assistant',
      held: true,
    }),
  siteSettings: (c, b, s) => c.siteSettings(site(b, s)),
  start: (c, b, s) => c.start(occurrence(b, b.scheduled, s)),
  startOnDemand: (c, b, s) => c.startOnDemand({ ...site(b, s), templateId: b.receiving.id }),
  submit: (c, b, s) => c.submit(occurrence(b, b.ready, s)),
  templates: (c) => c.templates(),
  verify: (c, b, s) => c.verify(occurrence(b, b.submitted, s)),
} satisfies Record<keyof Caller, Run>;

type Procedure = keyof typeof calls;
// These paths resolve an id after resolving a site. Check the second boundary
// with a branch the caller can actually enter, not just the first branch guard.
const occurrenceField = {
  addReworkNote: 'rework',
  claim: 'claimable',
  completeStep: 'inProgress',
  evidenceTarget: 'inProgress',
  linkRecord: 'linking',
  linkableRecords: 'linking',
  occurrence: 'inProgress',
  reject: 'submitted',
  start: 'scheduled',
  submit: 'ready',
  verify: 'submitted',
} as const satisfies Partial<Record<Procedure, keyof Business>>;

const names = Object.keys(calls) as Procedure[];
const retryModes = {
  addReworkNote: 'duplicate', // Replay appends a second note for the same send-back.
  claim: 'stable',
  completeStep: 'stable',
  createAssignment: 'stable',
  enableSite: 'stable',
  generate: 'stable',
  installLibrary: 'stable',
  joinSite: 'stable',
  linkRecord: 'stable',
  reject: 'conflict',
  setAssignmentActive: 'duplicate', // Replay rewrites updatedAt even when already inactive.
  setAutoSchedule: 'stable',
  setOverdueEscalation: 'stable',
  setRoleHolding: 'stable',
  start: 'conflict',
  submit: 'conflict',
  verify: 'conflict',
} as const satisfies Partial<Record<Procedure, 'stable' | 'conflict' | 'duplicate'>>;
type ReplayedMutation = keyof typeof retryModes;
const replayed = Object.keys(retryModes) as ReplayedMutation[];
// Already replayed against PostgreSQL in pharmacy-sop-auto-schedule.db.test.ts.
const mutations = [...replayed, 'startOnDemand'] as const;

function userFor(name: Procedure, b: Business) {
  if (name === 'verify' || name === 'reject') return b.reviewer;
  if (name === 'joinSite') return b.fresh;
  return b.worker;
}

function publicError(error: unknown) {
  if (!(error instanceof Error) || !('code' in error)) throw error;
  return { code: error.code, message: error.message };
}

function outcome(work: Promise<unknown>) {
  return work.then(
    (value) => ({ value }),
    (error: unknown) => ({ error: publicError(error) })
  );
}

let harness: Harness;

async function rollback<T>(work: (db: ScopedDb) => Promise<T>) {
  const sentinel = new Error('Rollback D28 fixtures');
  let result!: T;
  try {
    await harness.withPlatformDb(async (db) => {
      result = await work(db);
      throw sentinel;
    });
  } catch (error) {
    if (error !== sentinel) throw error;
  }
  return result;
}

function callAs<T>(
  db: ScopedDb,
  business: Business,
  userId: string,
  run: (caller: Caller) => Promise<T>,
  support = false
) {
  const { organizationId } = business;
  return harness.withOrganizationDefaults(db, organizationId, async (tx) => {
    await tx.$queryRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, userId);
    // For support probes, allow only the real ABAC user lookup. Fail closed
    // before the first resolver-side DB operation, including raw SQL and transactions.
    const callerDb = support
      ? new Proxy(tx, {
          get(_target, key) {
            if (key !== 'user') return never();
            return { findUnique: tx.user.findUnique };
          },
        })
      : tx;
    const session = {
      expires: '2099-01-01T00:00:00.000Z',
      user: {
        id: userId,
        organizationId,
        organizationSlug: organizationId,
        organizationStatus: 'ACTIVE',
        name: 'D28 caller',
        email: `${userId}@example.test`,
        title: 'Test fixture',
        role: 'EMPLOYEE',
        status: 'ACTIVE',
        department: 'OPERATIONS',
        ...(support
          ? {
              isSupportSession: true,
              supportSessionId: 'd28-support',
              platformUserId: 'd28-operator',
            }
          : {}),
      },
    };
    return run(
      harness.app.createCaller({
        db: callerDb,
        session,
        entitlements: {
          organizationId,
          enabledModules: ['pharmacy-core', 'pharmacy-safety'],
          modules: [],
          limits: {},
          activeSeats: 5,
          seatLimit: 10,
        },
        organization: null,
        support: null,
        requestMeta: { ip: null, userAgent: null },
        audit: { detail: {}, db: tx },
      }).pharmacySop
    );
  });
}

describe.skipIf(!runtimeUrl)('D28 pharmacy SOP real caller on PostgreSQL', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = runtimeUrl;
    harness = await loadHarness();
    const [role] = await harness.db.$queryRawUnsafe<
      {
        pg16: boolean;
        distinctRoles: boolean;
        restrictedRuntime: boolean;
        restrictedOwner: boolean;
      }[]
    >(`
      SELECT current_setting('server_version_num')::int / 10000 = 16 AS "pg16",
             runtime.oid <> owner.oid AS "distinctRoles",
             NOT runtime.rolsuper AND NOT runtime.rolbypassrls AS "restrictedRuntime",
             NOT owner.rolsuper AND NOT owner.rolbypassrls AS "restrictedOwner"
      FROM pg_database d JOIN pg_roles owner ON owner.oid = d.datdba
      JOIN pg_roles runtime ON runtime.rolname = current_user
      WHERE d.datname = current_database()
    `);
    expect(role).toEqual({
      pg16: true,
      distinctRoles: true,
      restrictedRuntime: true,
      restrictedOwner: true,
    });
  }, DATABASE_CASE_TIMEOUT_MS);

  afterAll(async () => {
    try {
      await harness?.db.$disconnect();
    } finally {
      if (oldUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = oldUrl;
    }
  });

  it('keeps the matrix in sync with the router and named gate inventory', () => {
    const procedures = harness.app._def.procedures;
    expect(Object.keys(procedures).sort()).toEqual(
      names.map((name) => `pharmacySop.${name}`).sort()
    );
    expect(
      Object.keys(PHARMACY_PROCEDURE_GATES)
        .filter((path) => path.startsWith('pharmacySop.'))
        .sort()
    ).toEqual(Object.keys(procedures).sort());
    expect(
      Object.entries(harness.sopRouter._def.record)
        .filter(([, procedure]) => procedure._def.type === 'mutation')
        .map(([name]) => name)
        .sort()
    ).toEqual([...mutations].sort());
  });

  for (const name of names) {
    it(
      `${name}: tenant, branch and named capability boundaries`,
      async () => {
        await rollback(async (db) => {
          const target = await seedBusiness(db, harness);
          const foreign = await seedBusiness(db, harness, true);
          const beforeTarget = await snapshot(db, target.organizationId);
          const beforeForeign = await snapshot(db, foreign.organizationId);
          const run: Run = calls[name];
          const missing = `d28_missing_${randomUUID()}`;
          const denied = await outcome(callAs(db, target, target.denied, (c) => run(c, target)));
          const ownFlags = (timezone: string) => ({
            canManage: true,
            canComplete: true,
            canVerify: true,
            organizationTimezone: timezone,
          });

          switch (name) {
            case 'access':
              expect(denied).toEqual({
                value: {
                  canManage: false,
                  canComplete: false,
                  canVerify: false,
                  organizationTimezone: null,
                },
              });
              expect(await callAs(db, foreign, foreign.worker, (c) => c.access())).toEqual(
                ownFlags(foreign.timezone)
              );
              expect(await callAs(db, target, target.unrelated, (c) => c.access())).toEqual(
                ownFlags(target.timezone)
              );
              break;
            case 'branches': {
              expect(denied).toEqual({ error: capabilityRefusal });
              const foreignBranches = await callAs(db, foreign, foreign.worker, (c) =>
                c.branches()
              );
              expect(foreignBranches.map((b) => b.pharmacyBranchId).sort()).toEqual(
                [foreign.target.id, foreign.disabled.id].sort()
              );
              const assigned = await callAs(db, target, target.unrelated, (c) => c.branches());
              expect(assigned.map((b) => b.pharmacyBranchId)).toEqual([target.other.id]);
              break;
            }
            case 'templates': {
              expect(denied).toEqual({ error: capabilityRefusal });
              for (const [business, actor] of [
                [foreign, foreign.worker],
                [target, target.unrelated],
              ] as const) {
                const rows = await callAs(db, business, actor, (c) => c.templates());
                const localTemplates = await db.restaurantSopTemplate.findMany({
                  where: { organizationId: business.organizationId },
                  select: { id: true },
                });
                expect(rows.map((row) => row.id).sort()).toEqual(
                  localTemplates.map((row) => row.id).sort()
                );
              }
              break;
            }
            case 'installLibrary': {
              expect(denied).toEqual({ error: capabilityRefusal });
              // This takes no target input and operates on the acting business, even
              // when a capable member is only assigned to the other branch.
              for (const [business, actor, untouched] of [
                [foreign, foreign.worker, target],
                [target, target.unrelated, foreign],
              ] as const) {
                const beforeUntouched = await snapshot(db, untouched.organizationId);
                const installed = await callAs(db, business, actor, (c) => c.installLibrary());
                expect(installed).toHaveLength(harness.packs.length);
                const localTemplates = await db.restaurantSopTemplate.findMany({
                  where: { organizationId: business.organizationId },
                  select: { id: true },
                });
                expect(localTemplates).toHaveLength(harness.packs.length);
                expect(await snapshot(db, untouched.organizationId)).toEqual(beforeUntouched);
              }
              return;
            }
            default:
              expect(denied).toEqual({ error: capabilityRefusal });
              for (const [business, actor] of [
                [foreign, foreign.worker],
                [target, target.unrelated],
              ] as const) {
                const existing = await outcome(callAs(db, business, actor, (c) => run(c, target)));
                const absent = await outcome(
                  callAs(db, business, actor, (c) => run(c, target, missing))
                );
                expect(existing).toEqual({ error: branchRefusal });
                expect(existing).toEqual(absent);
              }
              const key = occurrenceField[name as keyof typeof occurrenceField];
              const missingRef = key
                ? { ...target, [key]: missing }
                : name === 'setAssignmentActive'
                  ? { ...target, daily: { ...target.daily, id: missing } }
                  : name === 'createAssignment'
                    ? { ...target, hygiene: { ...target.hygiene, id: missing } }
                    : name === 'startOnDemand'
                      ? { ...target, receiving: { ...target.receiving, id: missing } }
                      : null;
              if (missingRef) {
                const actors = [
                  { business: foreign, actor: foreign.worker, branch: foreign.target.id },
                ];
                if (key || name === 'setAssignmentActive') {
                  actors.push({
                    business: target,
                    actor: target.unrelated,
                    branch: target.other.id,
                  });
                }
                for (const { business, actor, branch } of actors) {
                  const existing = await outcome(
                    callAs(db, business, actor, (c) => run(c, target, branch))
                  );
                  const absent = await outcome(
                    callAs(db, business, actor, (c) => run(c, missingRef, branch))
                  );
                  expect(existing).toEqual({
                    error: {
                      code: 'NOT_FOUND',
                      message:
                        name === 'setAssignmentActive'
                          ? 'Assignment not found.'
                          : 'Procedure not found.',
                    },
                  });
                  expect(existing).toEqual(absent);
                }
              }
          }
          expect(await snapshot(db, target.organizationId)).toEqual(beforeTarget);
          expect(await snapshot(db, foreign.organizationId)).toEqual(beforeForeign);
        });
      },
      DATABASE_CASE_TIMEOUT_MS
    );
  }

  for (const name of mutations) {
    describe(`${name} support session`, () => {
      let result: Awaited<ReturnType<typeof outcome>>;
      beforeEach(async () => {
        result = await rollback(async (db) => {
          const b = await seedBusiness(db, harness);
          const before = await snapshot(db, b.organizationId);
          const run: Run = calls[name];
          const actual = await outcome(callAs(db, b, userFor(name, b), (c) => run(c, b), true));
          expect(await snapshot(db, b.organizationId)).toEqual(before);
          // A fixture/authentication error must fail the setup, not satisfy it.fails.
          expect([
            { error: supportRefusal },
            { error: { code: 'INTERNAL_SERVER_ERROR', message: blockedStorage } },
          ]).toContainEqual(actual);
          return actual;
        });
      }, DATABASE_CASE_TIMEOUT_MS);
      if (name === 'setRoleHolding') {
        it('refuses before the SOP resolver accesses storage', () => {
          expect(result).toEqual({ error: supportRefusal });
        });
      } else {
        // Intended: support may run every pharmacySop mutation except setRoleHolding (tests/fixtures/support-session-mutation-policy.ts:283-284).
        it('reaches the SOP resolver storage boundary', () => {
          expect(result).toEqual({
            error: { code: 'INTERNAL_SERVER_ERROR', message: blockedStorage },
          });
        });
      }
    });

    if (name === 'startOnDemand') continue;

    describe(`${name} identical retry`, () => {
      let replay: Awaited<ReturnType<typeof outcome>>;
      let first: Awaited<ReturnType<typeof snapshot>>;
      let second: Awaited<ReturnType<typeof snapshot>>;

      beforeEach(async () => {
        ({ first, second, replay } = await rollback(async (db) => {
          const b = await seedBusiness(db, harness);
          const run: Run = calls[name];
          const actor = userFor(name, b);
          const before = await snapshot(db, b.organizationId);
          await callAs(db, b, actor, (c) => run(c, b));
          const afterFirst = await snapshot(db, b.organizationId);
          expect(afterFirst).not.toEqual(before);
          const attempt = await outcome(callAs(db, b, actor, (c) => run(c, b)));
          return {
            first: afterFirst,
            second: await snapshot(db, b.organizationId),
            replay: attempt,
          };
        }));
      }, DATABASE_CASE_TIMEOUT_MS);

      if (retryModes[name] === 'duplicate') {
        // D28 finding: the retry writes again instead of preserving the first result.
        it.fails('leaves exactly the first mutation’s persisted state', () => {
          expect(second).toEqual(first);
        });
      } else {
        it('leaves exactly the first mutation’s persisted state', () => {
          expect(second).toEqual(first);
          if (retryModes[name] === 'conflict') {
            expect(replay).toMatchObject({ error: { code: 'CONFLICT' } });
          } else {
            expect(replay).toHaveProperty('value');
          }
        });
      }
    });
  }
});
