// @vitest-environment node
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { TRPCContext } from '@/server/trpc';
import { assertDisposableRlsDatabase } from './disposable-rls-database';

const runtimeUrl = process.env.TEST_DATABASE_URL ?? '';
const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL ?? '';
const suite = runtimeUrl && ownerUrl ? describe : describe.skip;
if (runtimeUrl && ownerUrl) process.env.DATABASE_URL = runtimeUrl;
vi.mock('@/server/audit', async () => {
  const actual = await vi.importActual<typeof import('@/server/audit')>('@/server/audit');
  return { ...actual, recordTrpcAudit: vi.fn() };
});

const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
const id = (label: string) => `lci_${label}_${suffix}`;
const org = id('org');
const editorId = id('editor');
const reviewerId = id('reviewer');
const branchId = id('branch');
const twinFive = id('med_twin_5');
const twinTen = id('med_twin_10');
const TWIN = 'Synthetic Twin Tablet';

suite('legacy NARCOTICS identity and controlled flags on PostgreSQL', () => {
  let owner: pg.Client;
  /** One runtime-role tenant transaction, opened the way the application opens it. */
  const tenant = async <T>(run: (tx: ScopedDb) => Promise<T>, userId = reviewerId) => {
    const { withTenantDb } = await import('@/lib/tenancy/scoped-db');
    return withTenantDb(org, run, { userId, maxWait: 60_000, timeout: 60_000 });
  };
  const controlled = async (medicineId: string) =>
    (
      await tenant((tx) =>
        tx.medicine.findFirstOrThrow({ where: { id: medicineId }, select: { controlled: true } })
      )
    ).controlled;
  const context = (userId: string) =>
    ({
      db: undefined as unknown,
      entitlements: {
        organizationId: org,
        enabledModules: ['pharmacy-core'],
        activeSeats: 2,
        seatLimit: 10,
        modules: [],
        limits: {},
      },
      session: {
        expires: 'later',
        user: { id: userId, organizationId: org, role: 'ADMIN', status: 'ACTIVE' },
      },
      organization: null,
      support: null,
      requestMeta: { ip: null, userAgent: null },
      audit: { detail: {} },
    }) as unknown as TRPCContext;
  const caller = async (userId: string) => {
    const { createTenantDb } = await import('@/lib/tenancy/scoped-db');
    const ctx = context(userId);
    (ctx as { db: unknown }).db = createTenantDb(org, userId);
    return ctx;
  };
  const stageFile = async (fileName: string, lines: string[]) => {
    const { pharmacyStagedReviewRouter } = await import('@/server/routers/pharmacy-staged-review');
    const staging = pharmacyStagedReviewRouter.createCaller(
      await caller(editorId)
    ).pharmacyMedicine;
    const upload = {
      fileName,
      content: Buffer.from(lines.join('\n') + '\n').toString('base64'),
      branchId,
    };
    const read = await staging.stagingUpload(upload);
    const mapping = read.mapping as { product: number; quantity?: number };
    return staging.stageBatch({
      ...upload,
      ...(mapping.quantity === undefined ? {} : { quantityUnit: 'PACKS' as const }),
      mapping,
    });
  };
  /** A staged-creation request row: the link's required parent. */
  const creationEdit = async (label: string) => {
    const editId = id(label);
    await owner.query(
      `INSERT INTO pharmacy_catalogue_edits
        (id, "organizationId", "medicineId", "editorId", changes, "expectedUpdatedAt", operation)
       VALUES ($1, $2, NULL, $3, '{}'::jsonb, now(), 'createStagedMedicines')`,
      [editId, org, editorId]
    );
    return editId;
  };

  beforeAll(async () => {
    assertDisposableRlsDatabase(ownerUrl);
    assertDisposableRlsDatabase(runtimeUrl);
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    await owner.query(`SELECT set_config('app.is_platform_admin', 'true', false)`);
    await owner.query(`SELECT set_config('app.current_organization_id', $1, false)`, [org]);
    await owner.query(
      `INSERT INTO organizations (id, slug, "legalName", "displayName", status, "updatedAt", "requireApprovalAuthenticator")
       VALUES ($1, $1, 'Legacy identity fixture', 'Legacy identity fixture', 'ACTIVE', now(), false)`,
      [org]
    );
    await owner.query(
      `INSERT INTO organization_departments (id, "organizationId", key, name, "updatedAt")
       VALUES ($1, $2, 'Pharmacy', 'Pharmacy', now())`,
      [id('department'), org]
    );
    await owner.query(
      `INSERT INTO pharmacy_branches (id, "organizationId", code, name, "addressLine", city, "provinceCode", "updatedAt")
       VALUES ($1, $2, 'MAIN', 'Main', 'Fixture street', 'Lahore', 'PB', now())`,
      [branchId, org]
    );
    for (const userId of [editorId, reviewerId])
      await owner.query(
        `INSERT INTO users (id, "organizationId", name, email, department, title, role, "updatedAt")
         VALUES ($1, $2, 'Pharmacist', $3, 'Pharmacy', 'Pharmacist', 'ADMIN', now())`,
        [userId, org, `${userId}@legacy-identity.test`]
      );
    await owner.query(
      `INSERT INTO pharmacy_branch_assignments (id, "organizationId", "branchId", "userId", "updatedAt")
       VALUES ($1, $2, $3, $4, now())`,
      [id('assignment'), org, branchId, reviewerId]
    );
    // The editor works at the branch too: an administrator reaches only assigned branches.
    await owner.query(
      `INSERT INTO pharmacy_branch_assignments (id, "organizationId", "branchId", "userId", "updatedAt")
       VALUES ($1, $2, $3, $4, now())`,
      [id('editor_assignment'), org, branchId, editorId]
    );
    await owner.query(
      `INSERT INTO user_permission_overrides (id, "organizationId", "userId", capability, effect, reason, "updatedAt")
       VALUES ($1, $2, $3, 'pharmacy:catalogue-review', 'ALLOW', 'fixture', now())`,
      [id('review'), org, reviewerId]
    );
    // One product name, two strengths of one ingredient: two catalogue medicines.
    await owner.query(
      `INSERT INTO pharmacy_ingredients (id, "organizationId", name, "updatedAt")
       VALUES ($1, $2, $3, now())`,
      [id('ingredient'), org, `Synthetic twin ingredient ${suffix}`]
    );
    for (const [medicineId, milligrams] of [
      [twinFive, 5],
      [twinTen, 10],
    ] as const) {
      await owner.query(
        `INSERT INTO pharmacy_medicines (id, "organizationId", "productName", "productFamily", "updatedAt")
         VALUES ($1, $2, $3, 'PHARMACEUTICAL', now())`,
        [medicineId, org, TWIN]
      );
      await owner.query(
        `INSERT INTO pharmacy_medicine_strength_components
          (id, "organizationId", "medicineId", "ingredientId", value, unit)
         VALUES ($1, $2, $3, $4, $5, 'mg')`,
        [id(`strength_${milligrams}`), org, medicineId, id('ingredient'), milligrams]
      );
    }
  });

  afterAll(async () => {
    await owner?.end();
  });

  it('runs as a restricted role', async () => {
    const [role] = await tenant(
      (tx) =>
        tx.$queryRaw<{ rolsuper: boolean; rolbypassrls: boolean }[]>`
        SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`
    );
    expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it('prefers registration and strength when the product name is shared', async () => {
    await owner.query(
      'UPDATE pharmacy_medicines SET "drapRegistrationNumber" = $1 WHERE id = ANY($2)',
      ['fixture-reg', [twinFive, twinTen]]
    );
    const staged = await stageFile('identity.csv', [
      'Name,Registration No,Strength,classname',
      TWIN + ',FIXTURE-REG,10 mg,NARCOTICS',
    ]);
    expect(staged.controlledMedicinesFlagged).toBe(1);
    expect(await controlled(twinFive)).toBe(false);
    expect(await controlled(twinTen)).toBe(true);
  });

  it('flags and reports every ambiguous medicine, and respects the row link on replay', async () => {
    const { applyLegacyControlledToMedicines, hasStagedLegacyControlledRow } =
      await import('@/lib/pharmacy/migration/legacy-controlled');
    const lines = ['Name,classname', TWIN + ',NARCOTICS'];
    const staged = await stageFile('twins.csv', lines);
    expect(staged.controlledReviewMessage).toBe(`2 medicines flagged for review: ${TWIN}, ${TWIN}`);
    expect(await controlled(twinFive)).toBe(true);
    expect(await controlled(twinTen)).toBe(true);

    // Isolate the linked-row case from the flags set above.
    await owner.query('UPDATE pharmacy_medicines SET controlled = false WHERE id = ANY($1)', [
      [twinFive, twinTen],
    ]);
    const batch = staged.batchId;
    const {
      rows: [row],
    } = await owner.query(
      'SELECT id, "sourceKey" FROM pharmacy_migration_rows WHERE "batchId" = $1',
      [batch]
    );
    await owner.query(
      `INSERT INTO pharmacy_staged_medicine_links
        (id, "organizationId", "sourceKey", "batchId", "rowId", "editId", "medicineId", outcome, "createdById")
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'MATCHED', $8)`,
      [
        id('link_twin'),
        org,
        row.sourceKey,
        batch,
        row.id,
        await creationEdit('edit_twin'),
        twinTen,
        editorId,
      ]
    );
    expect(await tenant((tx) => hasStagedLegacyControlledRow(tx, org, TWIN, twinFive))).toBe(false);
    expect(await tenant((tx) => hasStagedLegacyControlledRow(tx, org, TWIN, twinTen))).toBe(true);
    const flagged = await tenant((tx) =>
      applyLegacyControlledToMedicines(tx, org, [
        { id: twinFive, productName: TWIN, controlled: false },
        { id: twinTen, productName: TWIN, controlled: false },
      ])
    );
    expect(flagged).toEqual([twinTen]);
    expect(await controlled(twinTen)).toBe(true);
    expect(await controlled(twinFive)).toBe(false);
    // Staging the same name again still does not reach the other strength.
    const again = await stageFile('twins.csv', lines);
    expect(again.controlledMedicinesFlagged).toBe(0);
    expect(again.controlledReviewMessage).toBeNull();
    expect(await controlled(twinFive)).toBe(false);
  });

  const confirmReference = async (
    label: string,
    productName: string,
    target: string | null,
    identity?: { strength: string; drapRegistrationNumber: string }
  ) => {
    const { pharmacyMedicineRouter } = await import('@/server/routers/pharmacy-medicine');
    const { MANUAL_FILE_RIGHTS } = await import('@/lib/pharmacy/reference-connectors');
    const connector = id('connector');
    const run = id('run_' + label);
    const proposal = id('proposal_' + label);
    await owner.query(
      `INSERT INTO pharmacy_reference_connectors (id, "organizationId", key, label, schedule, "createdBy", "updatedAt")
       VALUES ($1, $2, 'manual-file', 'Fixture file', '{}', $3, now()) ON CONFLICT DO NOTHING`,
      [connector, org, editorId]
    );
    await owner.query(
      `INSERT INTO pharmacy_reference_connector_runs
        (id, "organizationId", "connectorId", "inputDigest", "batchId", "fileName", "triggerKind", "triggeredBy")
       VALUES ($1, $2, $3, $1, 'batch', 'reference.csv', 'MANUAL', $4)`,
      [run, org, connector, editorId]
    );

    await owner.query(
      `INSERT INTO pharmacy_reference_connector_proposals
        (id, "organizationId", "runId", "connectorId", "inputDigest", "rowSourceKey", "targetMedicineId", payload)
       VALUES ($1, $2, $3, $4, $3, 'row-1', $5, $6::jsonb)`,
      [
        proposal,
        org,
        run,
        connector,
        target,
        {
          values: { productName, controlled: 'false', ...identity },
          source: {
            connectorId: 'manual-file',
            label: 'Manual CSV / Excel',
            fileName: 'reference.csv',
            batchId: 'batch',
            rowSourceKey: 'row-1',
            rights: MANUAL_FILE_RIGHTS,
          },
        },
      ]
    );
    const reviewer = pharmacyMedicineRouter.createCaller(await caller(reviewerId));
    return reviewer.decideReferenceConnectorProposal({ proposalId: proposal, decision: 'CONFIRM' });
  };

  it('flags a second same-name medicine created later through reference confirmation', async () => {
    const name = 'Synthetic Reference Twin';
    await tenant((tx) =>
      tx.medicine.create({ data: { productName: name, productFamily: 'PHARMACEUTICAL' } })
    );
    await stageFile('reference-twin.csv', ['Name,classname', name + ',NARCOTICS']);
    const confirmed = await confirmReference('new', name, null);
    const medicine = await tenant((tx) =>
      tx.pharmacyReferenceConnectorProposal.findFirstOrThrow({ where: { id: confirmed.id } })
    );
    expect(await controlled(medicine.targetMedicineId!)).toBe(true);
  });

  it('uses the strength asserted by a reference import to match a differently named staged row', async () => {
    await stageFile('new-registration.csv', [
      'Name,Registration No,Strength,classname',
      'Legacy label,fixture-new,7mg,NARCOTICS',
    ]);
    const confirmed = await confirmReference('registered', 'Synthetic Reference Seven', null, {
      drapRegistrationNumber: 'fixture-new',
      strength: '7 mg',
    });
    const medicine = await tenant((tx) =>
      tx.pharmacyReferenceConnectorProposal.findFirstOrThrow({ where: { id: confirmed.id } })
    );
    expect(await controlled(medicine.targetMedicineId!)).toBe(true);
  });

  it('a confirmed manual-file row stating "not controlled" never lowers the flag', async () => {
    expect(await controlled(twinTen)).toBe(true);
    await confirmReference('rename', `${TWIN} 10mg`, twinTen);
    const after = await tenant((tx) =>
      tx.medicine.findFirstOrThrow({
        where: { id: twinTen },
        select: { controlled: true, productName: true },
      })
    );
    // The rest of the row is applied; the flag is not lowered.
    expect(after).toEqual({ controlled: true, productName: `${TWIN} 10mg` });
    // The row's "not controlled" is not recorded as accepted.
    const accepted = await tenant((tx) =>
      tx.medicineProvenance.findMany({
        where: { medicineId: twinTen, field: 'controlled' },
        select: { assertedValue: true },
      })
    );
    expect(accepted).toEqual([]);
    expect(await controlled(twinFive)).toBe(false);
  });

  it('preserves both controlled flags when same-name medicines have no staged evidence', async () => {
    const productName = 'Synthetic Controlled Twin';
    const twins = await tenant(async (tx) => {
      const data = { productName, productFamily: 'PHARMACEUTICAL' as const, controlled: true };
      return [await tx.medicine.create({ data }), await tx.medicine.create({ data })];
    });
    for (const medicine of twins) {
      await confirmReference(medicine.id, productName, medicine.id);
      expect(await controlled(medicine.id)).toBe(true);
      expect(
        await tenant((tx) =>
          tx.medicineProvenance.count({ where: { medicineId: medicine.id, field: 'controlled' } })
        )
      ).toBe(0);
    }
  });

  it('a file staged while an approved creation step runs still flags the medicine it creates', async () => {
    const { createStagedMedicinesChunk } = await import('@/lib/pharmacy/migration/staged-creation');
    const product = 'Synthetic Racer 10mg';
    const header = 'Name,aliasname,PackUnits,saleprice,purprice,classname';
    // The product file to create from: an ordinary class.
    const products = await stageFile('racer-products.csv', [
      header,
      `${product},RC-1,10,250.00,200.00,TABLETS`,
    ]);
    const editId = await creationEdit('edit_racer');
    // The creation step runs and holds its transaction open.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let createdStep!: Promise<{ medicineIds: string[] }>;
    const creating = new Promise<void>((started) => {
      createdStep = tenant(async (tx) => {
        const step = await createStagedMedicinesChunk(
          tx,
          { organizationId: org, actorId: reviewerId },
          { editId, editorId, reviewerId, batchId: products.batchId }
        );
        started();
        await gate;
        return step;
      });
    });
    await creating;
    // Meanwhile another file classes the same product NARCOTICS.
    let stagedDone = false;
    const staging = stageFile('racer-classes.csv', [
      header,
      `${product},RC-1,10,250.00,200.00,NARCOTICS`,
    ]).finally(() => {
      stagedDone = true;
    });
    const hasCreationWaiter = async (organizationId: string) => {
      const { rows } = await owner.query<{ waiting: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM pg_locks, (SELECT hashtextextended($1, 0) AS key) creation
            WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1
              AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
              AND classid = ((creation.key >> 32) & 4294967295)::oid
              AND objid = (creation.key & 4294967295)::oid
         ) AS waiting`,
        [`pharmacy-staged-medicine-create:${organizationId}`]
      );
      return rows[0]!.waiting;
    };
    let waiting = false;
    let otherWaiting = false;
    try {
      for (let tries = 0; tries < 200 && !stagedDone; tries += 1) {
        waiting = await hasCreationWaiter(org);
        if (waiting) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      // A real waiter exists in this database, but only for our organization.
      otherWaiting = await hasCreationWaiter(id('other_org'));
    } finally {
      release();
    }
    const step = await createdStep;
    const staged = await staging;
    expect(waiting).toBe(true);
    expect(otherWaiting).toBe(false);
    expect(step.medicineIds).toHaveLength(1);
    const [created] = step.medicineIds;
    expect(staged.controlledFromClass).toBe(1);
    expect(staged.controlledMedicinesFlagged).toBe(1);
    expect(await controlled(created!)).toBe(true);
  });
});
