/** @vitest-environment node */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { withTenantDb } from '@/lib/tenancy/scoped-db';
import type { TRPCContext } from '../trpc';
import { organizationAdminRouter } from './organization-admin';

vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));
vi.mock('@/server/audit', async (original) => ({
  ...(await original<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

const runtimeUrl = process.env.TEST_DATABASE_URL;
if (runtimeUrl) process.env.DATABASE_URL = runtimeUrl;

describe.skipIf(!runtimeUrl)('organization admin self-account actions', () => {
  const org = 'n32_' + randomUUID();
  const actor = org + '_admin';
  const client = new pg.Client({ connectionString: runtimeUrl });

  beforeAll(async () => {
    await client.connect();
    const { rows } = await client.query(
      `SELECT rolsuper, rolbypassrls FROM pg_roles
       WHERE oid IN ((SELECT datdba FROM pg_database WHERE datname = current_database()),
                     (SELECT oid FROM pg_roles WHERE rolname = current_user))`
    );
    expect(rows).toEqual(
      Array.from({ length: 2 }, () => ({ rolsuper: false, rolbypassrls: false }))
    );
    await client.query("SELECT set_config('app.current_organization_id', $1, false)", [org]);
    await client.query(
      `INSERT INTO organizations (id, slug, "legalName", "displayName", "updatedAt")
       VALUES ($1, $1, 'Example workspace', 'Example workspace', now())`,
      [org]
    );
    await client.query(
      `INSERT INTO organization_departments (id, "organizationId", key, name, "updatedAt")
       VALUES ($1, $2, 'COUNTER', 'Counter', now())`,
      [org + '_department', org]
    );
    await client.query(
      `INSERT INTO users (id, "organizationId", name, email, password, role, department, title, status, "updatedAt")
       VALUES ($1, $2, 'Alex Example', $3, 'unused', 'ADMIN', 'COUNTER', 'Manager', 'ACTIVE', now())`,
      [actor, org, org + '@example.test']
    );
  });
  afterAll(async () => {
    try {
      await client.query('DELETE FROM users WHERE id = $1 AND "organizationId" = $2', [actor, org]);
      await client.query('DELETE FROM organization_departments WHERE "organizationId" = $1', [org]);
      await client.query('DELETE FROM organizations WHERE id = $1', [org]);
    } finally {
      await client.end();
    }
  });

  function asActor<T>(
    run: (caller: ReturnType<typeof organizationAdminRouter.createCaller>) => Promise<T>
  ) {
    return withTenantDb(
      org,
      (db) =>
        run(
          organizationAdminRouter.createCaller({
            db,
            session: {
              expires: 'later',
              user: {
                id: actor,
                organizationId: org,
                role: 'ADMIN',
                status: 'ACTIVE',
                department: 'COUNTER',
              },
            },
            organization: { id: org, isDemo: false },
            entitlements: {
              organizationId: org,
              vertical: 'PHARMACY',
              enabledModules: ['admin', 'pharmacy'],
              seatLimit: 10,
            },
            support: null,
            requestMeta: { ip: null, userAgent: null },
            audit: { detail: {} },
          } as unknown as TRPCContext)
        ),
      { userId: actor }
    );
  }
  const member = {
    id: actor,
    role: 'ADMIN',
    status: 'ACTIVE',
    organizationRoleId: null,
    title: 'Shift manager',
    department: 'COUNTER',
  } as const;

  it('keeps self-service password changes out of the administrative reset form', async () => {
    await expect(
      asActor((c) => c.resetMemberPassword({ id: actor, password: 'TemporaryExample1234' }))
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Use change password to update your own password.',
    });
  });

  it('allows a pharmacy administrator to save their own title while keeping the active administrator', async () => {
    await expect(
      asActor((c) => c.updateMember({ ...member, status: 'INACTIVE' }))
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'You cannot deactivate yourself.' });
    await expect(
      asActor((c) => c.updateMember({ ...member, role: 'EMPLOYEE' }))
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Cannot demote or deactivate the last active admin.',
    });
    await expect(asActor((c) => c.updateMember(member))).resolves.toMatchObject({ id: actor });
    const { rows } = await client.query(
      'SELECT title, role, status FROM users WHERE id=$1 AND "organizationId"=$2',
      [actor, org]
    );
    expect(rows).toEqual([{ title: member.title, role: 'ADMIN', status: 'ACTIVE' }]);
  });
});
