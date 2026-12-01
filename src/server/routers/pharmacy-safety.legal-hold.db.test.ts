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
 *   a failure in either leaves neither.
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
const ORG = `r29_org_${suffix}`;
const OTHER_ORG = `r29_other_${suffix}`;
const USER = `r29_user_${suffix}`;
const OTHER_USER = `r29_otheruser_${suffix}`;
const MY_RECORD = `r29_audit_mine_${suffix}`;
const THEIR_RECORD = `r29_audit_theirs_${suffix}`;
const MISSING_RECORD = `r29_audit_missing_${suffix}`;
const REFUSAL = 'No record of that class with this id exists in this workspace.';

const owner = new pg.Client({ connectionString: ownerUrl });

function caller(organizationId = ORG, userId = USER) {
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
      // A real AUDIT-class record of this tenant (synthetic).
      await owner.query(
        `INSERT INTO audit_logs ("id","organizationId","source","category","action")
         VALUES ($1,$2,'SYSTEM','PHARMACY','r29.fixture')`,
        [record, org]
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

  const hold = (recordId: string, recordClass: 'AUDIT' | 'PRESCRIPTION' = 'AUDIT') => ({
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
});
