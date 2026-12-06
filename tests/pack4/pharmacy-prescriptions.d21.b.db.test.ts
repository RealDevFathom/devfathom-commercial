// @vitest-environment node
import { TRPCError } from '@trpc/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SUPPORT_SESSION_REFUSED_MESSAGE } from '@/lib/tenancy/support-session-rule';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  caller,
  closeDatabase,
  ids,
  inputs,
  invoke,
  mutations,
  names,
  openDatabase,
  runtime,
  snapshot,
  storage,
  test,
  type Name,
} from './pharmacy-prescriptions.d21.a';

const branchless = names.filter((name) => name !== 'workspace' && name !== 'captureRefillReminder');

function capabilityMessage(name: Name) {
  if (name === 'captureRefillReminder')
    return 'Selling a prescription-only or restricted medicine needs the pharmacist dispensing permission.';
  if (name === 'counterPatients' || name === 'counterPatientPanel')
    return 'You do not have permission to access counter patients.';
  if (['readPatient', 'exportPatient', 'recordConsent'].includes(name))
    return 'You do not have permission for this action.';
  return 'Prescription file access is not permitted.';
}
async function response<T>(call: Promise<T>) {
  try {
    return { value: await call };
  } catch (error) {
    if (!(error instanceof TRPCError)) throw error;
    return { code: error.code, message: error.message };
  }
}

async function seedFill(
  api: ReturnType<typeof caller>,
  db: ScopedDb,
  tenant: ReturnType<typeof ids>
) {
  const rx = await api.capture(inputs(tenant).capture);
  const line = await db.prescriptionLine.findFirstOrThrow({ where: { prescriptionId: rx.id } });
  await db.prescriptionFill.create({
    data: {
      id: tenant.fill,
      branchId: tenant.branch,
      prescriptionLineId: line.id,
      fillSequence: 1,
      quantityCanonicalUnits: 2,
      dispensedByUserId: tenant.staff,
      idempotencyKey: tenant.fill,
    },
  });
}

// Where a handler stops once it has advanced: the stubbed storage, or the fenced clinical access.
const storageStops = new Set(['capture', 'draftCartFromSource', 'extractSource', 'readSource']);
const stoppedAt = (name: string) => ({
  code: 'INTERNAL_SERVER_ERROR',
  message: storageStops.has(name)
    ? 'Prescription storage unavailable. Retry later.'
    : 'D21 stopped clinical access',
});

describe.skipIf(!process.env.TEST_DATABASE_URL)('D21 prescription procedure boundaries', () => {
  beforeAll(openDatabase);
  afterAll(closeDatabase);
  it('accounts for every mounted procedure and mutation', () => {
    const entries = Object.entries(runtime.procedures);
    const mounted = (type?: string) =>
      entries
        .filter(([, proc]) => !type || proc._def.type === type)
        .map(([name]) => name)
        .sort();
    expect(mounted()).toEqual([...names].sort());
    expect(mounted('mutation')).toEqual([...mutations].sort());
  });

  test.for(names)(
    '%s refuses a branch-assigned employee missing its capability',
    async (name, { fixture: { home, other, run } }) => {
      await run(home, home.denied, async (api, db) => {
        const before = await snapshot(db);
        // Preserve the irrelevant grants so a check of the wrong capability cannot pass.
        const keep =
          name === 'captureRefillReminder'
            ? ['pharmacy:counter', 'pharmacy:prescriptions']
            : name.startsWith('counter')
              ? ['pharmacy:prescriptions']
              : ['pharmacy:counter'];
        await db.organizationRolePermission.updateMany({
          where: { organizationRoleId: home.denied, capability: { in: keep } },
          data: { effect: 'ALLOW' },
        });
        for (const target of [home, other, ids('d21-absent')])
          expect(await response(invoke(api, name, target))).toEqual({
            code: 'FORBIDDEN',
            message: capabilityMessage(name),
          });
        expect(await snapshot(db)).toEqual(before);
      });
    }
  );

  // Intended: support may run every pharmacyPrescriptions mutation (tests/fixtures/support-session-mutation-policy.ts:272-273).
  test.for(mutations)(
    '%s lets an otherwise entitled support session advance past the support rule',
    async (name, { fixture: { home, run } }) => {
      const result = await run(home, home.staff, (api) => response(invoke(api, name, home)), {
        guard: true,
        support: true,
      });
      expect(result).toEqual(stoppedAt(name));
      expect(result).not.toMatchObject({ message: SUPPORT_SESSION_REFUSED_MESSAGE });
    }
  );

  // These tenant-wide handlers reach clinical operations without requiring a branch assignment.
  test.fails.for(branchless)(
    '%s refuses an entitled employee with no assigned branches',
    async (name, { fixture: { home, run } }) => {
      const missing = ids('d21-absent');
      const replies = await run(
        home,
        home.unassigned,
        async (api) => [
          await response(invoke(api, name, home)),
          await response(invoke(api, name, missing)),
        ],
        { guard: true }
      );
      if (name === 'counterPatients' && 'value' in replies[0]) {
        expect(replies[0].value).toEqual({ patients: [] });
      } else
        expect(replies[0]).toMatchObject({
          code: expect.stringMatching(/^(FORBIDDEN|NOT_FOUND)$/),
        });
      expect(replies[1]).toEqual(replies[0]);
    }
  );

  const privateRecords = [
    'recordConsent',
    'uploadSource',
    'readSource',
    'capture',
    'extractSource',
    'draftCartFromSource',
    'readPatient',
    'exportPatient',
    'counterPatientPanel',
  ] as const;
  test.for(privateRecords)(
    '%s gives foreign and nonexistent records identical refusals',
    async (name, { fixture: { home, other, run } }) => {
      const before = await run(other, other.staff, (_, db) => snapshot(db));
      await run(home, home.staff, async (api, db) => {
        const local = await snapshot(db);
        const foreign = await response(invoke(api, name, other));
        const missing = await response(invoke(api, name, ids('d21-absent')));
        expect(foreign).toMatchObject({
          code: name === 'recordConsent' ? expect.any(String) : 'NOT_FOUND',
        });
        expect(foreign).toEqual(missing);
        expect(await snapshot(db)).toEqual(local);
      });
      expect(await run(other, other.staff, (_, db) => snapshot(db))).toEqual(before);
    }
  );

  test('recordConsent returns a client refusal for an unavailable patient', async ({
    fixture: { home, run },
  }) => {
    const result = await run(home, home.staff, (api) =>
      response(api.recordConsent(inputs(ids('d21-absent')).recordConsent))
    );
    expect(result).toMatchObject({ code: expect.stringMatching(/^(FORBIDDEN|NOT_FOUND)$/) });
  });

  test('counterPatients only returns matching rows in the signed-in business', async ({
    fixture: { home, other, run },
  }) => {
    await run(home, home.staff, async (api, db) => {
      const before = await snapshot(db);
      expect(
        (await api.counterPatients(inputs(home).counterPatients)).patients.map((p) => p.patientId)
      ).toEqual([home.patient]);
      expect((await api.counterPatients(inputs(other).counterPatients)).patients).toEqual([]);
      expect(await snapshot(db)).toEqual(before);
    });
  });
  test.for(['createPatient', 'createPrescriber'] as const)(
    '%s registers a foreign fixture label only in the caller’s business',
    async (name, { fixture: { home, other, run } }) => {
      const before = await run(other, other.staff, (_, db) => snapshot(db));
      await run(home, home.staff, async (api) => {
        const result = await invoke(api, name, other);
        expect(result).toMatchObject({
          organizationId: home.org,
          id: expect.not.stringMatching(new RegExp(other.org)),
        });
      });
      expect(await run(other, other.staff, (_, db) => snapshot(db))).toEqual(before);
    }
  );

  test('capture persists the same prescription and lines once across a retry', async ({
    fixture: { home, run },
  }) => {
    await run(home, home.staff, async (api, db) => {
      const input = inputs(home).capture;
      const first = await api.capture(input);
      const once = await snapshot(db);
      expect(await api.capture(input)).toEqual(first);
      expect(await snapshot(db)).toEqual(once);
      expect(await db.prescription.count()).toBe(1);
      expect(await db.prescriptionLine.count()).toBe(1);
    });
  });

  test('a duplicate prescriber registration changes the directory once', async ({
    fixture: { home, run },
  }) => {
    await run(home, home.staff, async (api, db) => {
      const input = { name: 'D21 retry', registrationNumber: 'D21-retry' };
      await api.createPrescriber(input);
      const once = await snapshot(db);
      expect(await response(api.createPrescriber(input))).toMatchObject({ code: 'CONFLICT' });
      expect(await snapshot(db)).toEqual(once);
      expect(await db.pharmacyPrescriber.count({ where: input })).toBe(1);
    });
  });

  test('captureRefillReminder gives a foreign fill the same refusal as an absent fill at an assigned branch', async ({
    fixture: { home, other, run },
  }) => {
    await run(other, other.staff, (api, db) => seedFill(api, db, other));
    const foreignBefore = await run(other, other.staff, (_, db) => snapshot(db));
    await run(home, home.staff, async (api, db) => {
      const before = await snapshot(db);
      for (const fillId of [other.fill, 'd21-absent-fill']) {
        const result = await response(
          api.captureRefillReminder({ ...inputs(home).captureRefillReminder, fillId })
        );
        expect(result).toEqual({ code: 'NOT_FOUND', message: 'FILL_NOT_FOUND' });
      }
      expect(await snapshot(db)).toEqual(before);
    });
    expect(await run(other, other.staff, (_, db) => snapshot(db))).toEqual(foreignBefore);
  });

  test('captureRefillReminder consumes one reminder slot on exact retry', async ({
    fixture: { home, run },
  }) => {
    await run(home, home.staff, async (api, db) => {
      await seedFill(api, db, home);
      await api.recordConsent(inputs(home).recordConsent);
      const input = inputs(home).captureRefillReminder;
      const first = await api.captureRefillReminder(input);
      const once = await snapshot(db);
      // A uniqueness refusal aborts its statement; retain the first request for inspection.
      await db.$executeRawUnsafe('SAVEPOINT d21_retry');
      const second = await response(api.captureRefillReminder(input));
      if (second.code) {
        await db.$executeRawUnsafe('ROLLBACK TO SAVEPOINT d21_retry');
        expect(second.code).toBe('CONFLICT');
      } else expect(second.value).toEqual(first);
      expect(await snapshot(db)).toEqual(once);
      expect(
        await db.pharmacyRefillReminderCapture.count({
          where: { idempotencyKey: input.idempotencyKey },
        })
      ).toBe(1);
    });
  });

  test.for(['extractSource', 'draftCartFromSource'] as const)(
    '%s proposes twice without changing data',
    async (name, { fixture: { home, run } }) => {
      await run(home, home.staff, async (api, db) => {
        const before = await snapshot(db);
        const first = await invoke(api, name, home);
        expect(await invoke(api, name, home)).toEqual(first);
        expect(await snapshot(db)).toEqual(before);
      });
    }
  );

  // Patient registration, consent recording and upload each dispatch a fresh write on retry.
  test.fails.for(['createPatient', 'recordConsent', 'uploadSource'] as const)(
    '%s dispatches only one write for two identical requests',
    async (name, { fixture: { home, run } }) => {
      await run(home, home.staff, async (api, db) => {
        await invoke(api, name, home);
        const once = await snapshot(db);
        let attempts = 1;
        storage.replayWrites = 0;
        // Intercept only the second insert/put. Real ledger, tenant and replay lookups still run.
        const replayDb: ScopedDb = new Proxy(db, {
          get(target, key, receiver) {
            if (key === '$transaction')
              return (operation: (tx: ScopedDb) => Promise<unknown>) => operation(replayDb);
            if (key === 'pharmacyPatient' || key === 'patientConsent')
              return new Proxy(target[key], {
                get(delegate, method) {
                  if (method === 'create')
                    return () => {
                      attempts++;
                      throw new Error('D21 stopped duplicate insert');
                    };
                  return Reflect.get(delegate, method);
                },
              });
            return Reflect.get(target, key, receiver);
          },
        });
        try {
          await response(invoke(caller(replayDb, home, home.staff), name, home));
          attempts += storage.replayWrites;
        } finally {
          storage.replayWrites = undefined;
        }
        expect(await snapshot(db)).toEqual(once);
        expect(attempts).toBe(1);
      });
    }
  );

  // Both branch lookups give a different refusal for an unassigned branch than a missing one.
  test.fails.for(['workspace', 'captureRefillReminder'] as const)(
    '%s conceals branch existence in its refusal',
    async (name, { fixture: { home, run } }) => {
      await run(home, home.unassigned, async (_, db) => {
        // Model both lookup results on the same nonexistent ID, without looking up a real branch.
        const target = { ...home, branch: 'd21-hypothetical' };
        const replies = [];
        for (const present of [false, true]) {
          const row = present ? { id: target.branch, name: 'Fixture branch' } : null;
          const scoped = new Proxy(db, {
            get(original, key, receiver) {
              if (key === 'pharmacyBranch')
                return { findMany: async () => (row ? [row] : []), findFirst: async () => row };
              return Reflect.get(original, key, receiver);
            },
          });
          replies.push(await response(invoke(caller(scoped, home, home.unassigned), name, target)));
        }
        expect(replies[0]).toMatchObject({ code: 'NOT_FOUND' });
        expect(replies[1]).toEqual(replies[0]);
      });
    }
  );

  // The fill guard distinguishes a fill dispensed elsewhere from an absent fill.
  test.fails(
    'captureRefillReminder conceals the existence of an out-of-branch fill',
    async ({ fixture: { home, run } }) => {
      await run(home, home.staff, async (_, db) => {
        const replies = [];
        for (const present of [false, true]) {
          const scoped = new Proxy(db, {
            get(original, key, receiver) {
              if (key === 'prescriptionFill')
                return {
                  findFirst: async () => (present ? { branchId: 'd21-hypothetical' } : null),
                };
              return Reflect.get(original, key, receiver);
            },
          });
          replies.push(
            await response(
              caller(scoped, home, home.staff).captureRefillReminder(
                inputs(home).captureRefillReminder
              )
            )
          );
        }
        expect(replies[0]).toMatchObject({ code: 'NOT_FOUND' });
        expect(replies[1]).toEqual(replies[0]);
      });
    }
  );

  test('workspace omits fills when no branch is assigned', async ({ fixture: { home, run } }) => {
    await run(home, home.unassigned, async (_, db) => {
      const fill = {
        id: 'd21-hypothetical-fill',
        branchId: 'd21-hypothetical',
        quantityCanonicalUnits: 1,
        reminderCapture: null,
      };
      const rx = {
        patient: { id: 'd21-hypothetical-patient', cnic: null, phone: null },
        authorizedRepeats: 0,
        lines: [{ authorizedCanonicalUnits: 1, fills: [fill] }],
      };
      const model = new Proxy(db, {
        get(target, key, receiver) {
          if (key === 'prescription') return { findMany: async () => [rx] };
          if (['pharmacyPatient', 'pharmacyPrescriber', 'medicine'].includes(String(key)))
            return { findMany: async () => [] };
          return Reflect.get(target, key, receiver);
        },
      });
      const result = await response(caller(model, home, home.unassigned).workspace());
      if (result.code) {
        expect(result.code).toMatch(/^(FORBIDDEN|NOT_FOUND)$/);
      } else {
        expect(result.value.branches).toEqual([]);
        expect(result.value.prescriptions.flatMap((p) => p.lines.flatMap((l) => l.fills))).toEqual(
          []
        );
      }
    });
  });
});
