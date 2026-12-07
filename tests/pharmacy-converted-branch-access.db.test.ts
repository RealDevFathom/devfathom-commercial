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
      // OW3: converted administrators (one on leave), one skipped for a wildcard deny, a
      // demotion target given the grant by the owner, and an owner-kept grant.
      await member('convAdmin', owned, 'ADMIN', 'plain');
      await member('convOnLeave', owned, 'ADMIN', 'plain', 'ON_LEAVE');
      await member('denyAdmin', owned, 'ADMIN', 'plain');
      await member('ownerGiven', owned, 'ADMIN', 'plain');
      await member('keepMe', owned, 'ADMIN', 'plain');
      await member('denyExactAdmin', owned, 'ADMIN', 'plain');
      await member('expiredRowAdmin', owned, 'ADMIN', 'plain');
      await member('cashierX', owned, 'EMPLOYEE', 'plain');
      await c.query(
        `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"expiresAt","updatedAt") VALUES ($1,$2,$3,'admin:access','ALLOW','fixture',$4,now())`,
        [id('ex'), owned, id('byException'), future]
      );
      const grant = (key: string, reason: string, createdBy: string | null) =>
        c.query(
          `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"createdById","updatedAt") VALUES ($1,$2,$3,'pharmacy:all-branches','ALLOW',$4,$5,now())`,
          [id(`g_${key}`), owned, id(key), reason, createdBy]
        );
      const CONVERTED =
        'Converted from administrator branch exception on 2026-12-07; owner to review';
      await grant('convAdmin', CONVERTED, null);
      await grant('convOnLeave', CONVERTED, null);
      await grant('keepMe', CONVERTED, null);
      await grant('ownerGiven', 'Ticked on the team screen', id('owner'));
      await c.query(
        `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"updatedAt") VALUES ($1,$2,$3,'*','DENY','fixture',now())`,
        [id('deny_star'), owned, id('denyAdmin')]
      );
      // Skipped by the conversion too: an exact DENY of the grant, and an expired row that existed.
      await c.query(
        `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"updatedAt") VALUES ($1,$2,$3,'pharmacy:all-branches','DENY','fixture',now())`,
        [id('deny_exact'), owned, id('denyExactAdmin')]
      );
      await c.query(
        `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"expiresAt","updatedAt") VALUES ($1,$2,$3,'pharmacy:all-branches','ALLOW','fixture',now() - interval '1 day',now())`,
        [id('expired_row'), owned, id('expiredRowAdmin')]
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
      expect(review.converted.map((m) => m.userId).sort()).toEqual(
        [id('convAdmin'), id('convOnLeave'), id('keepMe')].sort()
      );
    });

    it('lists converted administrators on leave, and the ones skipped for a wildcard deny with the reason', async () => {
      const review = await list('owner');
      expect(review.converted.map((m) => m.userId)).toContain(id('convOnLeave'));
      const { NOT_CONVERTED_DENY_REASON, NOT_CONVERTED_EXISTING_ROW_REASON } =
        await import('@/lib/team/converted-branch-access');
      const byUser = Object.fromEntries(review.notConverted.map((m) => [m.userId, m.reason]));
      expect(Object.keys(byUser).sort()).toEqual(
        [id('denyAdmin'), id('denyExactAdmin'), id('expiredRowAdmin')].sort()
      );
      expect(byUser[id('denyAdmin')]).toBe(NOT_CONVERTED_DENY_REASON);
      expect(byUser[id('denyExactAdmin')]).toBe(NOT_CONVERTED_DENY_REASON);
      expect(byUser[id('expiredRowAdmin')]).toBe(NOT_CONVERTED_EXISTING_ROW_REASON);
    });

    it('shows nobody anything unless the viewer is the owner, and nothing in a support session', async () => {
      const nothing = { converted: [], notConverted: [], withoutBranchLimit: [] };
      for (const actor of ['adminPlain', 'byRole', 'nothing'])
        expect(await list(actor)).toEqual(nothing);
      expect(await list('owner', true)).toEqual(nothing);
    });

    const overrideOf = async (key: string) =>
      rows(
        `SELECT reason, "createdById" FROM user_permission_overrides WHERE "userId"=$1 AND capability='pharmacy:all-branches'`,
        [id(key)]
      );
    const auditOf = (action: string, target: string) =>
      rows(
        `SELECT action, "actorId", metadata FROM audit_logs WHERE "organizationId"=$1 AND action=$2 AND "targetId"=$3`,
        [owned, action, id(target)]
      );

    it('removes only a converted grant when its holder is moved away from ADMIN, in the same transaction, with an audit row', async () => {
      const { guardPharmacyAccessChanges } = await import('@/lib/team/pharmacy-access-guard');
      const { CONVERTED_GRANT_REMOVED_AUDIT_ACTION } = await import('@/lib/team/converted-grant');
      const { withTenantDb } = await import('@/lib/tenancy/scoped-db');
      const demote = (key: string, fail = false) =>
        withTenantDb(
          owned,
          (db) =>
            guardPharmacyAccessChanges(
              db,
              {
                organizationId: owned,
                actor: { kind: 'system', source: 'PLATFORM' },
                targetIds: [id(key)],
                pinVerified: false,
                action: 'test.demote',
                describe: (name: string) => `Demoted ${name}`,
                mode: 'role',
              },
              async () => {
                await db.user.update({ where: { id: id(key) }, data: { role: 'EMPLOYEE' } });
                if (fail) throw new Error('rollback');
                return { targetIds: [id(key)], value: null };
              }
            ),
          { userId: id('owner') }
        );
      // A failed demotion leaves the grant alone: the removal shares its transaction.
      await expect(demote('convAdmin', true)).rejects.toThrow('rollback');
      expect(await overrideOf('convAdmin')).toHaveLength(1);

      await demote('convAdmin');
      expect(await overrideOf('convAdmin')).toEqual([]);
      const audit = await auditOf(CONVERTED_GRANT_REMOVED_AUDIT_ACTION, 'convAdmin');
      expect(audit).toHaveLength(1);
      expect(audit[0].metadata).toMatchObject({
        role: { before: 'ADMIN', after: 'EMPLOYEE' },
        removed: 1,
      });

      // An owner-given grant is never removed automatically.
      await demote('ownerGiven');
      expect(await overrideOf('ownerGiven')).toHaveLength(1);
      expect(await auditOf(CONVERTED_GRANT_REMOVED_AUDIT_ACTION, 'ownerGiven')).toEqual([]);
    });

    it('lets only the owner keep converted access: it leaves the list, is audited, and then survives demotion', async () => {
      const { keepConvertedBranchAccess } = await import('@/lib/team/converted-branch-access');
      const { CONVERTED_GRANT_KEPT_AUDIT_ACTION, KEPT_BRANCH_ACCESS_REASON } =
        await import('@/lib/team/converted-grant');
      const { createTenantDb } = await import('@/lib/tenancy/scoped-db');
      const keep = (actor: string, user: string, supportSession = false) =>
        keepConvertedBranchAccess(createTenantDb(owned, id(actor)), {
          organizationId: owned,
          actorId: id(actor),
          userId: id(user),
          supportSession,
        });
      await expect(keep('adminPlain', 'keepMe')).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(keep('owner', 'keepMe', true)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      // The owner can never keep (or approve) their own record: an explicit refusal.
      await expect(keep('owner', 'owner')).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: expect.stringContaining('your own'),
      });
      expect(await keep('owner', 'cashierX')).toBe(false);
      expect(await keep('owner', 'keepMe')).toBe(true);
      expect(await overrideOf('keepMe')).toEqual([
        { reason: KEPT_BRANCH_ACCESS_REASON, createdById: id('owner') },
      ]);
      expect(await auditOf(CONVERTED_GRANT_KEPT_AUDIT_ACTION, 'keepMe')).toHaveLength(1);
      expect((await list('owner')).converted.map((m) => m.userId)).not.toContain(id('keepMe'));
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
