// @vitest-environment node
/**
 * G838: every path that sets a member's role needs `team:setRole`, on real tables, as the
 * restricted runtime role with forced row-level security. A non-owner with `admin:access` but
 * an explicit DENY (or no grant) of `team:setRole` is refused on each path; the owner succeeds.
 * Skipped (never silently passed) without the database URLs.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { assertDisposableRlsDatabase } from './disposable-rls-database';
import type { TRPCContext } from '@/server/trpc';

vi.mock('server-only', () => ({}));

const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL ?? '';
const runtimeUrl = process.env.TEST_DATABASE_URL ?? '';
if (runtimeUrl) process.env.DATABASE_URL = runtimeUrl;
vi.mock('@/server/audit', async () => {
  const actual = await vi.importActual<typeof import('@/server/audit')>('@/server/audit');
  return { ...actual, recordTrpcAudit: vi.fn() };
});
vi.mock('@/lib/email', async () => {
  const actual = await vi.importActual<typeof import('@/lib/email')>('@/lib/email');
  return { ...actual, sendEmail: vi.fn(async () => ({ ok: true })) };
});

const prefix = `ga_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
const id = (key: string) => `${prefix}_${key}`;
const org = id('org');
const PIN = '2468';

type Member = {
  key: string;
  role: 'ADMIN' | 'EMPLOYEE';
  template: string;
  pin?: boolean;
};
const MEMBERS: Member[] = [
  { key: 'owner', role: 'ADMIN', template: 'owner', pin: true },
  // admin:access through the ADMIN base role, but an explicit DENY of team:setRole.
  { key: 'denied', role: 'ADMIN', template: 'manager' },
  // admin:access by personal exception only: team:setRole is never granted.
  { key: 'ungranted', role: 'EMPLOYEE', template: 'cashier' },
  { key: 'cashier', role: 'EMPLOYEE', template: 'cashier' },
  { key: 'cashier2', role: 'EMPLOYEE', template: 'cashier' },
  { key: 'cashier3', role: 'EMPLOYEE', template: 'cashier' },
];
const member = (key: string) => MEMBERS.find((candidate) => candidate.key === key)!;

(ownerUrl && runtimeUrl ? describe : describe.skip)(
  'G838 role-granting authority under the restricted PostgreSQL runtime role',
  () => {
    const c = new pg.Client({ connectionString: ownerUrl });
    let context: (who: string) => TRPCContext;
    let admin: (
      who: string
    ) => ReturnType<
      (typeof import('@/server/routers/organization-admin'))['organizationAdminRouter']['createCaller']
    >;
    let team: (
      who: string
    ) => ReturnType<(typeof import('@/server/routers/team'))['teamRouter']['createCaller']>;

    async function rows(sql: string, values: unknown[] = []) {
      await c.query("SELECT set_config('app.is_platform_admin','true',false)");
      return (await c.query(sql, values)).rows;
    }
    const userRow = async (who: string) =>
      (await rows(`SELECT role FROM users WHERE id=$1`, [id(who)]))[0];

    beforeAll(async () => {
      assertDisposableRlsDatabase(ownerUrl);
      assertDisposableRlsDatabase(runtimeUrl);
      const { PHARMACY_ROLE_TEMPLATES } = await import('@/lib/vertical-catalog');
      const { hashOperatorCredential } = await import('@/lib/restaurant/operator-credentials');
      await c.connect();
      await c.query("SELECT set_config('app.is_platform_admin','true',false)");
      await c.query(
        `INSERT INTO organizations (id,slug,"legalName","displayName",status,"deploymentMode",vertical,"seatLimit","requireApprovalAuthenticator","createdAt","updatedAt") VALUES ($1,$1,$1,$1,'ACTIVE','SHARED','PHARMACY',50,false,now(),now())`,
        [org]
      );
      await c.query(
        `INSERT INTO organization_departments (id,"organizationId",key,name,"updatedAt") VALUES ($1,$2,'Pharmacy','Pharmacy',now()), ($3,$2,'COUNTER','Counter',now())`,
        [`${org}_dep`, org, `${org}_dep_counter`]
      );
      for (const template of PHARMACY_ROLE_TEMPLATES) {
        const roleId = `${org}_role_${template.key}`;
        await c.query(
          `INSERT INTO organization_roles (id,"organizationId",key,name,"isSystem","updatedAt") VALUES ($1,$2,$3,$4,true,now())`,
          [roleId, org, template.key, template.name]
        );
        for (const [index, capability] of template.capabilities.entries())
          await c.query(
            `INSERT INTO organization_role_permissions (id,"organizationId","organizationRoleId",capability,effect) VALUES ($1,$2,$3,$4,'ALLOW')`,
            [`${roleId}_${index}`, org, roleId, capability]
          );
      }
      for (const m of MEMBERS) {
        await c.query(
          `INSERT INTO users (id,"organizationId","organizationRoleId",name,email,department,title,role,status,"updatedAt") VALUES ($1,$2,$3,$1,$1,'Pharmacy','Staff',$4,'ACTIVE',now())`,
          [id(m.key), org, `${org}_role_${m.template}`, m.role]
        );
        if (m.pin) {
          await c.query(
            `INSERT INTO restaurant_staff_profiles (id,"organizationId","userId","displayName",status,"updatedAt") VALUES ($1,$2,$3,$3,'ACTIVE',now())`,
            [id(`staff_${m.key}`), org, id(m.key)]
          );
          await c.query(
            `INSERT INTO restaurant_operator_credentials (id,"organizationId","staffProfileId",type,"credentialHash","updatedAt") VALUES ($1,$2,$3,'PIN',$4,now())`,
            [
              id(`pin_${m.key}`),
              org,
              id(`staff_${m.key}`),
              await hashOperatorCredential('PIN', PIN),
            ]
          );
        }
      }
      const overrides: [string, string, string, string][] = [
        ['denied_deny', 'denied', 'team:setRole', 'DENY'],
        ['ungranted_admin', 'ungranted', 'admin:access', 'ALLOW'],
      ];
      for (const [key, who, capability, effect] of overrides) {
        await c.query(
          `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"updatedAt") VALUES ($1,$2,$3,$4,$5,'fixture',now())`,
          [id(key), org, id(who), capability, effect]
        );
      }
      await c.query("SELECT set_config('app.is_platform_admin','false',false)");

      const { organizationAdminRouter } = await import('@/server/routers/organization-admin');
      const { teamRouter } = await import('@/server/routers/team');
      const { createTenantDb } = await import('@/lib/tenancy/scoped-db');
      context = (who) => {
        const m = member(who);
        return {
          db: createTenantDb(org, id(who)),
          entitlements: {
            organizationId: org,
            vertical: 'PHARMACY',
            enabledModules: ['pharmacy-core'],
            activeSeats: 3,
            seatLimit: 50,
            modules: [],
            limits: {},
          },
          session: {
            expires: 'later',
            user: {
              id: id(who),
              organizationId: org,
              role: m.role,
              department: 'Pharmacy',
              status: 'ACTIVE',
            },
          },
          organization: { id: org },
          support: null,
          requestMeta: { ip: null, userAgent: null },
          audit: { detail: {} },
        } as unknown as TRPCContext;
      };
      admin = (who) => organizationAdminRouter.createCaller(context(who));
      team = (who) => teamRouter.createCaller(context(who));
    }, 120_000);

    afterAll(async () => {
      await c.query("SELECT set_config('app.is_platform_admin','true',false)");
      await c.query(`DELETE FROM audit_logs WHERE "organizationId"=$1`, [org]).catch(() => {});
      await c.query(`DELETE FROM organizations WHERE id=$1`, [org]).catch(() => {});
      await c.end();
    });

    it('runs as a role that cannot bypass row-level security', async () => {
      const { createTenantDb } = await import('@/lib/tenancy/scoped-db');
      const flags = await createTenantDb(org, id('owner')).$queryRawUnsafe<
        { rolsuper: boolean; rolbypassrls: boolean }[]
      >('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user');
      expect(flags).toEqual([{ rolsuper: false, rolbypassrls: false }]);
    });

    describe.each(['denied', 'ungranted'])('%s: admin access without team:setRole', (who) => {
      it('is refused by updateMember changing a base role', async () => {
        await expect(
          admin(who).updateMember({
            id: id('cashier'),
            department: 'COUNTER',
            title: 'Staff',
            role: 'HR',
            status: 'ACTIVE',
            organizationRoleId: `${org}_role_cashier`,
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect((await userRow('cashier')).role).toBe('EMPLOYEE');
      });

      it('is refused by createMember', async () => {
        await expect(
          admin(who).createMember({
            name: 'New Person',
            email: `${id(`new_${who}`)}@example.test`,
            password: 'Temporary-123456',
            title: 'Cashier',
            role: 'EMPLOYEE',
            department: 'COUNTER',
            organizationRoleId: null,
            branchIds: [],
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(
          await rows(`SELECT id FROM users WHERE email=$1`, [`${id(`new_${who}`)}@example.test`])
        ).toEqual([]);
      });

      it('is refused by team.inviteMember with a role', async () => {
        await expect(
          team(who).inviteMember({
            name: 'Invited Person',
            email: `${id(`inv_${who}`)}@example.test`,
            role: 'EMPLOYEE',
            organizationRoleId: `${org}_role_cashier`,
            department: 'COUNTER',
            title: 'Staff',
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(
          await rows(`SELECT id FROM users WHERE email=$1`, [`${id(`inv_${who}`)}@example.test`])
        ).toEqual([]);
      });

      it('is refused by setMemberSubRole and writes no exception', async () => {
        await expect(
          admin(who).setMemberSubRole({
            userId: id('cashier2'),
            subRoleKey: 'receive-stock',
            ticked: true,
            pin: PIN,
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(
          await rows(`SELECT 1 FROM user_permission_overrides WHERE "userId"=$1`, [id('cashier2')])
        ).toEqual([]);
      });

      it('is refused by applyMemberRoleTemplate and keeps the member’s role', async () => {
        await expect(
          admin(who).applyMemberRoleTemplate({
            userId: id('cashier3'),
            roleKey: 'pharmacist',
            pin: PIN,
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        const [row] = await rows(
          `SELECT r.key FROM users u JOIN organization_roles r ON r.id=u."organizationRoleId" WHERE u.id=$1`,
          [id('cashier3')]
        );
        expect(row.key).toBe('cashier');
      });
    });

    describe('the owner', () => {
      it('changes a member’s role through updateMember', async () => {
        await admin('owner').updateMember({
          id: id('cashier'),
          department: 'COUNTER',
          title: 'Staff',
          role: 'HR',
          status: 'ACTIVE',
          organizationRoleId: `${org}_role_cashier`,
          pin: PIN,
        });
        expect((await userRow('cashier')).role).toBe('HR');
      });

      it('creates a member', async () => {
        const email = `${id('new_owner')}@example.test`;
        await admin('owner').createMember({
          name: 'New Person',
          email,
          password: 'Temporary-123456',
          title: 'Cashier',
          role: 'EMPLOYEE',
          department: 'COUNTER',
          organizationRoleId: null,
          branchIds: [],
          pin: PIN,
        });
        expect(await rows(`SELECT id FROM users WHERE email=$1`, [email])).toHaveLength(1);
      });

      it('invites a member with a role', async () => {
        const email = `${id('inv_owner')}@example.test`;
        await team('owner').inviteMember({
          name: 'Invited Person',
          email,
          role: 'EMPLOYEE',
          organizationRoleId: `${org}_role_cashier`,
          department: 'COUNTER',
          title: 'Staff',
          pin: PIN,
        });
        expect(await rows(`SELECT id FROM users WHERE email=$1`, [email])).toHaveLength(1);
      });

      it('ticks a sub-role through setMemberSubRole', async () => {
        const result = await admin('owner').setMemberSubRole({
          userId: id('cashier2'),
          subRoleKey: 'receive-stock',
          ticked: true,
          pin: PIN,
        });
        expect(result.changed).toEqual(['receive-stock']);
      });

      it('applies a ready-made role through applyMemberRoleTemplate', async () => {
        await admin('owner').applyMemberRoleTemplate({
          userId: id('cashier3'),
          roleKey: 'pharmacist',
          pin: PIN,
        });
        const [row] = await rows(
          `SELECT r.key FROM users u JOIN organization_roles r ON r.id=u."organizationRoleId" WHERE u.id=$1`,
          [id('cashier3')]
        );
        expect(row.key).toBe('pharmacist');
      });
    });
  }
);
