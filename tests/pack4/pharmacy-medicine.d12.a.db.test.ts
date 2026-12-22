import { TRPCError } from '@trpc/server';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PHARMACY_PROCEDURE_GATES } from '@/lib/abac/pharmacy-procedure-gates';
import { SUPPORT_SESSION_REFUSED_MESSAGE } from '@/lib/tenancy/support-session-rule';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { TRPCContext } from '@/server/trpc';

import {
  calls,
  fixtures,
  memberReads,
  mutations,
  ownTenantWrites,
  seed,
  type Fixtures,
  type Api,
  type Name,
} from './pharmacy-medicine.d12.b';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;

// The audit sink is outside this transaction. Keep the actual router, RLS and ABAC.
vi.mock('@/server/audit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

let scoped: typeof import('@/lib/tenancy/scoped-db');
let trpc: typeof import('@/server/trpc');
let medicine: typeof import('@/server/routers/pharmacy-medicine').pharmacyMedicineRouter;
let disconnect: (() => Promise<void>) | undefined;

type Work = (tx: ScopedDb, f: Fixtures) => Promise<void>;
type Person = { id: string; org: string };
// All fixture and attempted domain writes roll back, including append-only rows.
const rollback = new Error('D12 fixture rollback');
async function isolated(work: Work) {
  try {
    await scoped.withPlatformDb(
      async (tx) => {
        const f = fixtures();
        await seed(scoped, tx, f);
        await work(tx, f);
        throw rollback;
      },
      { timeout: 30_000 }
    );
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

async function as<T>(
  tx: ScopedDb,
  actor: Person,
  run: (api: Api, db: ScopedDb) => Promise<T>,
  wrap: (db: ScopedDb) => ScopedDb = (db) => db,
  support = false
): Promise<T> {
  await tx.$executeRawUnsafe('SAVEPOINT d12_caller');
  try {
    const result = await scoped.withOrganizationDefaults(tx, actor.org, async (db) => {
      await db.$queryRaw`SELECT set_config('app.current_user_id', ${actor.id}, true)`;
      const ctx: TRPCContext = {
        db: wrap(db),
        entitlements: {
          organizationId: actor.org,
          enabledModules: ['pharmacy-core', 'pharmacy-inventory'],
          modules: [],
          limits: {},
          seatLimit: 10,
          activeSeats: 1,
        },
        session: {
          expires: '2099-01-01',
          user: {
            id: actor.id,
            name: actor.id,
            email: `${actor.id}@example.test`,
            title: 'Synthetic catalogue member',
            organizationSlug: actor.org,
            organizationStatus: 'ACTIVE',
            role: 'EMPLOYEE',
            department: 'LEADERSHIP',
            status: 'ACTIVE',
            organizationId: actor.org,
          },
        },
        organization: {
          id: actor.org,
          slug: actor.org,
          displayName: actor.org,
          legalName: actor.org,
          status: 'ACTIVE',
          deploymentMode: 'SHARED',
          timezone: 'UTC',
          locale: 'en',
          currency: 'PKR',
          seatLimit: 10,
          isDemo: false,
          vertical: 'PHARMACY',
        },
        support: support
          ? {
              supportSessionId: 'd12_synthetic_session',
              platformUserId: 'd12_synthetic_operator',
              organizationId: actor.org,
              tenantUserId: actor.id,
              tenantUserRole: 'EMPLOYEE',
              expiresAt: new Date('2099-01-01'),
              reason: 'Synthetic support fixture',
            }
          : null,
        requestMeta: { ip: null, userAgent: null },
        audit: { detail: {} },
      };
      const root = trpc.router({ pharmacyMedicine: medicine });
      return run(root.createCaller(ctx).pharmacyMedicine, db);
    });
    await tx.$executeRawUnsafe('RELEASE SAVEPOINT d12_caller');
    return result;
  } catch (error) {
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT d12_caller');
    await tx.$executeRawUnsafe('RELEASE SAVEPOINT d12_caller');
    throw error;
  }
}

function stopBeforeResolver(db: ScopedDb) {
  const stop = () => {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'D12 stopped at the mocked domain boundary',
    });
  };
  return new Proxy(db, {
    get(_target, key) {
      // Real authorization can still read the caller's grants. No domain read, transaction or write can run.
      if (key === 'user') return { findUnique: db.user.findUnique };
      if (typeof key === 'string' && key.startsWith('$')) return stop;
      return new Proxy({}, { get: () => stop });
    },
  });
}

function stopAt(delegate: keyof ScopedDb, method: string) {
  return (db: ScopedDb): ScopedDb =>
    new Proxy(db, {
      get(target, key, receiver) {
        if (key !== delegate) return Reflect.get(target, key, receiver);
        return new Proxy(Reflect.get(target, key, receiver), {
          get(model, op, receiver) {
            if (op !== method) return Reflect.get(model, op, receiver);
            return () => {
              throw new TRPCError({
                code: 'PRECONDITION_FAILED',
                message: 'D12 stopped before branch data access',
              });
            };
          },
        });
      },
    });
}

const outcome = <T>(result: Promise<T>) =>
  result.then(
    (data) => ({ data }),
    (error: { code?: string; message: string }) => ({ code: error.code, message: error.message })
  );

async function state(tx: ScopedDb, f: Fixtures, org = f.a) {
  return scoped.withOrganizationDefaults(tx, org, async (db) => {
    const tables = [
      'pharmacy_medicines',
      'pharmacy_medicine_provenance',
      'pharmacy_medicine_strength_components',
      'pharmacy_medicine_publication_entries',
      'pharmacy_drap_ingests',
      'pharmacy_presentations',
      'pharmacy_pack_levels',
      'pharmacy_medicine_barcodes',
      'pharmacy_medicine_aliases',
      'pharmacy_medicine_pack_mrps',
      'pharmacy_pack_prices',
      'pharmacy_ingredients',
      'pharmacy_catalogue_edits',
      'pharmacy_reference_connectors',
      'pharmacy_reference_connector_runs',
      'pharmacy_reference_connector_proposals',
      'pharmacy_drap_price_alerts',
      'pharmacy_price_change_proposals',
      'pharmacy_staged_medicine_links',
      'pharmacy_safety_stocks',
      'pharmacy_medicine_publication_batches',
      'pharmacy_medicine_review_decisions',
    ];
    return Object.fromEntries(
      await Promise.all(
        tables.map(async (table) => {
          const [row] = await db.$queryRawUnsafe<{ rows: unknown[] }[]>(
            `SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY t.id), '[]'::jsonb) AS rows FROM "${table}" t WHERE "organizationId" = $1`,
            org
          );
          return [table, row.rows];
        })
      )
    );
  });
}

describe.skipIf(!databaseUrl)('D12 pharmacy medicine in PostgreSQL', () => {
  beforeAll(async () => {
    const ownerUrl = process.env.PHARMACY_DB_TEST_OWNER_URL;
    if (!ownerUrl)
      throw new Error('Set PHARMACY_DB_TEST_OWNER_URL for the migrated disposable test database.');
    const owner = new pg.Client({ connectionString: ownerUrl });
    const sql = `SELECT current_user AS name, current_database() AS db, current_setting('server_version_num')::int / 10000 AS version, r.rolsuper, r.rolbypassrls
      FROM pg_roles r WHERE rolname = current_user`;
    await owner.connect();
    try {
      const [ownerRole] = (await owner.query(sql)).rows;
      expect(ownerRole).toMatchObject({ version: 16, rolsuper: false, rolbypassrls: false });
      expect(ownerRole.db).toMatch(/(?:^|[_-])(test|tmp|e2e|disposable)(?:$|[_-])/);
      scoped = await import('@/lib/tenancy/scoped-db');
      const { db } = await import('@/lib/db');
      disconnect = () => db.$disconnect();
      const [runtime] = await scoped.withPlatformDb((tx) =>
        tx.$queryRawUnsafe<(typeof ownerRole)[]>(sql)
      );
      expect(runtime).toMatchObject({
        db: ownerRole.db,
        version: 16,
        rolsuper: false,
        rolbypassrls: false,
      });
      expect(runtime.name).not.toBe(ownerRole.name);
      trpc = await import('@/server/trpc');
      ({ pharmacyMedicineRouter: medicine } = await import('@/server/routers/pharmacy-medicine'));
    } finally {
      await owner.end();
    }
  }, 30_000);

  afterAll(async () => disconnect?.());

  const names = Object.keys(calls(fixtures())) as Name[];
  it('accounts for every router procedure and mutation', () => {
    expect([...names].sort()).toEqual(Object.keys(medicine._def.procedures).sort());
    expect(names.map((name) => `pharmacyMedicine.${name}`).sort()).toEqual(
      Object.keys(PHARMACY_PROCEDURE_GATES)
        .filter((key) => key.startsWith('pharmacyMedicine.'))
        .sort()
    );
    expect([...mutations].sort()).toEqual(
      Object.entries(medicine._def.procedures)
        .filter(([, procedure]) => procedure._def.type === 'mutation')
        .map(([name]) => name)
        .sort()
    );
  });

  it.each(names.filter((name) => !memberReads.has(name)))(
    '%s refuses a member missing the named capability',
    (name) =>
      isolated(async (tx, f) => {
        const before = await state(tx, f);
        await expect(as<unknown>(tx, f.unprivileged, calls(f)[name])).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
        expect(await state(tx, f)).toEqual(before);
      })
  );

  it.each(names.filter((name) => !ownTenantWrites.has(name)))(
    '%s does not distinguish another business’s record from a missing record',
    (name) =>
      isolated(async (tx, f) => {
        const before = await state(tx, f);
        const outsiderBefore = await state(tx, f, f.b);
        const call = async (absent: boolean) => {
          if (name === 'priceNotices') {
            const { rows, packRows } = await as(tx, f.outsider, calls(f, absent).priceNotices);
            return { data: { rows, packRows } };
          }
          return outcome(as<unknown>(tx, f.outsider, calls(f, absent)[name]));
        };
        const foreign = await call(false);
        const missing = await call(true);
        expect(foreign).toEqual(missing);
        expect(JSON.stringify(foreign)).not.toContain(f.a);
        expect(JSON.stringify(foreign)).not.toContain(f.id('medicine'));
        expect(foreign).not.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
        expect(await state(tx, f)).toEqual(before);
        expect(await state(tx, f, f.b)).toEqual(outsiderBefore);
      })
  );

  // Intended: support may run every pharmacyMedicine mutation (tests/fixtures/support-session-mutation-policy.ts:263-264).
  it.each(mutations)('%s lets an otherwise authorized support session reach its resolver', (name) =>
    isolated(async (tx, f) => {
      const before = await state(tx, f);
      const refusal = await outcome(
        as<unknown>(tx, f.reviewer, calls(f)[name], stopBeforeResolver, true)
      );
      expect(await state(tx, f)).toEqual(before);
      expect(refusal).toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: 'D12 stopped at the mocked domain boundary',
      });
      expect(refusal).not.toMatchObject({ message: SUPPORT_SESSION_REFUSED_MESSAGE });
    })
  );

  it.each([
    ['priceOverrides', 'pharmacyPackPrice', 'findMany'],
    ['setPackPrice', 'pharmacyCatalogueEdit', 'create'],
  ] as const)('%s refuses before touching a sibling branch record', (name, delegate, method) =>
    isolated(async (tx, f) => {
      const before = await state(tx, f);
      const refusal = await outcome(
        as<unknown>(tx, f.sibling, calls(f)[name], stopAt(delegate, method))
      );
      expect(await state(tx, f)).toEqual(before);
      expect(refusal).toMatchObject({ code: 'FORBIDDEN' });
    })
  );

  // The staged summaries have no branch admission check.
  it.fails.each([
    ['stagedMedicineCreation', 'pharmacyCatalogueEdit', 'findMany'],
    ['catalogueEdits', 'pharmacyCatalogueEdit', 'findMany'],
  ] as const)('%s refuses before touching a sibling branch record', (name, delegate, method) =>
    isolated(async (tx, f) => {
      const before = await state(tx, f);
      const refusal = await outcome(
        as<unknown>(tx, f.sibling, calls(f)[name], stopAt(delegate, method))
      );
      expect(await state(tx, f)).toEqual(before);
      expect(refusal).toMatchObject({ code: 'FORBIDDEN' });
    })
  );

  it.each([...ownTenantWrites])('%s writes only to the caller’s own business', (name) =>
    isolated(async (tx, f) => {
      const homeBefore = await state(tx, f);
      const callerBefore = await state(tx, f, f.b);
      await as<unknown>(tx, f.outsider, calls(f)[name]);
      expect(await state(tx, f)).toEqual(homeBefore);
      expect(await state(tx, f, f.b)).not.toEqual(callerBefore);
    })
  );

  it.each(['proposedImport', 'decideCatalogueEdit', 'runStagedMedicineCreation'] as const)(
    '%s refuses a reviewer assigned only to a sibling branch',
    (name) =>
      isolated(async (tx, f) => {
        const before = await state(tx, f);
        await expect(as<unknown>(tx, f.sibling, calls(f)[name])).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
        expect(await state(tx, f)).toEqual(before);
      })
  );

  it('redacts purchase price for an ordinary signed-in member, but does not hide the shared catalogue', () =>
    isolated(async (tx, f) => {
      const visible = await as(tx, f.reviewer, calls(f).get);
      const restricted = await as(tx, f.unprivileged, calls(f).get);
      expect(await as(tx, f.sibling, calls(f).get)).toMatchObject({ id: visible.id });
      expect(visible).toMatchObject({ id: f.id('medicine'), purchasePriceVisible: true });
      expect(restricted).toMatchObject({
        id: visible.id,
        purchasePriceVisible: false,
        purchasePrice: null,
      });
      expect(visible.provenance.map((row) => row.field)).toContain('purchasePriceMinor');
      expect(restricted.provenance.map((row) => row.field)).not.toContain('purchasePriceMinor');
    }));

  it('does not apply reorder levels from a request by an editor assigned only to a sibling branch', () =>
    isolated(async (tx, f) => {
      const before = await state(tx, f);
      const request = await as(tx, f.sibling, calls(f).createStagedMedicines);
      expect(request).toMatchObject({
        changes: { json: { reorderBranchId: null, reorderBranch: null } },
      });
      expect((await state(tx, f)).pharmacy_safety_stocks).toEqual(before.pharmacy_safety_stocks);
    }));

  const reviewedEdits = ['proposeCatalogueEdit', 'setRetailDetails'] as const;
  const replayGaps = [
    'addAlias',
    'addBarcode',
    'createIngredient',
    'createMedicine',
    'createPackLevel',
    'recordPrintedMrp',
    'revisePackLevel',
    'setPackBarcode',
    'setPackPrice',
    'recordReviewDecision',
    'supersedePublication',
  ] as const;

  it.each([...reviewedEdits, ...replayGaps])('%s accepts the first authorized submission', (name) =>
    isolated(async (tx, f) => {
      const before = await state(tx, f);
      await as<unknown>(tx, f.reviewer, calls(f)[name]);
      expect(await state(tx, f)).not.toEqual(before);
    })
  );

  it.each(reviewedEdits)('%s returns the existing pending edit for an identical retry', (name) =>
    isolated(async (tx, f) => {
      const run = calls(f)[name];
      const before = await state(tx, f);
      const first = await as(tx, f.reviewer, run);
      const after = await state(tx, f);
      expect(after).not.toEqual(before);
      expect(await as(tx, f.reviewer, run)).toMatchObject({ id: first.id, status: 'PENDING' });
      expect(await state(tx, f)).toEqual(after);
    })
  );

  // Identical accepted submissions create another pending edit, medicine, decision or reversal.
  it.fails.each(replayGaps)('%s changes the database once for two identical submissions', (name) =>
    isolated(async (tx, f) => {
      const run = calls(f)[name];
      const before = await state(tx, f);
      await as<unknown>(tx, f.reviewer, run);
      const after = await state(tx, f);
      expect(after).not.toEqual(before);
      await outcome(as<unknown>(tx, f.reviewer, run));
      expect(await state(tx, f)).toEqual(after);
    })
  );

  it.each([
    'decideCatalogueEdit',
    'decideReferenceConnectorProposal',
    'dismissDrapPriceAlert',
    'ingestPriceNotices',
  ] as const)('%s applies the same decision or notice once', (name) =>
    isolated(async (tx, f) => {
      const run = calls(f)[name];
      const before = await state(tx, f);
      await as<unknown>(tx, f.reviewer, run);
      const after = await state(tx, f);
      expect(after).not.toEqual(before);
      const retry = await outcome(as<unknown>(tx, f.reviewer, run));
      expect(retry).not.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
      expect(await state(tx, f)).toEqual(after);
    })
  );

  it('shows the seeded review, price and reference rows only to the business that owns them', () =>
    isolated(async (tx, f) => {
      await as(tx, f.reviewer, async (api) => {
        expect(await calls(f).catalogueEdits(api)).toEqual(
          expect.arrayContaining([expect.objectContaining({ id: f.id('edit') })])
        );
        expect((await calls(f).priceNotices(api)).rows).not.toHaveLength(0);
        expect(await calls(f).drapPriceAlerts(api)).toEqual(
          expect.arrayContaining([expect.objectContaining({ id: f.id('alert') })])
        );
        expect(await calls(f).referenceConnectorProposals(api)).toEqual(
          expect.arrayContaining([expect.objectContaining({ id: f.id('drapReference') })])
        );
        expect((await calls(f).drapReferenceSearch(api)).matches).toEqual(
          expect.arrayContaining([expect.objectContaining({ referenceId: f.id('drapReference') })])
        );
        expect(await calls(f).referenceCandidates(api)).toEqual(
          expect.arrayContaining([expect.objectContaining({ id: f.id('candidate') })])
        );
      });
      await as(tx, f.outsider, async (api) => {
        expect(await calls(f).catalogueEdits(api)).toEqual([]);
        expect((await calls(f).priceNotices(api)).rows).toEqual([]);
        expect(await calls(f).drapPriceAlerts(api)).toEqual([]);
        expect(await calls(f).referenceConnectorProposals(api)).toEqual([]);
        expect((await calls(f).drapReferenceSearch(api)).matches).toEqual([]);
        expect(await calls(f).referenceCandidates(api)).toEqual([]);
      });
    }));

  it('publishes whole-pack-only changes in either direction only after review', () =>
    isolated(async (tx, f) => {
      const medicineId = f.id('medicine');
      const published = () => as(tx, f.editor, calls(f).get);
      expect(await published()).toMatchObject({ id: medicineId, wholePackOnly: false });
      for (const wholePackOnly of [true, false]) {
        const edit = await as(tx, f.editor, (api) =>
          api.proposeCatalogueEdit({ medicineId, changes: { wholePackOnly } })
        );
        const retried = await as(tx, f.editor, (api) =>
          api.proposeCatalogueEdit({ medicineId, changes: { wholePackOnly } })
        );
        expect(retried.id).toBe(edit.id);
        const queue = await as(tx, f.reviewer, calls(f).catalogueEdits);
        expect(queue.find((row) => row.id === edit.id)).toMatchObject({
          medicineId,
          status: 'PENDING',
          ownEdit: false,
          stale: false,
          changes: { wholePackOnly },
        });
        expect(await published()).toMatchObject({ wholePackOnly: !wholePackOnly });
        const decision = await as(tx, f.reviewer, (api) =>
          api.decideCatalogueEdit({ editId: edit.id, decision: 'APPROVE' })
        );
        expect(decision).toMatchObject({ id: edit.id, status: 'APPROVED' });
        expect(await published()).toMatchObject({ id: medicineId, wholePackOnly });
      }
    }));

  it('does not create a duplicate draft when the same registration is saved twice', () =>
    isolated(async (tx, f) => {
      await as(tx, f.editor, calls(f).addMedicineDraft);
      const after = await state(tx, f);
      await expect(as(tx, f.editor, calls(f).addMedicineDraft)).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      expect(await state(tx, f)).toEqual(after);
    }));

  it('repeating identical connector configuration keeps the same settings and row', () =>
    isolated(async (tx, f) => {
      const first = await as(tx, f.editor, calls(f).configureReferenceConnector);
      expect(await as(tx, f.editor, calls(f).configureReferenceConnector)).toMatchObject({
        id: first.id,
        label: first.label,
        enabled: first.enabled,
        schedule: first.schedule,
      });
      const rows = await as(tx, f.editor, calls(f).referenceConnectorState);
      expect(rows.filter((row) => row.key === 'manual-file').map((row) => row.id)).toEqual([
        first.id,
      ]);
    }));

  it('publishes reviewed assertions once even if the request is repeated', () =>
    isolated(async (tx, f) => {
      const review = await as(tx, f.reviewer, (api) =>
        api.recordReviewDecision({
          action: 'ACCEPT',
          duplicateKey: f.id('reviewKey'),
          medicineIds: [f.id('medicine')],
          payload: { assertionIds: ['assertion', 'formAssertion', 'packAssertion'].map(f.id) },
        })
      );
      const assertionIds = await as(tx, f.reviewer, async (_, db) =>
        (
          await db.medicineProvenance.findMany({
            where: { medicineId: f.id('medicine'), status: 'ACCEPTED' },
          })
        ).map((row) => row.id)
      );
      expect(review.action).toBe('ACCEPT');
      expect(assertionIds).toHaveLength(3);
      const run = (api: Api) => api.publishAssertions({ assertionIds });
      await expect(as(tx, f.reviewer, run)).resolves.toMatchObject({ status: 'PUBLISHED' });
      const after = await state(tx, f);
      await expect(as(tx, f.reviewer, run)).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(await state(tx, f)).toEqual(after);
    }));
});
