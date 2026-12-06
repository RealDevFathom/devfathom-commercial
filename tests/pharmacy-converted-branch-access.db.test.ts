// @vitest-environment node
/**
 * OW2: the owner review lists and the no-owner support row, on real tables as the restricted
 * runtime role with forced row-level security. Skipped (never silently passed) without the
 * database URLs.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { assertDisposableRlsDatabase } from './disposable-rls-database';

vi.mock('server-only', () => ({}));

const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL ?? '';
const runtimeUrl = process.env.TEST_DATABASE_URL ?? '';
if (runtimeUrl) process.env.DATABASE_URL = runtimeUrl;

const prefix = `ca_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
const id = (key: string) => `${prefix}_${key}`;
const owned = id('owned');
const noOwner = id('noowner');
const future = new Date(Date.now() + 30 * 86_400_000);

(ownerUrl && runtimeUrl ? describe : describe.skip)(
  'OW2 owner review lists and the no-owner support row',
  () => {
    const c = new pg.Client({ connectionString: ownerUrl });
    const rows = async (sql: string, values: unknown[] = []) => {
      await c.query("SELECT set_config('app.is_platform_admin','true',false)");
      return (await c.query(sql, values)).rows;
    };
    const auditRows = (org: string) =>
      rows(`SELECT action, "targetId" FROM platform_audit_logs WHERE "organizationId"=$1`, [org]);

    beforeAll(async () => {
      assertDisposableRlsDatabase(ownerUrl);
      assertDisposableRlsDatabase(runtimeUrl);
      await c.connect();
      await c.query("SELECT set_config('app.is_platform_admin','true',false)");
      for (const org of [owned, noOwner]) {
        await c.query(
          `INSERT INTO organizations (id,slug,"legalName","displayName",status,"deploymentMode",vertical,"seatLimit","requireApprovalAuthenticator","createdAt","updatedAt") VALUES ($1,$1,$1,$1,'ACTIVE','SHARED','PHARMACY',50,false,now(),now())`,
          [org]
        );
        await c.query(
          `INSERT INTO organization_departments (id,"organizationId",key,name,"updatedAt") VALUES ($1,$2,'Pharmacy','Pharmacy',now())`,
          [`${org}_dep`, org]
        );
        for (const [key, system] of [
          ['owner', true],
          ['plain', false],
          ['access', false],
        ] as const)
          await c.query(
            `INSERT INTO organization_roles (id,"organizationId",key,name,"isSystem","updatedAt") VALUES ($1,$2,$3,$3,$4,now())`,
            [`${org}_role_${key}`, org, key, system]
          );
        await c.query(
          `INSERT INTO organization_role_permissions (id,"organizationId","organizationRoleId",capability,effect) VALUES ($1,$2,$3,'admin:access','ALLOW')`,
          [`${org}_rp`, org, `${org}_role_access`]
        );
      }
      const member = (key: string, org: string, role: string, roleKey: string, status = 'ACTIVE') =>
        c.query(
          `INSERT INTO users (id,"organizationId","organizationRoleId",name,email,department,title,role,status,"updatedAt") VALUES ($1,$2,$3,$4,lower($1),'Pharmacy','Staff',$5::"Role",$6::"UserStatus",now())`,
          [id(key), org, `${org}_role_${roleKey}`, key, role, status]
        );
      await member('owner', owned, 'ADMIN', 'owner');
      await member('adminPlain', owned, 'ADMIN', 'plain');
      await member('byRole', owned, 'EMPLOYEE', 'access');
      await member('byException', owned, 'EMPLOYEE', 'plain');
      await member('inactive', owned, 'EMPLOYEE', 'access', 'INACTIVE');
      await member('nothing', owned, 'EMPLOYEE', 'plain');
      await member('lonelyAdmin', noOwner, 'ADMIN', 'plain');
      await c.query(
        `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"expiresAt","updatedAt") VALUES ($1,$2,$3,'admin:access','ALLOW','fixture',$4,now())`,
        [id('ex'), owned, id('byException'), future]
      );
    }, 60_000);

    afterAll(async () => {
      await c.query("SELECT set_config('app.is_platform_admin','true',false)");
      for (const org of [owned, noOwner]) {
        await c.query(`DELETE FROM organizations WHERE id=$1`, [org]).catch(() => {});
      }
      await c.end();
    });

    const list = async (actor: string, supportSession = false) => {
      const { listConvertedBranchAccess } = await import('@/lib/team/converted-branch-access');
      const { createTenantDb } = await import('@/lib/tenancy/scoped-db');
      return listConvertedBranchAccess(createTenantDb(owned, id(actor)), {
        organizationId: owned,
        actorId: id(actor),
        supportSession,
      });
    };

    it('shows the owner active non-admin members holding admin:access, with any expiry', async () => {
      const review = await list('owner');
      expect(
        review.withoutBranchLimit.map((m) => [m.userId, m.expiresAt?.getTime() ?? null])
      ).toEqual([
        [id('byException'), future.getTime()],
        [id('byRole'), null],
      ]);
      // Administrators, owners, inactive members and members without the access are not listed.
      expect(review.converted).toEqual([]);
    });

    it('shows nobody anything unless the viewer is the owner, and nothing in a support session', async () => {
      for (const actor of ['adminPlain', 'byRole', 'nothing'])
        expect(await list(actor)).toEqual({ converted: [], withoutBranchLimit: [] });
      expect(await list('owner', true)).toEqual({ converted: [], withoutBranchLimit: [] });
    });

    it('writes one support audit row for an organisation with no owner, once only', async () => {
      const { reportOrganisationWithoutOwner, NO_OWNER_REVIEW_AUDIT_ACTION } =
        await import('@/lib/team/converted-branch-access');
      const { createTenantDb, withPlatformDb } = await import('@/lib/tenancy/scoped-db');
      const run = (org: string, who: string) =>
        withPlatformDb((platformDb) =>
          reportOrganisationWithoutOwner(createTenantDb(org, id(who)), platformDb, org)
        );
      expect(await run(owned, 'owner')).toBe(false);
      expect(await auditRows(owned)).toEqual([]);
      expect(await run(noOwner, 'lonelyAdmin')).toBe(true);
      expect(await run(noOwner, 'lonelyAdmin')).toBe(false);
      expect(await auditRows(noOwner)).toEqual([
        { action: NO_OWNER_REVIEW_AUDIT_ACTION, targetId: noOwner },
      ]);
    });
  }
);
