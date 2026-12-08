// @vitest-environment node
/**
 * X9 — branch admission for register incident approval and legal holds.
 *
 * A member assigned to branch A may not approve a branch B incident, place or
 * release a hold on a branch B register entry or sale, or learn that one is
 * held; each refusal reads as a missing record. The owner keeps every branch.
 * An identical repeated hold request returns the existing row.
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

const suffix = randomUUID().replaceAll('-', '').slice(0, 10);
const ORG = `x9_org_${suffix}`;
const OWNER_USER = `x9_owner_${suffix}`;
const STAFF = `x9_staff_${suffix}`;
const BRANCH_A = `x9_branch_a_${suffix}`;
const BRANCH_B = `x9_branch_b_${suffix}`;
const ENTRY_A = `x9_entry_a_${suffix}`;
const ENTRY_B = `x9_entry_b_${suffix}`;
const INCIDENT_A = `x9_inc_a_${suffix}`;
const INCIDENT_B = `x9_inc_b_${suffix}`;
const SALE_A = `x9_sale_a_${suffix}`;
const SALE_B = `x9_sale_b_${suffix}`;
const AUDIT_ROW = `x9_audit_${suffix}`;
const REFUSAL = 'No record of that class with this id exists in this workspace.';

const owner = new pg.Client({ connectionString: ownerUrl });

function caller(userId: string) {
  return pharmacySafetyRouter.createCaller({
    db: createTenantDb(ORG, userId),
    entitlements: { organizationId: ORG, modules: [] },
    session: {
      expires: 'later',
      user: {
        id: userId,
        name: 'X9 User',
        email: `${userId}@example.test`,
        role: 'ADMIN',
        department: 'LEADERSHIP',
        status: 'ACTIVE',
        organizationId: ORG,
      },
    },
    organization: { id: ORG },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as never);
}

async function asOwner<T>(sql: string, params: unknown[]) {
  await owner.query('BEGIN');
  try {
    await owner.query(
      `SELECT set_config('app.is_platform_admin', 'false', true),
              set_config('app.current_organization_id', $1, true)`,
      [ORG]
    );
    const result = await owner.query(sql, params);
    await owner.query('COMMIT');
    return result.rows as T[];
  } catch (error) {
    await owner.query('ROLLBACK');
    throw error;
  }
}

const holdRows = (recordId: string) =>
  asOwner<{ id: string; kind: string }>(
    `SELECT id, kind FROM pharmacy_legal_hold_events
      WHERE "organizationId" = $1 AND "recordId" = $2 ORDER BY "createdAt", id`,
    [ORG, recordId]
  );

const approvalRows = (incidentId: string) =>
  asOwner<{ id: string }>(
    `SELECT id FROM pharmacy_register_incident_approvals
      WHERE "organizationId" = $1 AND "incidentId" = $2`,
    [ORG, incidentId]
  );

describeIfDatabase('X9 branch admission for incident approval and legal holds', () => {
  beforeAll(async () => {
    ({ createTenantDb } = await import('@/lib/tenancy/scoped-db'));
    ({ pharmacySafetyRouter } = await import('./pharmacy-safety'));
    await owner.connect();
    await owner.query('BEGIN');
    await owner.query(`SELECT set_config('app.is_platform_admin', 'true', true)`);
    await owner.query(
      `INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
       VALUES ($1,$1,$1,$1,'PHARMACY','ONBOARDING','SHARED',now(),now())`,
      [ORG]
    );
    await owner.query(
      `INSERT INTO organization_departments
        (id, "organizationId", key, name, active, "sortOrder", "createdAt", "updatedAt")
       VALUES ($1,$2,'LEADERSHIP','Leadership',true,0,now(),now())`,
      [`dept_${ORG}`, ORG]
    );
    for (const [id, role, title] of [
      [OWNER_USER, 'ADMIN', 'Owner'],
      [STAFF, 'EMPLOYEE', 'Pharmacist'],
    ] as const) {
      await owner.query(
        `INSERT INTO users
          (id, "organizationId", "organizationRoleId", name, email, role, department, title, "startDate", status, "createdAt", "updatedAt")
         VALUES ($1,$2,NULL,$3,$4,$5::"Role",'LEADERSHIP',$3,now(),'ACTIVE',now(),now())`,
        [id, ORG, title, `${id}@example.test`, role]
      );
    }
    // The owner by the one owner rule: role ADMIN with all-capability access (`*`).
    await owner.query(
      `INSERT INTO user_permission_overrides (id, "organizationId", "userId", capability, effect, reason, "updatedAt")
       VALUES ($1,$2,$3,'*','ALLOW','Owner fixture',now())`,
      [`x9_owner_all_${suffix}`, ORG, OWNER_USER]
    );
    await owner.query(
      `INSERT INTO audit_logs ("id","organizationId","source","category","action")
       VALUES ($1,$2,'SYSTEM','PHARMACY','x9.fixture')`,
      [AUDIT_ROW, ORG]
    );
    for (const [id, code] of [
      [BRANCH_A, 'X9A'],
      [BRANCH_B, 'X9B'],
    ] as const) {
      await owner.query(
        `INSERT INTO pharmacy_branches
           (id, "organizationId", code, name, "addressLine", city, "provinceCode", "updatedAt")
         VALUES ($1,$2,$3,$3,'1 Test Road','Lahore','PB',now())`,
        [id, ORG, code]
      );
    }
    await owner.query(
      `INSERT INTO pharmacy_branch_assignments (id, "organizationId", "branchId", "userId", active, "updatedAt")
       VALUES ($1,$2,$3,$4,true,now())`,
      [`x9_assign_${suffix}`, ORG, BRANCH_A, STAFF]
    );
    await owner.query(
      'ALTER TABLE pharmacy_controlled_register_entries DISABLE TRIGGER pharmacy_controlled_register_reconcile'
    );
    for (const [entry, branch] of [
      [ENTRY_A, BRANCH_A],
      [ENTRY_B, BRANCH_B],
    ] as const) {
      await owner.query(
        `INSERT INTO pharmacy_controlled_register_entries
           (id, "organizationId", "branchId", serial, "entryKind", "inventoryLotId",
            "stockMovementId", "batchNumber", "quantityCanonicalUnits", "runningBalance",
            "balanceDelta", "recordedByUserId", "witnessedByUserId", "counterpartyName")
         VALUES ($1,$2,$3,1,'PURCHASE',$4,$5,'B-1',10,10,10,$6,$7,'Synthetic Supplier')`,
        [
          entry,
          ORG,
          branch,
          `x9_lot_${entry}`,
          `x9_movement_${entry}`,
          OWNER_USER,
          `x9_witness_${suffix}`,
        ]
      );
    }
    await owner.query(
      'ALTER TABLE pharmacy_controlled_register_entries ENABLE TRIGGER pharmacy_controlled_register_reconcile'
    );
    await owner.query(
      `SELECT set_config('app.is_platform_admin', 'false', true),
              set_config('app.current_organization_id', $1, true)`,
      [ORG]
    );
    for (const [incident, entry, branch] of [
      [INCIDENT_A, ENTRY_A, BRANCH_A],
      [INCIDENT_B, ENTRY_B, BRANCH_B],
    ] as const) {
      await owner.query(
        `INSERT INTO pharmacy_register_incidents (id, "organizationId", "branchId", "registerEntryId", "expectedBalance", "actualBalance")
         VALUES ($1,$2,$3,$4,12,11)`,
        [incident, ORG, branch, entry]
      );
    }
    for (const [sale, branch] of [
      [SALE_A, BRANCH_A],
      [SALE_B, BRANCH_B],
    ] as const) {
      await owner.query(
        `INSERT INTO pharmacy_sales (id, "organizationId", "branchId", "createdByUserId", "updatedAt")
         VALUES ($1,$2,$3,$4,now())`,
        [sale, ORG, branch, OWNER_USER]
      );
    }
    await owner.query('COMMIT');
  });

  afterAll(async () => {
    try {
      await owner.query('BEGIN');
      await owner.query(`SELECT set_config('app.is_platform_admin', 'true', true)`);
      await owner.query('DELETE FROM users WHERE "organizationId" = $1', [ORG]);
      await owner.query('DELETE FROM organization_departments WHERE "organizationId" = $1', [ORG]);
      await owner.query('COMMIT');
    } catch (error) {
      await owner.query('ROLLBACK');
      throw error;
    } finally {
      await owner.end();
    }
  });

  const hold = (
    recordClass: 'CONTROLLED_REGISTER' | 'FISCAL' | 'AUDIT',
    recordId: string,
    kind: 'PLACED' | 'RELEASED' = 'PLACED'
  ) => ({ holdKey: `case-${suffix}`, recordClass, recordId, kind, reason: 'Regulator inquiry' });

  it('refuses incident approval for a branch the member is not assigned to', async () => {
    await expect(
      caller(STAFF).approveRegisterIncident({ incidentId: INCIDENT_B, reason: 'Checked' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await approvalRows(INCIDENT_B)).toEqual([]);
  });

  it('answers a missing incident the same way as an unassigned one', async () => {
    const missing = caller(STAFF).approveRegisterIncident({
      incidentId: `x9_missing_${suffix}`,
      reason: 'Checked',
    });
    const other = caller(STAFF).approveRegisterIncident({
      incidentId: INCIDENT_B,
      reason: 'Checked',
    });
    const [a, b] = await Promise.allSettled([missing, other]);
    expect(a.status).toBe('rejected');
    expect(b.status).toBe('rejected');
    expect((a as PromiseRejectedResult).reason.message).toBe(
      (b as PromiseRejectedResult).reason.message
    );
  });

  it('approves an incident of an assigned branch', async () => {
    const row = await caller(STAFF).approveRegisterIncident({
      incidentId: INCIDENT_A,
      reason: 'Checked',
    });
    expect(row).toMatchObject({ incidentId: INCIDENT_A, approvedByUserId: STAFF });
  });

  it('lets the owner approve an incident of any branch', async () => {
    const row = await caller(OWNER_USER).approveRegisterIncident({
      incidentId: INCIDENT_B,
      reason: 'Owner review',
    });
    expect(row).toMatchObject({ incidentId: INCIDENT_B, approvedByUserId: OWNER_USER });
  });

  it.each([
    ['CONTROLLED_REGISTER', ENTRY_B],
    ['FISCAL', SALE_B],
  ] as const)(
    'refuses a hold on an unassigned branch %s record as if it were missing',
    async (recordClass, recordId) => {
      await expect(
        caller(STAFF).recordLegalHold(hold(recordClass, recordId))
      ).rejects.toMatchObject({
        code: 'NOT_FOUND',
        message: REFUSAL,
      });
      expect(await holdRows(recordId)).toEqual([]);
    }
  );

  it.each([
    ['CONTROLLED_REGISTER', ENTRY_A],
    ['FISCAL', SALE_A],
  ] as const)('records a hold on an assigned branch %s record', async (recordClass, recordId) => {
    const event = await caller(STAFF).recordLegalHold(hold(recordClass, recordId));
    expect(event).toMatchObject({ recordClass, recordId, kind: 'PLACED' });
  });

  it('reports held: false for an unassigned branch record that the owner holds', async () => {
    await caller(OWNER_USER).recordLegalHold(hold('FISCAL', SALE_B));
    expect(
      await caller(OWNER_USER).legalHoldStatus({ recordClass: 'FISCAL', recordId: SALE_B })
    ).toEqual({
      held: true,
      holdKeys: [`case-${suffix}`],
    });
    expect(
      await caller(STAFF).legalHoldStatus({ recordClass: 'FISCAL', recordId: SALE_B })
    ).toEqual({
      held: false,
      holdKeys: [],
    });
    await expect(
      caller(STAFF).recordLegalHold(hold('FISCAL', SALE_B, 'RELEASED'))
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: REFUSAL });
    expect(await holdRows(SALE_B)).toHaveLength(1);
  });

  it('still reports an assigned branch hold, and holds branchless audit rows for anyone', async () => {
    expect(
      await caller(STAFF).legalHoldStatus({ recordClass: 'CONTROLLED_REGISTER', recordId: ENTRY_A })
    ).toEqual({ held: true, holdKeys: [`case-${suffix}`] });
    await caller(STAFF).recordLegalHold(hold('AUDIT', AUDIT_ROW));
    expect(await holdRows(AUDIT_ROW)).toHaveLength(1);
  });

  it('returns the existing row for an identical repeated request', async () => {
    const [first] = await holdRows(AUDIT_ROW);
    const again = await caller(STAFF).recordLegalHold(hold('AUDIT', AUDIT_ROW));
    expect(again.id).toBe(first!.id);
    expect(await holdRows(AUDIT_ROW)).toHaveLength(1);
    // A release, then a new placement, are different events and are still recorded.
    await caller(STAFF).recordLegalHold(hold('AUDIT', AUDIT_ROW, 'RELEASED'));
    await caller(STAFF).recordLegalHold(hold('AUDIT', AUDIT_ROW));
    expect((await holdRows(AUDIT_ROW)).map((row) => row.kind)).toEqual([
      'PLACED',
      'RELEASED',
      'PLACED',
    ]);
  });
});
