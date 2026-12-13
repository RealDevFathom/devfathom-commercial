// @vitest-environment node
/**
 * R29.2 / R29.3 / R29.6 — legal holds and retention classes against PostgreSQL.
 *
 * Runs the real pharmacySafety router through the production tenant database
 * proxy (`createTenantDb`), as the restricted runtime role (NOSUPERUSER,
 * NOBYPASSRLS) under forced row-level security:
 * - a legal hold is recorded only for a record that exists in this tenant and
 *   in the stated record class; a missing id and another tenant's real id are
 *   refused with the same words;
 * - hold events and retention classes get server-generated ids;
 * - a retention class row and its history row are written in one transaction:
 *   a failure in either leaves neither, and a support session is named on it;
 * - a held sale survives the retention purge while held (the purge runs in a
 *   transaction that is always rolled back, so it never deletes anything).
 *
 * Skipped, never silently passed, until both database URLs are set.
 */
import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const runtimeUrl = process.env.PHARMACY_DB_TEST_RUNTIME_URL ?? process.env.TEST_DATABASE_URL ?? '';
const ownerUrl =
  process.env.PHARMACY_DB_TEST_OWNER_URL ?? process.env.PHARMACY_TEST_OWNER_DATABASE_URL ?? '';
const describeIfDatabase = runtimeUrl && ownerUrl ? describe : describe.skip;
if (runtimeUrl && runtimeUrl === ownerUrl)
  throw new Error('Runtime and owner database URLs must differ');
if (runtimeUrl) process.env.DATABASE_URL = runtimeUrl;

vi.mock('server-only', () => ({}));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn(async () => null) }));
vi.mock('@/lib/entitlements', async () => ({
  ...(await vi.importActual<typeof import('@/lib/entitlements')>('@/lib/entitlements')),
  hasModule: () => true,
}));
vi.mock('@/lib/abac', async () => ({
  ...(await vi.importActual<typeof import('@/lib/abac')>('@/lib/abac')),
  can: vi.fn(async (_subject: unknown, action: string) => action === 'pharmacy:safety'),
}));
vi.mock('@/server/audit', async () => ({
  ...(await vi.importActual<typeof import('@/server/audit')>('@/server/audit')),
  // The middleware's per-call row is not what this suite asserts; the
  // retention change's own transactional history row is.
  recordTrpcAudit: vi.fn(),
}));

let createTenantDb: typeof import('@/lib/tenancy/scoped-db').createTenantDb;
let pharmacySafetyRouter: typeof import('./pharmacy-safety').pharmacySafetyRouter;
let purgeExpiredPharmacyRecords: typeof import('@/lib/pharmacy/retention-purge').purgeExpiredPharmacyRecords;

const suffix = randomUUID().replaceAll('-', '').slice(0, 10);
const ORG = `r29_org_${suffix}`;
const OTHER_ORG = `r29_other_${suffix}`;
const USER = `r29_user_${suffix}`;
const OTHER_USER = `r29_otheruser_${suffix}`;
const MY_RECORD = `r29_audit_mine_${suffix}`;
const THEIR_RECORD = `r29_audit_theirs_${suffix}`;
const MISSING_RECORD = `r29_audit_missing_${suffix}`;
const REFUSAL = 'No record of that class with this id exists in this workspace.';
// Real pharmacy records of this tenant, one per held record class.
const BRANCH = `r29_branch_${suffix}`;
const PRESCRIPTION = `r29_rx_${suffix}`;
const REGISTER_ENTRY = `r29_register_${suffix}`;
// Both sales are long past any retention period; only the first is held.
const HELD_SALE = `r29_sale_held_${suffix}`;
const FREE_SALE = `r29_sale_free_${suffix}`;

const owner = new pg.Client({ connectionString: ownerUrl });

function caller(
  organizationId = ORG,
  userId = USER,
  support: { supportSessionId: string; platformUserId: string } | null = null
) {
  return pharmacySafetyRouter.createCaller({
    db: createTenantDb(organizationId, userId),
    entitlements: { organizationId, modules: [] },
    session: {
      expires: 'later',
      user: {
        id: userId,
        name: 'Retention Owner',
        email: `${userId}@example.test`,
        role: 'ADMIN',
        department: 'LEADERSHIP',
        status: 'ACTIVE',
        organizationId,
        ...(support ? { isSupportSession: true, ...support } : {}),
      },
    },
    organization: { id: organizationId },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as never);
}

async function asOwner<T>(organizationId: string, sql: string, params: unknown[]) {
  await owner.query('BEGIN');
  try {
    await owner.query(
      `SELECT set_config('app.is_platform_admin', 'false', true),
              set_config('app.current_organization_id', $1, true)`,
      [organizationId]
    );
    const result = await owner.query(sql, params);
    await owner.query('COMMIT');
    return result.rows as T[];
  } catch (error) {
    await owner.query('ROLLBACK');
    throw error;
  }
}

const holdEvents = (organizationId: string, recordId: string) =>
  asOwner<{ id: string; recordClass: string }>(
    organizationId,
    `SELECT id, "recordClass" FROM pharmacy_legal_hold_events
      WHERE "organizationId" = $1 AND "recordId" = $2`,
    [organizationId, recordId]
  );

const retentionRows = (recordClass: string) =>
  asOwner<{ id: string; retentionDays: number }>(
    ORG,
    `SELECT id, "retentionDays" FROM pharmacy_retention_classes
      WHERE "organizationId" = $1 AND "recordClass" = $2::"PharmacyRecordClass"`,
    [ORG, recordClass]
  );

const historyRows = (recordClass: string) =>
  asOwner<{ targetId: string; metadata: Record<string, unknown> }>(
    ORG,
    `SELECT "targetId", metadata FROM audit_logs
      WHERE "organizationId" = $1 AND action = 'pharmacy.retentionClass.history'
        AND metadata->>'recordClass' = $2`,
    [ORG, recordClass]
  );

describeIfDatabase('R29 legal holds and retention classes under PostgreSQL', () => {
  beforeAll(async () => {
    ({ createTenantDb } = await import('@/lib/tenancy/scoped-db'));
    ({ pharmacySafetyRouter } = await import('./pharmacy-safety'));
    ({ purgeExpiredPharmacyRecords } = await import('@/lib/pharmacy/retention-purge'));
    await owner.connect();
    await owner.query('BEGIN');
    await owner.query(`SELECT set_config('app.is_platform_admin', 'true', true)`);
    for (const [org, user, record] of [
      [ORG, USER, MY_RECORD],
      [OTHER_ORG, OTHER_USER, THEIR_RECORD],
    ] as const) {
      await owner.query(
        `INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
         VALUES ($1,$1,$1,$1,'PHARMACY','ONBOARDING','SHARED',now(),now())`,
        [org]
      );
      await owner.query(
        `INSERT INTO organization_departments
          (id, "organizationId", key, name, active, "sortOrder", "createdAt", "updatedAt")
         VALUES ($1,$2,'LEADERSHIP','Leadership',true,0,now(),now())`,
        [`dept_${org}`, org]
      );
      await owner.query(
        `INSERT INTO users
          (id, "organizationId", "organizationRoleId", name, email, role, department, title, "startDate", status, "createdAt", "updatedAt")
         VALUES ($1,$2,NULL,'Retention Owner',$3,'ADMIN','LEADERSHIP','Owner',now(),'ACTIVE',now(),now())`,
        [user, org, `${user}@example.test`]
      );
      // The owner by the one owner rule: role ADMIN with all-capability access (`*`).
      await owner.query(
        `INSERT INTO user_permission_overrides (id, "organizationId", "userId", capability, effect, reason, "updatedAt")
         VALUES ($1,$2,$3,'*','ALLOW','Owner fixture',now())`,
        [`${user}_all`, org, user]
      );
      // A real AUDIT-class record of this tenant (synthetic).
      await owner.query(
        `INSERT INTO audit_logs ("id","organizationId","source","category","action")
         VALUES ($1,$2,'SYSTEM','PHARMACY','r29.fixture')`,
        [record, org]
      );
    }
    // One prescription, one controlled register entry and two old sales of ORG.
    const q = (sql: string, params: unknown[]) => owner.query(sql, params);
    await q(
      `INSERT INTO pharmacy_branches
         (id, "organizationId", code, name, "addressLine", city, "provinceCode", "updatedAt")
       VALUES ($1,$2,'R29','R29 Branch','1 Test Road','Lahore','PB',now())`,
      [BRANCH, ORG]
    );
    await q(
      `INSERT INTO pharmacy_patients (id, "organizationId", "displayName", "updatedAt")
       VALUES ($1,$2,'Synthetic Patient',now())`,
      [`r29_patient_${suffix}`, ORG]
    );
    await q(
      `INSERT INTO pharmacy_prescribers (id, "organizationId", name, "registrationNumber")
       VALUES ($1,$2,'Dr Synthetic','PMDC-0000')`,
      [`r29_prescriber_${suffix}`, ORG]
    );
    await q(
      `INSERT INTO pharmacy_prescriptions
         (id, "organizationId", "patientId", "prescriberId", "sourceKind", "sourceFileRef",
          "validFrom", "validUntil", "capturedByUserId")
       VALUES ($1,$2,$3,$4,'PAPER_IMAGE','synthetic/rx.jpg',now(),now() + interval '30 days',$5)`,
      [PRESCRIPTION, ORG, `r29_patient_${suffix}`, `r29_prescriber_${suffix}`, USER]
    );
    // The entry only has to exist for a hold to name it; the stock reconcile
    // guard (lot, movement, balance) is lifted by the table owner for this one
    // fixture insert inside the seed transaction and restored straight after.
    await q(
      'ALTER TABLE pharmacy_controlled_register_entries DISABLE TRIGGER pharmacy_controlled_register_reconcile',
      []
    );
    await q(
      `INSERT INTO pharmacy_controlled_register_entries
         (id, "organizationId", "branchId", serial, "entryKind", "inventoryLotId",
          "stockMovementId", "batchNumber", "quantityCanonicalUnits", "runningBalance",
          "balanceDelta", "recordedByUserId", "witnessedByUserId", "counterpartyName")
       VALUES ($1,$2,$3,1,'PURCHASE',$4,$5,'B-1',10,10,10,$6,$7,'Synthetic Supplier')`,
      [
        REGISTER_ENTRY,
        ORG,
        BRANCH,
        `r29_lot_${suffix}`,
        `r29_movement_${suffix}`,
        USER,
        `r29_witness_${suffix}`,
      ]
    );
    await q(
      'ALTER TABLE pharmacy_controlled_register_entries ENABLE TRIGGER pharmacy_controlled_register_reconcile',
      []
    );
    // Sales have no platform escape under RLS: write them in ORG's own scope.
    await q(
      `SELECT set_config('app.is_platform_admin', 'false', true),
              set_config('app.current_organization_id', $1, true)`,
      [ORG]
    );
    for (const [sale, createdAt] of [
      [HELD_SALE, '1999-01-01T00:00:00Z'],
      [FREE_SALE, '1999-01-02T00:00:00Z'],
    ] as const) {
      await q(
        `INSERT INTO pharmacy_sales (id, "organizationId", "branchId", "createdByUserId", "createdAt", "updatedAt")
         VALUES ($1,$2,$3,$4,$5,now())`,
        [sale, ORG, BRANCH, USER, createdAt]
      );
    }
    await owner.query('COMMIT');
  });

  afterAll(async () => {
    const organizations = [ORG, OTHER_ORG];
    try {
      await owner.query('BEGIN');
      await owner.query(`SELECT set_config('app.is_platform_admin', 'true', true)`);
      // Audit, hold and retention rows are append-only and stay behind under
      // this run's unique organization ids; deleting actors only clears actorId.
      await owner.query('DELETE FROM users WHERE "organizationId" = ANY($1)', [organizations]);
      await owner.query('DELETE FROM organization_departments WHERE "organizationId" = ANY($1)', [
        organizations,
      ]);
      await owner.query('COMMIT');
    } catch (error) {
      await owner.query('ROLLBACK');
      throw error;
    } finally {
      await owner.end();
    }
  });

  type HeldClass = 'AUDIT' | 'PRESCRIPTION' | 'CONTROLLED_REGISTER' | 'FISCAL';
  const hold = (recordId: string, recordClass: HeldClass = 'AUDIT') => ({
    holdKey: `case-${suffix}`,
    recordClass,
    recordId,
    kind: 'PLACED' as const,
    reason: 'Regulator inquiry',
  });

  it('records a hold on a real record of this tenant, with a server-generated id', async () => {
    const event = await caller().recordLegalHold(hold(MY_RECORD));
    expect(event).toMatchObject({ organizationId: ORG, recordId: MY_RECORD, kind: 'PLACED' });
    expect(event.id).toBeTruthy();
    const status = await caller().legalHoldStatus({ recordClass: 'AUDIT', recordId: MY_RECORD });
    expect(status).toEqual({ held: true, holdKeys: [`case-${suffix}`] });
    expect(await holdEvents(ORG, MY_RECORD)).toEqual([{ id: event.id, recordClass: 'AUDIT' }]);
  });

  it('refuses a client-chosen hold event id', async () => {
    await expect(
      caller().recordLegalHold({ ...hold(MY_RECORD), id: `client_${suffix}` } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('refuses a hold on an id that does not exist', async () => {
    await expect(caller().recordLegalHold(hold(MISSING_RECORD))).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: REFUSAL,
    });
    expect(await holdEvents(ORG, MISSING_RECORD)).toEqual([]);
  });

  it("refuses another tenant's real record with the same words as a missing one", async () => {
    await expect(caller().recordLegalHold(hold(THEIR_RECORD))).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: REFUSAL,
    });
    expect(await holdEvents(ORG, THEIR_RECORD)).toEqual([]);
    expect(await holdEvents(OTHER_ORG, THEIR_RECORD)).toEqual([]);
  });

  it('refuses a real record named under the wrong record class', async () => {
    await expect(caller().recordLegalHold(hold(MY_RECORD, 'PRESCRIPTION'))).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: REFUSAL,
    });
    expect(await holdEvents(ORG, MY_RECORD)).toEqual([
      expect.objectContaining({ recordClass: 'AUDIT' }),
    ]);
  });

  it.each([
    ['PRESCRIPTION', PRESCRIPTION],
    ['CONTROLLED_REGISTER', REGISTER_ENTRY],
    ['FISCAL', HELD_SALE],
  ] as const)(
    'records a hold on a real %s record of this tenant',
    async (recordClass, recordId) => {
      const event = await caller().recordLegalHold(hold(recordId, recordClass));
      expect(event).toMatchObject({ organizationId: ORG, recordClass, recordId, kind: 'PLACED' });
      expect(await caller().legalHoldStatus({ recordClass, recordId })).toEqual({
        held: true,
        holdKeys: [`case-${suffix}`],
      });
      expect(await holdEvents(ORG, recordId)).toEqual([{ id: event.id, recordClass }]);
      // The same tenant's record under another class is not a record of that class.
      const otherClass = recordClass === 'FISCAL' ? 'PRESCRIPTION' : 'FISCAL';
      await expect(caller().recordLegalHold(hold(recordId, otherClass))).rejects.toMatchObject({
        code: 'NOT_FOUND',
        message: REFUSAL,
      });
    }
  );

  it('never purges a held sale while the hold stands', async () => {
    const runtime = new pg.Client({ connectionString: runtimeUrl });
    await runtime.connect();
    try {
      // The purge is a platform job; run it as the restricted runtime role and
      // always roll back, so nothing it deletes outlives this test.
      // pharmacy_sales has no platform escape under RLS, so the platform-only
      // scope the hourly job uses cannot see any sale; ORG's own scope is added
      // here so the purge reaches this tenant's sales (and only them).
      await runtime.query('BEGIN');
      await runtime.query(
        `SELECT set_config('app.is_platform_admin', 'true', true),
                set_config('app.current_organization_id', $1, true)`,
        [ORG]
      );
      const result = await purgeExpiredPharmacyRecords({
        $queryRaw: async (query) => (await runtime.query(query.text, query.values)).rows,
        $executeRawUnsafe: async (query, ...values) =>
          (await runtime.query(query, values)).rowCount ?? 0,
      });
      expect(result.retained).toContainEqual(
        expect.objectContaining({
          recordClass: 'FISCAL',
          organizationId: ORG,
          id: HELD_SALE,
          reason: expect.stringMatching(/legal hold/i),
        })
      );
      const left = await runtime.query<{ id: string }>(
        `SELECT id FROM pharmacy_sales WHERE "organizationId" = $1 AND id = ANY($2) ORDER BY id`,
        [ORG, [HELD_SALE, FREE_SALE]]
      );
      // The unheld sale of the same age is purged in the same run; the held one stays.
      expect(left.rows).toEqual([{ id: HELD_SALE }]);
    } finally {
      await runtime.query('ROLLBACK');
      await runtime.end();
    }
  });

  const retention = (retentionDays: number, effectiveFrom: string) => ({
    recordClass: 'FISCAL' as const,
    retentionDays,
    effectiveFrom: new Date(effectiveFrom),
    reason: 'Owner policy',
  });

  it('writes a retention class and its history row together, with a server-generated id', async () => {
    const row = await caller().setRetentionClass(retention(4000, '2026-12-01T00:00:00Z'));
    expect(row.id).toBeTruthy();
    expect(await retentionRows('FISCAL')).toEqual([{ id: row.id, retentionDays: 4000 }]);
    const history = await historyRows('FISCAL');
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      targetId: row.id,
      metadata: { recordClass: 'FISCAL', previousDays: null, retentionDays: 4000 },
    });
  });

  it('refuses a client-chosen retention class id', async () => {
    await expect(
      caller().setRetentionClass({
        ...retention(4100, '2026-12-02T00:00:00Z'),
        id: `client_${suffix}`,
      } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('leaves no history row when the retention class row cannot be written', async () => {
    // Same (organization, class, effectiveFrom) as the row above: a unique violation.
    await expect(
      caller().setRetentionClass(retention(4200, '2026-12-01T00:00:00Z'))
    ).rejects.toThrow();
    expect(await retentionRows('FISCAL')).toHaveLength(1);
    expect(await historyRows('FISCAL')).toHaveLength(1);
  });

  it('leaves no retention class row when its history row cannot be written', async () => {
    // An actor with no users row: the history row's actor foreign key refuses it.
    const ghost = `r29_ghost_${suffix}`;
    await expect(
      caller(ORG, ghost).setRetentionClass(retention(4300, '2026-12-03T00:00:00Z'))
    ).rejects.toThrow();
    expect(await retentionRows('FISCAL')).toEqual([
      expect.objectContaining({ retentionDays: 4000 }),
    ]);
    expect(await historyRows('FISCAL')).toHaveLength(1);
  });

  it('names the support session on the history row of a change it made', async () => {
    const support = {
      supportSessionId: `r29_support_${suffix}`,
      platformUserId: `r29_platform_${suffix}`,
    };
    const row = await caller(ORG, USER, support).setRetentionClass({
      ...retention(5000, '2026-12-04T00:00:00Z'),
      recordClass: 'PRESCRIPTION',
    });
    const history = await historyRows('PRESCRIPTION');
    expect(history).toEqual([
      expect.objectContaining({
        targetId: row.id,
        metadata: expect.objectContaining({ ...support, actingAsTenantUserId: USER }),
      }),
    ]);
  });
});
