// @vitest-environment node
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import {
  assertReviewBranch,
  listStagedMedicines,
  reviewListInput,
  stagedMedicineDetail,
} from './staged-review-read';

const runtimeUrl = process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL;
const describeIfDatabase = runtimeUrl && ownerUrl ? describe : describe.skip;
const suffix = randomBytes(6).toString('hex');
const orgA = `org_pack2_a_${suffix}`;
const orgB = `org_pack2_b_${suffix}`;
const orgs = [orgA, orgB] as const;
const branchId = (org: string, code: string) => `${org}_${code}`;
const rowId = (batchId: string, label: string) => `${batchId}_${label}`;
const hash = 'a'.repeat(64);
const profiledAt = new Date('2026-11-20T00:00:00.000Z');
const actorId = (org: string) => `${org}_reviewer`;
const sourceKey = (number: number) => `sha256:${hash}:row:${number}`;
let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;

function inOrg<T>(org: string, run: (db: ScopedDb) => Promise<T>) {
  return withTenantDb(org, run, { skipDrain: true });
}

async function seedWorkspace(org: string) {
  return inOrg(org, async (db) => {
    for (const code of ['first', 'second', 'inactive']) {
      await db.pharmacyBranch.create({
        data: {
          id: branchId(org, code),
          code,
          name: code,
          addressLine: 'Synthetic address',
          city: 'Fixture city',
          provinceCode: 'PB',
          active: code !== 'inactive',
        },
      });
    }
    const source = await db.pharmacyMigrationSource.create({
      data: {
        kind: 'EXCEL_CSV',
        fileName: 'synthetic.csv',
        byteSize: BigInt(42),
        contentHash: hash,
      },
    });
    const secondSource = await db.pharmacyMigrationSource.create({
      data: {
        kind: 'EXCEL_CSV',
        fileName: 'other.csv',
        byteSize: BigInt(12),
        contentHash: 'b'.repeat(64),
      },
    });
    const batchData = {
      label: 'Synthetic review',
      status: 'PROFILED',
      profiledAt,
      profilerVersion: 'manual-columns/test',
      quantityUnit: 'UNITS',
      quantityColumn: 'Qty',
    } as const;
    const batch = await db.pharmacyMigrationBatch.create({
      data: { ...batchData, sourceId: source.id },
    });
    const secondBatch = await db.pharmacyMigrationBatch.create({
      data: { ...batchData, sourceId: secondSource.id },
    });
    const items = [
      {
        label: 'z-tie',
        number: 2,
        productName: 'Synthetic Alpha',
        quantityCanonical: BigInt(0),
        raw: { saleprice: '001.20', Qty: '0' },
      },
      {
        label: 'a-tie',
        number: 2,
        productName: 'Synthetic Beta',
        quantityCanonical: BigInt(-2),
        raw: { aliasname: 'Legacy Alias', Qty: '-2' },
      },
      {
        label: 'flag',
        number: 3,
        productName: 'Synthetic Gamma',
        quantityCanonical: BigInt('9007199254740993'),
        raw: { Name: 'Old Display', __review_flags: 'NORMALIZED_NAME_COLLISION_NO_MERGE' },
      },
    ];
    await db.pharmacyMigrationRow.createMany({
      data: [
        ...items.map((item) => ({
          id: rowId(batch.id, item.label),
          batchId: batch.id,
          sourceKey:
            item.label === 'a-tie' ? 'synthetic-duplicate-row-number' : sourceKey(item.number),
          rowNumber: item.number,
          targetModelKey: 'med.product',
          rawPayload: { ...item.raw, __source_sha256: hash, __source_row: String(item.number) },
          productName: item.productName,
          quantityCanonical: item.quantityCanonical,
          expiryDate: new Date('2028-02-29T00:00:00.000Z'),
        })),
        ...Array.from({ length: 23 }, (_, i) => ({
          id: rowId(batch.id, `tail-${i}`),
          batchId: batch.id,
          sourceKey: sourceKey(i + 4),
          rowNumber: i + 4,
          targetModelKey: 'med.product',
          rawPayload: {},
          productName: `Synthetic tail ${i}`,
        })),
        {
          id: rowId(batch.id, 'party'),
          batchId: batch.id,
          sourceKey: 'party',
          rowNumber: 1,
          targetModelKey: 'med.supplier',
          rawPayload: {},
        },
        {
          id: rowId(secondBatch.id, 'other'),
          batchId: secondBatch.id,
          sourceKey: 'other',
          rowNumber: 1,
          targetModelKey: 'med.product',
          rawPayload: {},
          productName: 'Synthetic Alpha',
        },
      ],
    });
    await db.pharmacyMigrationException.createMany({
      data: (
        [
          { batchId: batch.id, rowId: rowId(batch.id, 'a-tie'), bucket: 'MISSING_BATCH' },
          { batchId: batch.id, rowId: rowId(batch.id, 'a-tie'), bucket: 'DUPLICATE_PRODUCT' },
          { batchId: batch.id, rowId: rowId(batch.id, 'z-tie'), bucket: 'MISSING_MRP' },
          { batchId: secondBatch.id, rowId: rowId(secondBatch.id, 'other'), bucket: 'MISSING_MRP' },
        ] as const
      ).map(
        (entry) => ({ ...entry, severity: 'BLOCKING', detail: 'Synthetic exception' }) as const
      ),
    });
    await db.pharmacyMigrationException.create({
      data: {
        batchId: batch.id,
        rowId: rowId(batch.id, 'flag'),
        bucket: 'MISSING_EXPIRY',
        severity: 'BLOCKING',
        detail: 'Synthetic signed-off exception',
        status: 'SIGNED_OFF',
        signedOffByUserId: actorId(org),
        signedOffAt: profiledAt,
      },
    });
    if (org === orgA) {
      const edit = await db.pharmacyCatalogueEdit.create({
        data: {
          editorId: actorId(org),
          operation: 'createStagedMedicines',
          expectedUpdatedAt: profiledAt,
          changes: {},
        },
      });
      await db.pharmacyCatalogueEdit.update({
        where: { id: edit.id },
        data: {
          status: 'APPROVED',
          reviewerId: `${actorId(org)}_approver`,
          reviewedAt: profiledAt,
        },
      });
      await db.pharmacyStagedMedicineLink.create({
        data: {
          sourceKey: 'synthetic-duplicate-row-number',
          batchId: batch.id,
          rowId: rowId(batch.id, 'a-tie'),
          editId: edit.id,
          createdById: actorId(org),
          outcome: 'NOT_CREATED',
          notCreatedReason: 'Synthetic catalogue refusal',
        },
      });
    }
    return {
      branchId: branchId(org, 'first'),
      sourceId: source.id,
      batchId: batch.id,
      secondSourceId: secondSource.id,
      secondBatchId: secondBatch.id,
    };
  });
}

let a: Awaited<ReturnType<typeof seedWorkspace>>;
let b: Awaited<ReturnType<typeof seedWorkspace>>;

describeIfDatabase('staged review on restricted PostgreSQL', () => {
  beforeAll(async () => {
    for (const raw of [runtimeUrl!, ownerUrl!]) {
      const url = new URL(raw);
      expect(['postgres:', 'postgresql:']).toContain(url.protocol);
      expect(['127.0.0.1', 'localhost', '[::1]']).toContain(url.hostname);
      expect(decodeURIComponent(url.pathname.slice(1))).toMatch(
        /(^|[_-])(test|e2e|tmp|disposable)([_-]|$)/
      );
      expect(url.search).toBe('');
    }
    const runtime = new URL(runtimeUrl!);
    const ownerTarget = new URL(ownerUrl!);
    expect(runtime.host + runtime.pathname).toBe(ownerTarget.host + ownerTarget.pathname);
    expect(runtime.username).not.toBe(ownerTarget.username);
    process.env.DATABASE_URL = runtimeUrl;
    const scope = await import('@/lib/tenancy/scoped-db');
    withTenantDb = scope.withTenantDb;
    await assertRlsEnforcingRole(scope.withPlatformDb);

    const owner = new Client({ connectionString: ownerUrl });
    await owner.connect();
    try {
      await owner.query('BEGIN');
      await owner.query("SET LOCAL app.is_platform_admin = 'true'");
      for (const org of orgs) {
        await owner.query(
          `INSERT INTO organizations
             ("id", "slug", "legalName", "displayName", "status", "deploymentMode", "createdAt", "updatedAt")
           VALUES ($1, $2, 'Synthetic review', 'Synthetic review', 'ACTIVE', 'SHARED', NOW(), NOW())`,
          [org, org.replaceAll('_', '-')]
        );
        await owner.query(
          `INSERT INTO organization_departments
             ("id", "organizationId", "key", "name", "sortOrder", "updatedAt")
           VALUES ($1, $2, 'LEADERSHIP', 'Leadership', 0, NOW())`,
          [`${org}_leadership`, org]
        );
        await owner.query(
          `INSERT INTO users
             ("id", "organizationId", "name", "email", "role", "department", "title",
              "startDate", "status", "createdAt", "updatedAt")
           VALUES ($1, $2, 'Synthetic reviewer', $3, 'ADMIN', 'LEADERSHIP', 'Reviewer',
             NOW(), 'ACTIVE', NOW(), NOW()),
             ($4, $2, 'Synthetic approver', $5, 'ADMIN', 'LEADERSHIP', 'Approver',
             NOW(), 'ACTIVE', NOW(), NOW())`,
          [
            actorId(org),
            org,
            `${actorId(org)}@example.test`,
            `${actorId(org)}_approver`,
            `${actorId(org)}_approver@example.test`,
          ]
        );
      }
      await owner.query('COMMIT');
    } finally {
      await owner.end();
    }
    // Source and row evidence is append-only. As in the workbench suite, fixtures
    // stay in the disposable database under per-run IDs.
    [a, b] = await Promise.all(orgs.map(seedWorkspace));
  }, 30_000);

  function list(
    org: string,
    scope: Pick<typeof a, 'branchId' | 'sourceId' | 'batchId'>,
    filters = {}
  ) {
    const { branchId, sourceId, batchId } = scope;
    return inOrg(org, (db) =>
      listStagedMedicines(
        db,
        org,
        reviewListInput.parse({ branchId, sourceId, batchId, ...filters })
      )
    );
  }

  it('paginates by row number then ID, excludes non-products, and validates either active workspace branch', async () => {
    const first = await list(orgA, a);
    const second = await list(orgA, { ...a, branchId: branchId(orgA, 'second') }, { page: 2 });
    expect(first).toMatchObject({ total: 26, candidateCount: 26, page: 1, pageSize: 25 });
    expect(first.rows).toHaveLength(25);
    expect(first.rows.slice(0, 3).map((row) => row.id)).toEqual([
      rowId(a.batchId, 'a-tie'),
      rowId(a.batchId, 'z-tie'),
      rowId(a.batchId, 'flag'),
    ]);
    expect(second.rows.map((row) => row.id)).toEqual([rowId(a.batchId, 'tail-22')]);
    expect((await list(orgA, a, { page: 10000 })).rows).toEqual([]);
    expect(first.exceptions).toEqual(
      expect.arrayContaining([
        { bucket: 'MISSING_BATCH', count: 1, workflow: 'Opening stock' },
        { bucket: 'DUPLICATE_PRODUCT', count: 1, workflow: 'Identity review' },
        { bucket: 'MISSING_MRP', count: 1, workflow: 'Verified price' },
      ])
    );
    expect(first.exceptions).toHaveLength(3);
  });

  it.each([
    [{ query: 'sYntHetIc aLphA' }, ['z-tie']],
    [{ query: 'LEGACY Alias' }, []],
    [{ query: 'Legacy Alias' }, ['a-tie']],
    [{ query: 'old display' }, ['flag']],
    [{ query: 'DUPLICATE-ROW-NUMBER' }, ['a-tie']],
    [{ filter: 'stock' }, ['a-tie']],
    [{ filter: 'price' }, ['z-tie']],
    [{ filter: 'collision' }, ['a-tie', 'flag']],
    [{ filter: 'collision', query: 'Old Display' }, ['flag']],
    [{ filter: 'not-created' }, ['a-tie']],
    [{ filter: 'codes-not-added' }, []],
  ])('applies %j without changing the candidate count', async (filters, labels) => {
    const result = await list(orgA, a, filters);
    expect(result.candidateCount).toBe(26);
    expect(result.total).toBe(labels.length);
    expect(result.rows.map((row) => row.id)).toEqual(
      labels.map((label) => rowId(a.batchId, label))
    );
  });

  it('returns exact source reference, expiry and signed bigint quantity without verification', async () => {
    const detail = (label: string) =>
      inOrg(orgA, (db) => stagedMedicineDetail(db, orgA, { ...a, rowId: rowId(a.batchId, label) }));
    await expect(detail('z-tie')).resolves.toMatchObject({
      sourceKey: sourceKey(2),
      lineage: 'Source lineage matches',
      expiryLabel: '2028-02-29',
      canonicalQuantity: '0',
      references: { saleprice: '001.20' },
      catalogueMedicine: null,
      sellable: false,
      verified: false,
    });
    await expect(detail('a-tie')).resolves.toMatchObject({
      canonicalQuantity: '-2',
      catalogueMedicine: {
        outcome: 'NOT_CREATED',
        notCreatedReason: 'Synthetic catalogue refusal',
      },
    });
    await expect(detail('flag')).resolves.toMatchObject({ canonicalQuantity: '9007199254740993' });
  });

  it('shows a refusal reason only in the workspace that recorded the link', async () => {
    const aRows = await list(orgA, a, { filter: 'not-created' });
    expect(aRows.rows).toMatchObject([
      { id: rowId(a.batchId, 'a-tie'), notCreatedReason: 'Synthetic catalogue refusal' },
    ]);
    expect((await list(orgB, b, { filter: 'not-created' })).rows).toEqual([]);
    const foreign = await inOrg(orgB, (db) =>
      stagedMedicineDetail(db, orgB, {
        ...b,
        rowId: rowId(b.batchId, 'a-tie'),
      })
    );
    expect(foreign.catalogueMedicine).toBeNull();
  });

  it('refuses inactive, unknown and foreign branches', async () => {
    for (const id of [branchId(orgA, 'inactive'), branchId(orgA, 'missing'), b.branchId]) {
      await expect(inOrg(orgA, (db) => assertReviewBranch(db, orgA, id))).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Choose an active branch in this workspace.',
      });
    }
  });

  it('refuses mismatched sources and batches, including a real batch in another business', async () => {
    const refused = { code: 'NOT_FOUND', message: 'Source and batch not found in this workspace.' };
    await expect(list(orgA, { ...a, sourceId: a.secondSourceId })).rejects.toMatchObject(refused);
    await expect(list(orgA, { ...b, branchId: a.branchId })).rejects.toMatchObject(refused);
    await expect(list(orgA, { ...a, batchId: 'missing' })).rejects.toMatchObject(refused);
    await expect(list(orgB, b, { query: 'Synthetic Alpha' })).resolves.toMatchObject({ total: 1 });
  });

  it('refuses a missing, non-product, wrong-batch or foreign candidate', async () => {
    for (const id of [
      rowId(a.batchId, 'missing'),
      rowId(a.batchId, 'party'),
      rowId(a.secondBatchId, 'other'),
      rowId(b.batchId, 'z-tie'),
    ]) {
      await expect(
        inOrg(orgA, (db) => stagedMedicineDetail(db, orgA, { ...a, rowId: id }))
      ).rejects.toMatchObject({
        code: 'NOT_FOUND',
        message: 'Candidate not found in this batch.',
      });
    }
  });
});
