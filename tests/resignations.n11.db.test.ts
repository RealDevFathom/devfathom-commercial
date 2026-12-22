// @vitest-environment node
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { Session } from 'next-auth';
import type { TenantOrganization } from '@/lib/tenancy/host';
import { assertDisposableRlsDatabase } from './disposable-rls-database';

const runtime = process.env.TEST_DATABASE_URL;
if (runtime) process.env.DATABASE_URL = runtime;
const orgId = 'n11_' + randomUUID();
const memberId = (name: string) => orgId + '_' + name.toLowerCase();
const roles = { Employee: 'EMPLOYEE', Reviewer: 'ADMIN', Delegate: 'EMPLOYEE', Hr: 'HR' } as const;
type Person = keyof typeof roles;
const organization: TenantOrganization = {
  id: orgId,
  slug: orgId,
  legalName: orgId,
  displayName: orgId,
  status: 'ACTIVE',
  deploymentMode: 'SHARED',
  timezone: 'UTC',
  locale: 'en',
  currency: 'USD',
  seatLimit: 10,
  isDemo: false,
};

function session(name: Person): Session {
  return {
    expires: '2099-01-01',
    user: {
      id: memberId(name),
      name,
      email: memberId(name) + '@example.invalid',
      role: roles[name],
      status: 'ACTIVE',
      organizationId: orgId,
      organizationSlug: orgId,
      organizationStatus: 'ACTIVE',
      department: 'OPS',
      title: 'Staff',
    },
  };
}

const request = new Request('https://workspace.example.invalid/api/assistant', { method: 'POST' });

vi.mock('@/lib/tenancy/tenant-actor', () => ({
  resolveTenantActor: async (opts?: { request?: Request }) =>
    opts?.request === request
      ? { session: session('Reviewer'), organization, support: null }
      : null,
}));
vi.mock('@/server/audit', async (original) => ({
  ...(await original<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));
vi.mock('@/lib/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/entitlements')>()),
  resolveOrganizationEntitlements: async () => ({
    organizationId: orgId,
    vertical: 'AGENCY',
    enabledModules: ['hr'],
    modules: [],
    limits: {},
    seatLimit: 10,
    activeSeats: 4,
  }),
}));
// Keep the actual notification plan and committed outbox. Never dispatch its jobs.
vi.mock('@/lib/side-effects/drain', () => ({ drainOrganization: vi.fn(async () => {}) }));
vi.mock('@/lib/email', async (original) => ({
  ...(await original<typeof import('@/lib/email')>()),
  sendEmail: vi.fn(),
}));

const input = { reason: 'Moving to a new role', proposedLastDay: new Date('2099-01-01') };
const due = new Date('2020-01-01');

async function routerCall(name: Person, tx?: ScopedDb) {
  const { router, createTRPCContext } = await import('@/server/trpc');
  const { resignationsRouter } = await import('@/server/routers/resignations');
  const { createTenantDb } = await import('@/lib/tenancy/scoped-db');
  const db = tx ?? createTenantDb(orgId, memberId(name));
  const ctx = await createTRPCContext({ session: session(name), organization, db });
  const app = router({ resignations: resignationsRouter });
  return app.createCaller(ctx).resignations;
}

describe.skipIf(!runtime)('N11 resignation transitions on PostgreSQL', () => {
  const client = new pg.Client({ connectionString: runtime });

  async function pending() {
    const { rows } = await client.query<{ id: string; updatedAt: Date }>(
      `INSERT INTO resignations (id,"organizationId","userId",reason,"proposedLastDay","updatedAt")
       VALUES ($1,$2,$3,'Moving to a new role',$4,now()) RETURNING id,"updatedAt"`,
      [randomUUID(), orgId, memberId('Employee'), due.toISOString()]
    );
    return rows[0];
  }

  beforeAll(async () => {
    assertDisposableRlsDatabase(runtime!);
    await client.connect();
    const roleCheck = await client.query(`SELECT current_role <> owner.rolname AS separate,
      NOT (actor.rolsuper OR actor.rolbypassrls OR owner.rolsuper OR owner.rolbypassrls) AS restricted
      FROM pg_database d JOIN pg_roles owner ON owner.oid=d.datdba
      JOIN pg_roles actor ON actor.rolname=current_role WHERE d.datname=current_database()`);
    expect(roleCheck.rows).toEqual([{ separate: true, restricted: true }]);
    await client.query("SELECT set_config('app.is_platform_admin','true',false)");
    await client.query(
      `INSERT INTO organizations (id, slug, "legalName","displayName","updatedAt")
      VALUES ($1,$1,$1,$1,now())`,
      [orgId]
    );
    await client.query(
      "SELECT set_config('app.current_organization_id',$1,false),set_config('app.is_platform_admin','false',false)",
      [orgId]
    );
    await client.query(
      `INSERT INTO organization_departments (id,"organizationId",key,name,"updatedAt") VALUES ($1,$2,'OPS','Operations',now())`,
      [memberId('department'), orgId]
    );
    for (const [name, role] of Object.entries(roles)) {
      await client.query(
        `INSERT INTO users (id,"organizationId",name,email,role,status,department,title,"updatedAt")
        VALUES ($1,$2,$3,$4,$5,'ACTIVE','OPS','Staff',now())`,
        [memberId(name), orgId, name, memberId(name) + '@example.invalid', role]
      );
    }
    for (const [name, effect] of [
      ['Delegate', 'ALLOW'],
      ['Hr', 'DENY'],
    ]) {
      await client.query(
        `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"updatedAt")
        VALUES ($1,$2,$3,'resignation:readAll',$4,'fixture',now())`,
        [randomUUID(), orgId, memberId(name), effect]
      );
    }
  });

  beforeEach(async () => {
    for (const sql of [
      'DELETE FROM resignations',
      'DELETE FROM notifications',
      'DELETE FROM outbound_effects',
    ]) {
      await client.query(sql + ' WHERE "organizationId"=$1', [orgId]);
    }
    await client.query("UPDATE users SET status='ACTIVE' WHERE id=$1", [memberId('Employee')]);
  });

  afterAll(async () => {
    try {
      await client.query("SELECT set_config('app.is_platform_admin','true',false)");
      await client.query('DELETE FROM organizations WHERE id=$1', [orgId]);
    } finally {
      await client.end();
    }
  });

  it('queues the decision email when approval immediately deactivates its recipient', async () => {
    const notice = await pending();
    const { withTenantDb } = await import('@/lib/tenancy/scoped-db');
    await withTenantDb(
      orgId,
      async (db) => {
        const reviewer = await routerCall('Reviewer', db);
        await reviewer.review({ id: notice.id, decision: 'APPROVED' });
      },
      { userId: memberId('Reviewer') }
    );
    expect(
      (await client.query('SELECT status FROM users WHERE id=$1', [memberId('Employee')])).rows
    ).toEqual([{ status: 'INACTIVE' }]);
    expect(
      (
        await client.query(
          `SELECT payload->'to'->>'email' AS email FROM outbound_effects WHERE "organizationId"=$1 AND kind='email'`,
          [orgId]
        )
      ).rows
    ).toEqual([{ email: session('Employee').user.email }]);
  });

  it('runs a confirmed HR schedule once at the workspace day boundary', async () => {
    const { processDueResignationOffboarding } = await import('@/lib/resignation-offboarding');
    const notice = await pending();
    const oldZone = organization.timezone;
    try {
      organization.timezone = 'Asia/Karachi';
      const reviewer = await routerCall('Reviewer');
      const decision = await reviewer.review({
        id: notice.id,
        decision: 'APPROVED',
        lastWorkingDay: new Date('2099-01-01'),
      });
      const dueAt = new Date('2098-12-31T19:00:00Z');
      expect(decision.offboardingDueAt).toEqual(dueAt);
      const read = async () =>
        (
          await client.query('SELECT status,"tokenVersion" FROM users WHERE id=$1', [
            memberId('Employee'),
          ])
        ).rows[0];
      const before = await read();
      expect(before.status).toBe('ACTIVE');
      await processDueResignationOffboarding(new Date(dueAt.getTime() - 1), 5, orgId);
      expect(await read()).toEqual(before);
      await expect(processDueResignationOffboarding(dueAt, 5, orgId)).resolves.toMatchObject({
        offboarded: 1,
      });
      await expect(processDueResignationOffboarding(dueAt, 5, orgId)).resolves.toMatchObject({
        offboarded: 0,
      });
      expect(await read()).toEqual({ status: 'INACTIVE', tokenVersion: before.tokenVersion + 1 });
    } finally {
      organization.timezone = oldZone;
    }
  });

  it('keeps reviewed decisions and refuses a stale version of a still-pending notice', async () => {
    const employee = await routerCall('Employee');
    const reviewer = await routerCall('Reviewer');
    for (const decision of ['APPROVED', 'DECLINED'] as const) {
      const notice = await pending();
      await reviewer.review({ id: notice.id, decision, lastWorkingDay: input.proposedLastDay });
      await expect(employee.withdraw({ id: notice.id })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
      expect(
        (await client.query('SELECT status FROM resignations WHERE id=$1', [notice.id])).rows
      ).toEqual([{ status: decision }]);
    }
    const notice = await pending();
    const stale = { id: notice.id, expectedUpdatedAt: new Date(notice.updatedAt.getTime() - 1) };
    await expect(employee.withdraw(stale)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(employee.withdraw({ id: notice.id })).resolves.toMatchObject({
      status: 'WITHDRAWN',
    });
  });

  it.each(['APPROVED', 'DECLINED'] as const)(
    'commits one outcome when %s competes with withdrawal',
    async (decision) => {
      const notice = await pending();
      const employee = await routerCall('Employee');
      const reviewer = await routerCall('Reviewer');
      const results = await Promise.allSettled([
        employee.withdraw({ id: notice.id }),
        reviewer.review({ id: notice.id, decision, lastWorkingDay: input.proposedLastDay }),
      ]);
      const winners = results.filter((r) => r.status === 'fulfilled');
      expect(winners).toHaveLength(1);
      const winner = winners[0].value.status;
      expect([decision, 'WITHDRAWN']).toContain(winner);
      expect(
        (
          await client.query('SELECT status,"reviewedById" FROM resignations WHERE id=$1', [
            notice.id,
          ])
        ).rows
      ).toEqual([
        {
          status: winner,
          reviewedById: winner === 'WITHDRAWN' ? null : memberId('Reviewer'),
        },
      ]);
    }
  );

  it('returns the same missing result for an unowned and absent notice', async () => {
    const notice = await pending();
    const caller = await routerCall('Delegate');
    for (const id of [notice.id, randomUUID()]) {
      await expect(caller.withdraw({ id })).rejects.toMatchObject({
        code: 'NOT_FOUND',
        message: 'Resignation not found.',
      });
    }
  });

  it('admits one pending submission per member and permits a new notice after withdrawal', async () => {
    const employee = await routerCall('Employee');
    const results = await Promise.allSettled([employee.submit(input), employee.submit(input)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toMatchObject([
      { reason: { code: 'CONFLICT' } },
    ]);
    const rows = await employee.mine();
    expect(rows).toHaveLength(1);
    await employee.withdraw({ id: rows[0].id });
    await expect(employee.submit(input)).resolves.toMatchObject({ status: 'PENDING' });
  });

  it('sends submission details only to members with queue read permission', async () => {
    const { withTenantDb } = await import('@/lib/tenancy/scoped-db');
    await withTenantDb(
      orgId,
      async (db) => {
        const employee = await routerCall('Employee', db);
        await employee.submit(input);
      },
      { userId: memberId('Employee') }
    );
    const expected = ['Delegate', 'Reviewer'].map(memberId);
    expect(
      (
        await client.query(
          'SELECT "userId" FROM notifications WHERE "organizationId"=$1 ORDER BY "userId"',
          [orgId]
        )
      ).rows.map((r) => r.userId)
    ).toEqual(expected);
    const { rows } = await client.query(
      `SELECT payload->'to'->>'email' AS email, payload->>'text' AS text, payload->>'html' AS html
       FROM outbound_effects WHERE "organizationId"=$1 AND kind='email' ORDER BY email`,
      [orgId]
    );
    expect(rows.map((r) => r.email)).toEqual(expected.map((id) => id + '@example.invalid'));
    for (const body of [rows[0].html, rows[0].text]) {
      expect(body).toContain(input.reason);
      expect(body).not.toContain('/hr');
    }
    for (const body of [rows[1].html, rows[1].text]) expect(body).toContain('/hr');
  });

  async function assistantTools(req?: Request) {
    const { buildAssistantTools } = await import('@/lib/ai/tools');
    return buildAssistantTools(
      {
        organizationId: orgId,
        userId: memberId('Reviewer'),
        role: 'ADMIN',
        status: 'ACTIVE',
        name: 'Reviewer',
        vertical: 'AGENCY',
        enabledModules: ['hr'],
      },
      { hint: 'resignation', req }
    );
  }

  it('submits and withdraws through the same member workflow on both surfaces', async () => {
    const tools = await assistantTools(request);
    const reviewer = await routerCall('Reviewer');
    const options = { toolCallId: 'n11', messages: [], context: {} };
    await expect(
      tools.submitResignation.execute!({ ...input, proposedLastDay: '2099-01-01' }, options)
    ).resolves.toMatchObject({ status: 'PENDING' });
    await expect(reviewer.submit(input)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(tools.withdrawResignation.execute!({}, options)).resolves.toMatchObject({
      status: 'WITHDRAWN',
    });
    await expect(reviewer.mine()).resolves.toMatchObject([{ status: 'WITHDRAWN' }]);
  }, 30_000);

  it('refuses assistant self-service writes without a request', async () => {
    const tools = await assistantTools();
    const options = { toolCallId: 'n11', messages: [], context: {} };
    await expect(
      tools.submitResignation.execute!({ ...input, proposedLastDay: '2099-01-01' }, options)
    ).resolves.toEqual({ error: 'An authenticated request is required.' });
    await expect(tools.withdrawResignation.execute!({}, options)).resolves.toEqual({
      error: 'An authenticated request is required.',
    });
    const caller = await routerCall('Reviewer');
    await expect(caller.mine()).resolves.toEqual([]);
  });

  it.each(['APPROVED', 'DECLINED'] as const)(
    'prepares a proposed %s decision for HR without recording it',
    async (decision) => {
      const notice = await pending();
      const tool = (await assistantTools()).reviewResignation;
      const result = await tool.execute!(
        { person: 'Employee', decision, note: null, lastWorkingDay: null },
        { toolCallId: 'n11', messages: [], context: {} }
      );
      expect(result).toMatchObject({
        person: 'Employee',
        status: 'PENDING',
        proposedDecision: decision,
        proposedLastWorkingDay: decision === 'APPROVED' ? due : null,
        reviewUrl: '/hr',
      });
      expect(
        (
          await client.query('SELECT status, "reviewedById" FROM resignations WHERE id=$1', [
            notice.id,
          ])
        ).rows
      ).toEqual([{ status: 'PENDING', reviewedById: null }]);
      expect(
        (await client.query('SELECT status FROM users WHERE id=$1', [memberId('Employee')])).rows
      ).toEqual([{ status: 'ACTIVE' }]);
      expect(
        (await client.query('SELECT id FROM outbound_effects WHERE "organizationId"=$1', [orgId]))
          .rows
      ).toEqual([]);
    }
  );
});
