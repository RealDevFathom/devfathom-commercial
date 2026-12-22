// @vitest-environment node
/**
 * OW5: the decided behaviour for a role-ADMIN user with no organisation role who holds a converted
 * all-branches grant the owner has not kept. On a Group B path (medicine setup and the like) they
 * are refused at a branch they are not assigned to, with the plain "waiting for the owner" refusal,
 * admitted at an assigned branch, and admitted at the unassigned branch once the owner presses
 * "Keep access". Real tables, restricted runtime role, forced row-level security. Skipped (never
 * silently passed) without the database URLs.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { assertDisposableRlsDatabase } from './disposable-rls-database';

vi.mock('server-only', () => ({}));

const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL ?? '';
const runtimeUrl = process.env.TEST_DATABASE_URL ?? '';
if (runtimeUrl) process.env.DATABASE_URL = runtimeUrl;

const prefix = `gb_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
const id = (key: string) => `${prefix}_${key}`;
const org = id('org');
const CONVERTED = 'Converted from administrator branch exception on 2026-12-07; owner to review';

(ownerUrl && runtimeUrl ? describe : describe.skip)(
  'OW5 unkept converted grant on a Group B path',
  () => {
    const c = new pg.Client({ connectionString: ownerUrl });

    beforeAll(async () => {
      assertDisposableRlsDatabase(ownerUrl);
      assertDisposableRlsDatabase(runtimeUrl);
      await c.connect();
      await c.query("SELECT set_config('app.is_platform_admin','true',false)");
      await c.query(
        `INSERT INTO organizations (id,slug,"legalName","displayName",status,"deploymentMode",vertical,"seatLimit","requireApprovalAuthenticator","createdAt","updatedAt") VALUES ($1,$1,$1,$1,'ACTIVE','SHARED','PHARMACY',50,false,now(),now())`,
        [org]
      );
      await c.query(
        `INSERT INTO organization_departments (id,"organizationId",key,name,"updatedAt") VALUES ($1,$2,'Pharmacy','Pharmacy',now())`,
        [id('dep'), org]
      );
      await c.query(
        `INSERT INTO organization_roles (id,"organizationId",key,name,"isSystem","updatedAt") VALUES ($1,$2,'owner','owner',true,now())`,
        [id('role_owner'), org]
      );
      await c.query(
        `INSERT INTO organization_role_permissions (id,"organizationId","organizationRoleId",capability,effect) VALUES ($1,$2,$3,'*','ALLOW')`,
        [id('rp_owner'), org, id('role_owner')]
      );
      // The owner has the system Owner role; the converted person has NO organisation role.
      await c.query(
        `INSERT INTO users (id,"organizationId","organizationRoleId",name,email,department,title,role,status,"updatedAt") VALUES ($1,$2,$3,'owner',lower($1),'Pharmacy','Staff','ADMIN'::"Role",'ACTIVE'::"UserStatus",now())`,
        [id('owner'), org, id('role_owner')]
      );
      await c.query(
        `INSERT INTO users (id,"organizationId","organizationRoleId",name,email,department,title,role,status,"updatedAt") VALUES ($1,$2,NULL,'legacy',lower($1),'Pharmacy','Staff','ADMIN'::"Role",'ACTIVE'::"UserStatus",now())`,
        [id('legacy'), org]
      );
      for (const key of ['assigned', 'other'])
        await c.query(
          `INSERT INTO pharmacy_branches (id,"organizationId",code,name,"addressLine",city,"provinceCode","updatedAt") VALUES ($1,$2,$3,$3,'Fixture street','Lahore','PB',now())`,
          [id(key), org, key]
        );
      await c.query(
        `INSERT INTO pharmacy_branch_assignments (id,"organizationId","branchId","userId",active,"updatedAt") VALUES ($1,$2,$3,$4,true,now())`,
        [id('asg'), org, id('assigned'), id('legacy')]
      );
      await c.query(
        `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"updatedAt") VALUES ($1,$2,$3,'pharmacy:all-branches','ALLOW',$4,now())`,
        [id('grant'), org, id('legacy'), CONVERTED]
      );
    }, 60_000);

    afterAll(async () => {
      await c.query("SELECT set_config('app.is_platform_admin','true',false)");
      await c.query(`DELETE FROM organizations WHERE id=$1`, [org]).catch(() => {});
      await c.end();
    });

    it('refuses at an unassigned branch, admits at an assigned one, and admits everywhere after the owner keeps the grant', async () => {
      const { requireAdmittedBranch } = await import('@/server/pharmacy-access');
      const { CONVERTED_ACCESS_AWAITING_OWNER_REFUSAL } =
        await import('@/lib/pharmacy/branch-admission');
      const { keepConvertedBranchAccess } = await import('@/lib/team/converted-branch-access');
      const { createTenantDb } = await import('@/lib/tenancy/scoped-db');
      const db = createTenantDb(org, id('legacy'));
      const ctx = {
        db,
        entitlements: { organizationId: org },
        session: { user: { id: id('legacy'), organizationId: org } },
      } as unknown as Parameters<typeof requireAdmittedBranch>[0];

      await expect(requireAdmittedBranch(ctx, id('other'))).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: CONVERTED_ACCESS_AWAITING_OWNER_REFUSAL,
      });
      await expect(requireAdmittedBranch(ctx, id('assigned'))).resolves.toBeUndefined();
      // The waiting text is only for an active branch they would otherwise reach: an unknown or an
      // inactive branch gets the ordinary refusal.
      await c.query(
        `INSERT INTO pharmacy_branches (id,"organizationId",code,name,"addressLine",city,"provinceCode",active,"updatedAt") VALUES ($1,$2,'closed','closed','Fixture street','Lahore','PB',false,now())`,
        [id('closed'), org]
      );
      for (const branch of [id('closed'), id('never-existed')])
        await expect(requireAdmittedBranch(ctx, branch)).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message:
            'This branch is outside your access. Ask the pharmacy owner to assign you to it.',
        });

      expect(
        await keepConvertedBranchAccess(createTenantDb(org, id('owner')), {
          organizationId: org,
          actorId: id('owner'),
          userId: id('legacy'),
          supportSession: false,
        })
      ).toBe(true);

      await expect(requireAdmittedBranch(ctx, id('other'))).resolves.toBeUndefined();
      await expect(requireAdmittedBranch(ctx, id('assigned'))).resolves.toBeUndefined();
    });
  }
);
