// @vitest-environment node
/**
 * The legacy NARCOTICS class flags the medicine its row names, never every medicine that shares
 * the product name, and an import never lowers that flag. Real PostgreSQL, restricted runtime
 * role, forced row-level security. Skipped without the database URLs.
 *
 * - Two products with one name (two strengths): a NARCOTICS row with no staged link flags
 *   neither; a row linked to one of them flags exactly that one (R32.5).
 * - A staged file and an approved creation step running at the same time still flag the new
 *   medicine: both take the same organization lock (R32.4).
 * - A confirmed manual-file row stating "not controlled" leaves the flag set (R15.10, R32.7).
 */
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

suite('legacy NARCOTICS class resolves to one medicine on PostgreSQL', () => {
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

  it('flags only the strength the NARCOTICS row resolves to, never both same-name products', async () => {
    const {
      applyLegacyControlledClass,
      applyLegacyControlledToMedicines,
      hasStagedLegacyControlledRow,
    } = await import('@/lib/pharmacy/migration/legacy-controlled');
    // Staging: the name alone names two medicines, so it resolves to neither.
    const staged = await tenant((tx) =>
      applyLegacyControlledClass(tx, org, [
        { productName: ` ${TWIN.toUpperCase()} `, rawPayload: { classname: 'NARCOTICS' } },
      ])
    );
    expect(staged).toEqual({ controlledRows: 1, medicineIds: [], skippedCorrectedRows: 0 });
    expect(await controlled(twinFive)).toBe(false);
    expect(await controlled(twinTen)).toBe(false);

    // The staged row is linked to the 10mg product: that row resolves to it and to nothing else.
    const source = id('source_twin');
    const batch = id('batch_twin');
    await owner.query(
      `INSERT INTO pharmacy_migration_sources (id, "organizationId", kind, "fileName", "byteSize", "contentHash")
       VALUES ($1, $2, 'EXCEL_CSV', 'twin.csv', 1, md5($1) || md5($1))`,
      [source, org]
    );
    await owner.query(
      `INSERT INTO pharmacy_migration_batches (id, "organizationId", "sourceId", label, "profilerVersion", "updatedAt")
       VALUES ($1, $2, $3, 'twin.csv', 'manual-columns/2', now())`,
      [batch, org, source]
    );
    await owner.query(
      `INSERT INTO pharmacy_migration_rows
        (id, "organizationId", "batchId", "sourceKey", "rowNumber", "rawPayload", "targetModelKey", "productName")
       VALUES ($1, $2, $3, $4, 1, '{"classname": "NARCOTICS"}'::jsonb, 'medicine', $5)`,
      [id('row_twin'), org, batch, id('row_twin_key'), TWIN]
    );
    await owner.query(
      `INSERT INTO pharmacy_staged_medicine_links
        (id, "organizationId", "sourceKey", "batchId", "rowId", "editId", "medicineId", outcome, "createdById")
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'MATCHED', $8)`,
      [
        id('link_twin'),
        org,
        id('row_twin_key'),
        batch,
        id('row_twin'),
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
    const again = await tenant((tx) =>
      applyLegacyControlledClass(tx, org, [
        { productName: TWIN, rawPayload: { classname: 'NARCOTICS' } },
      ])
    );
    expect(again.medicineIds).toEqual([]);
    expect(await controlled(twinFive)).toBe(false);
  });

  it('a confirmed manual-file row stating "not controlled" never lowers the flag', async () => {
    const { pharmacyMedicineRouter } = await import('@/server/routers/pharmacy-medicine');
    const { MANUAL_FILE_RIGHTS } = await import('@/lib/pharmacy/reference-connectors');
    expect(await controlled(twinTen)).toBe(true);
    const connector = id('connector');
    const run = id('run');
    const proposal = id('proposal');
    await owner.query(
      `INSERT INTO pharmacy_reference_connectors (id, "organizationId", key, label, schedule, "createdBy", "updatedAt")
       VALUES ($1, $2, 'manual-file', 'Fixture file', '{}', $3, now())`,
      [connector, org, editorId]
    );
    await owner.query(
      `INSERT INTO pharmacy_reference_connector_runs
        (id, "organizationId", "connectorId", "inputDigest", "batchId", "fileName", "triggerKind", "triggeredBy")
       VALUES ($1, $2, $3, 'digest', 'batch', 'reference.csv', 'MANUAL', $4)`,
      [run, org, connector, editorId]
    );
    // The row also renames the product, so its name no longer matches the staged row's.
    await owner.query(
      `INSERT INTO pharmacy_reference_connector_proposals
        (id, "organizationId", "runId", "connectorId", "inputDigest", "rowSourceKey", "targetMedicineId", payload)
       VALUES ($1, $2, $3, $4, 'digest', 'row-1', $5, $6::jsonb)`,
      [
        proposal,
        org,
        run,
        connector,
        twinTen,
        {
          values: { productName: `${TWIN} 10mg`, controlled: 'false' },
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
    await reviewer.decideReferenceConnectorProposal({ proposalId: proposal, decision: 'CONFIRM' });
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
    // Staging waits for the creation step's lock (or, without it, finishes first).
    for (let tries = 0; tries < 200 && !stagedDone; tries += 1) {
      const { rows } = await owner.query<{ waiting: number }>(
        `SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`
      );
      if (rows[0]!.waiting > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    release();
    const step = await createdStep;
    const staged = await staging;
    expect(step.medicineIds).toHaveLength(1);
    const [created] = step.medicineIds;
    expect(staged.controlledFromClass).toBe(1);
    expect(staged.controlledMedicinesFlagged).toBe(1);
    expect(await controlled(created!)).toBe(true);
  });
});
