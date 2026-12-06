// @vitest-environment node
/**
 * OW1: the all-branches grant, on real tables, as the restricted runtime role with forced
 * row-level security. Only the owner gives or takes it away (owner-only, fresh PIN, audit row
 * in the same transaction, never in a support session), and `branchReach` answers from
 * the same rows. Skipped (never silently passed) without the database URLs.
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

const prefix = `ab_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
const id = (key: string) => `${prefix}_${key}`;
const orgA = id('a');
const orgB = id('b');
const PIN = '2468';

type Member = {
  key: string;
  org: string;
  role: 'ADMIN' | 'EMPLOYEE';
  template: string;
  pin?: boolean;
  status?: string;
};
const MEMBERS: Member[] = [
  { key: 'owner', org: orgA, role: 'ADMIN', template: 'owner', pin: true },
  { key: 'owner2', org: orgA, role: 'ADMIN', template: 'owner', pin: true },
  // An administrator without the owner's `*`.
  { key: 'manager', org: orgA, role: 'ADMIN', template: 'manager', pin: true },
  // Administrator access through a personal exception only.
  { key: 'exadmin', org: orgA, role: 'EMPLOYEE', template: 'cashier' },
  // OW2: holds the grant and can open the team screen, but is not the owner.
  { key: 'holder', org: orgA, role: 'EMPLOYEE', template: 'cashier', pin: true },
  { key: 'cashier', org: orgA, role: 'EMPLOYEE', template: 'cashier' },
  { key: 'cashier2', org: orgA, role: 'EMPLOYEE', template: 'cashier' },
  { key: 'denied', org: orgA, role: 'EMPLOYEE', template: 'cashier' },
  { key: 'gone', org: orgA, role: 'EMPLOYEE', template: 'cashier', status: 'INACTIVE' },
  { key: 'ownerb', org: orgB, role: 'ADMIN', template: 'owner', pin: true },
  { key: 'cashierb', org: orgB, role: 'EMPLOYEE', template: 'cashier' },
];
const member = (key: string) => MEMBERS.find((candidate) => candidate.key === key)!;
const SUB_ROLE = 'all-branches';
const ACTION = 'pharmacy:all-branches';

(ownerUrl && runtimeUrl ? describe : describe.skip)(
  'OW1 the all-branches grant under the restricted PostgreSQL runtime role',
  () => {
    const c = new pg.Client({ connectionString: ownerUrl });
    let context: (who: string) => TRPCContext;
    let admin: (
      who: string
    ) => ReturnType<
      (typeof import('@/server/routers/organization-admin'))['organizationAdminRouter']['createCaller']
    >;

    async function rows(sql: string, values: unknown[] = []) {
      await c.query("SELECT set_config('app.is_platform_admin','true',false)");
      return (await c.query(sql, values)).rows;
    }
    const overrides = (who: string) =>
      rows(
        `SELECT capability, effect FROM user_permission_overrides WHERE "userId"=$1 AND capability=$2`,
        [id(who), ACTION]
      );
    const audits = (who: string) =>
      rows(
        `SELECT action, "actorId", metadata FROM audit_logs WHERE "targetId"=$1 AND action='organizationAdmin.setMemberSubRole' AND metadata->>'subRole'='all-branches' ORDER BY "createdAt", id`,
        [id(who)]
      );
    const strikes = async (who: string) =>
      (
        await rows(`SELECT "failedAttempts" FROM restaurant_operator_credentials WHERE id=$1`, [
          id(`pin_${who}`),
        ])
      )[0].failedAttempts as number;
    async function reach(org: string, who: string, as = who) {
      const { branchReach } = await import('@/lib/pharmacy/branch-admission');
      const { createTenantDb } = await import('@/lib/tenancy/scoped-db');
      const found = await branchReach(createTenantDb(org, id(as)), {
        organizationId: org,
        actorId: id(who),
      });
      return found.organisationWide
        ? ({ kind: 'all', branchIds: found.branchIds } as const)
        : ({ kind: 'assigned', branchIds: found.branchIds } as const);
    }
    const tick = (editor: string, target: string, ticked: boolean, pin: string | null = PIN) =>
      admin(editor).setMemberSubRole({
        userId: id(target),
        subRoleKey: SUB_ROLE,
        ticked,
        ...(pin === null ? {} : { pin }),
      });

    beforeAll(async () => {
      assertDisposableRlsDatabase(ownerUrl);
      assertDisposableRlsDatabase(runtimeUrl);
      const { PHARMACY_ROLE_TEMPLATES } = await import('@/lib/vertical-catalog');
      const { hashOperatorCredential } = await import('@/lib/restaurant/operator-credentials');
      await c.connect();
      await c.query("SELECT set_config('app.is_platform_admin','true',false)");
      for (const org of [orgA, orgB]) {
        await c.query(
          `INSERT INTO organizations (id,slug,"legalName","displayName",status,"deploymentMode",vertical,"seatLimit","requireApprovalAuthenticator","createdAt","updatedAt") VALUES ($1,$1,$1,$1,'ACTIVE','SHARED','PHARMACY',50,false,now(),now())`,
          [org]
        );
        await c.query(
          `INSERT INTO organization_departments (id,"organizationId",key,name,"updatedAt") VALUES ($1,$2,'Pharmacy','Pharmacy',now())`,
          [`${org}_dep`, org]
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
        for (const [key, active] of [
          ['br1', true],
          ['br2', true],
          ['brOff', false],
        ] as const)
          await c.query(
            `INSERT INTO pharmacy_branches (id,"organizationId",code,name,"addressLine",city,"provinceCode",active,"updatedAt") VALUES ($1,$2,$1,$1,'Synthetic','Lahore','PB',$3,now())`,
            [`${org}_${key}`, org, active]
          );
      }
      for (const m of MEMBERS) {
        await c.query(
          `INSERT INTO users (id,"organizationId","organizationRoleId",name,email,department,title,role,status,"updatedAt") VALUES ($1,$2,$3,$1,$1,'Pharmacy','Staff',$4,$5,now())`,
          [id(m.key), m.org, `${m.org}_role_${m.template}`, m.role, m.status ?? 'ACTIVE']
        );
        if (m.pin) {
          await c.query(
            `INSERT INTO restaurant_staff_profiles (id,"organizationId","userId","displayName",status,"updatedAt") VALUES ($1,$2,$3,$3,'ACTIVE',now())`,
            [id(`staff_${m.key}`), m.org, id(m.key)]
          );
          await c.query(
            `INSERT INTO restaurant_operator_credentials (id,"organizationId","staffProfileId",type,"credentialHash","updatedAt") VALUES ($1,$2,$3,'PIN',$4,now())`,
            [
              id(`pin_${m.key}`),
              m.org,
              id(`staff_${m.key}`),
              await hashOperatorCredential('PIN', PIN),
            ]
          );
        }
      }
      await c.query(
        `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"updatedAt") VALUES ($1,$2,$3,'admin:access','ALLOW','fixture',now()), ($4,$2,$5,'pharmacy:*','DENY','fixture',now()), ($6,$2,$7,'admin:access','ALLOW','fixture',now()), ($8,$2,$7,$9,'ALLOW','fixture',now())`,
        [
          id('exadmin_admin'),
          orgA,
          id('exadmin'),
          id('denied_deny'),
          id('denied'),
          id('holder_admin'),
          id('holder'),
          id('holder_grant'),
          ACTION,
        ]
      );
      const assign = (key: string, org: string, branch: string, who: string, active: boolean) =>
        c.query(
          `INSERT INTO pharmacy_branch_assignments (id,"organizationId","branchId","userId",active,"updatedAt") VALUES ($1,$2,$3,$4,$5,now())`,
          [id(key), org, `${org}_${branch}`, id(who), active]
        );
      await assign('as1', orgA, 'br1', 'cashier', true);
      // An inactive assignment, and an active one to an inactive branch, never count.
      await assign('as2', orgA, 'br2', 'cashier', false);
      await assign('as3', orgA, 'brOff', 'cashier', true);
      await assign('as4', orgA, 'br2', 'manager', true);
      await assign('as5', orgA, 'br1', 'exadmin', true);
      await assign('as6', orgA, 'br1', 'denied', true);
      await assign('as7', orgA, 'br1', 'gone', true);
      await assign('as8', orgB, 'br1', 'cashierb', true);
      await c.query("SELECT set_config('app.is_platform_admin','false',false)");

      const { organizationAdminRouter } = await import('@/server/routers/organization-admin');
      const { createTenantDb } = await import('@/lib/tenancy/scoped-db');
      context = (who) => {
        const m = member(who);
        return {
          db: createTenantDb(m.org, id(who)),
          entitlements: {
            organizationId: m.org,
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
              organizationId: m.org,
              role: m.role,
              department: 'Pharmacy',
              status: 'ACTIVE',
            },
          },
          organization: { id: m.org },
          support: null,
          requestMeta: { ip: null, userAgent: null },
          audit: { detail: {} },
        } as unknown as TRPCContext;
      };
      admin = (who) => organizationAdminRouter.createCaller(context(who));
    }, 120_000);

    afterAll(async () => {
      await c.query("SELECT set_config('app.is_platform_admin','true',false)");
      for (const org of [orgA, orgB]) {
        await c.query(`DELETE FROM audit_logs WHERE "organizationId"=$1`, [org]).catch(() => {});
        await c.query(`DELETE FROM organizations WHERE id=$1`, [org]).catch(() => {});
      }
      await c.end();
    });

    it('runs as a role that cannot bypass row-level security', async () => {
      const { createTenantDb } = await import('@/lib/tenancy/scoped-db');
      const flags = await createTenantDb(orgA, id('owner')).$queryRawUnsafe<
        { rolsuper: boolean; rolbypassrls: boolean }[]
      >('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user');
      expect(flags).toEqual([{ rolsuper: false, rolbypassrls: false }]);
    });

    describe('who works at every branch, before any grant', () => {
      it('gives the owner every branch, and only assigned branches to everyone else', async () => {
        expect((await reach(orgA, 'owner')).kind).toBe('all');
        expect((await reach(orgA, 'owner2')).kind).toBe('all');
        // An administrator without `*`, and an admin:access holder, stay at their branches.
        expect(await reach(orgA, 'manager')).toEqual({
          kind: 'assigned',
          branchIds: [`${orgA}_br2`],
        });
        expect(await reach(orgA, 'exadmin')).toEqual({
          kind: 'assigned',
          branchIds: [`${orgA}_br1`],
        });
        // Inactive assignment and inactive branch never count.
        expect(await reach(orgA, 'cashier')).toEqual({
          kind: 'assigned',
          branchIds: [`${orgA}_br1`],
        });
        expect(await reach(orgA, 'cashier2')).toEqual({ kind: 'assigned', branchIds: [] });
      });

      it('gives an inactive person no reach, and never reaches across organisations', async () => {
        expect(await reach(orgA, 'gone')).toEqual({ kind: 'assigned', branchIds: [] });
        // Org A's database cannot see org B's person, whatever the ids say.
        expect(await reach(orgA, 'cashierb')).toEqual({ kind: 'assigned', branchIds: [] });
        expect(await reach(orgB, 'cashier', 'cashierb')).toEqual({
          kind: 'assigned',
          branchIds: [],
        });
        expect(await reach(orgB, 'cashierb')).toEqual({
          kind: 'assigned',
          branchIds: [`${orgB}_br1`],
        });
      });
    });

    describe('giving and taking it away', () => {
      it('lets the owner give it with a fresh PIN, writes the audit row, and covers new branches', async () => {
        await expect(tick('owner', 'cashier', true)).resolves.toMatchObject({
          changed: [SUB_ROLE],
        });
        expect(await overrides('cashier')).toEqual([{ capability: ACTION, effect: 'ALLOW' }]);
        const log = await audits('cashier');
        expect(log).toHaveLength(1);
        expect(log[0]).toMatchObject({
          actorId: id('owner'),
          metadata: { subRole: SUB_ROLE, ticked: true },
        });
        const canActAtBranch = (r: { branchIds: string[] }, b: string) => r.branchIds.includes(b);
        const granted = await reach(orgA, 'cashier');
        expect(granted.kind).toBe('all');
        // A branch created afterwards is covered with no further change.
        await rows(
          `INSERT INTO pharmacy_branches (id,"organizationId",code,name,"addressLine",city,"provinceCode","updatedAt") VALUES ($1,$2,$1,$1,'Synthetic','Lahore','PB',now())`,
          [id('brNew'), orgA]
        );
        expect(canActAtBranch(await reach(orgA, 'cashier'), id('brNew'))).toBe(true);
        expect(canActAtBranch(await reach(orgA, 'cashier2'), id('brNew'))).toBe(false);
      });

      it('gives the person nothing more than the reach: other sub-roles are untouched', async () => {
        expect(
          await rows(
            `SELECT capability FROM user_permission_overrides WHERE "userId"=$1 ORDER BY capability`,
            [id('cashier')]
          )
        ).toEqual([{ capability: ACTION }]);
      });

      it('lets the owner take it away, with another audit row', async () => {
        await tick('owner2', 'cashier', false);
        expect(await overrides('cashier')).toEqual([]);
        expect(await reach(orgA, 'cashier')).toEqual({
          kind: 'assigned',
          branchIds: [`${orgA}_br1`],
        });
        const log = await audits('cashier');
        expect(log).toHaveLength(2);
        expect(log[1]).toMatchObject({
          actorId: id('owner2'),
          metadata: { subRole: SUB_ROLE, ticked: false },
        });
      });

      it('refuses without the owner’s PIN or with a wrong one, and writes nothing', async () => {
        const before = await strikes('owner');
        await expect(tick('owner', 'cashier2', true, null)).rejects.toMatchObject({
          code: 'PRECONDITION_FAILED',
        });
        await expect(tick('owner', 'cashier2', true, '0000')).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
        expect(await strikes('owner')).toBe(before + 1);
        expect(await overrides('cashier2')).toEqual([]);
        expect(await audits('cashier2')).toEqual([]);
        expect(await reach(orgA, 'cashier2')).toEqual({ kind: 'assigned', branchIds: [] });
      });

      it.each(['manager', 'exadmin'])(
        'refuses %s, an administrator who is not the owner, even with a good PIN',
        async (editor) => {
          await expect(tick(editor, 'cashier2', true)).rejects.toMatchObject({
            code: 'FORBIDDEN',
          });
          expect(await overrides('cashier2')).toEqual([]);
          expect(await audits('cashier2')).toEqual([]);
        }
      );

      it.each(['manager', 'owner'])('refuses %s giving it to themselves', async (editor) => {
        await expect(tick(editor, editor, true)).rejects.toMatchObject({
          code: expect.stringMatching(/FORBIDDEN|BAD_REQUEST/),
        });
        expect(await overrides(editor)).toEqual([]);
      });

      it('refuses a support session before any PIN is checked', async () => {
        const before = await strikes('owner');
        const support = {
          ...context('owner'),
          support: { id: 'support-session' },
        } as unknown as TRPCContext;
        const { organizationAdminRouter } = await import('@/server/routers/organization-admin');
        for (const pin of [PIN, '0000'])
          await expect(
            organizationAdminRouter.createCaller(support).setMemberSubRole({
              userId: id('cashier2'),
              subRoleKey: SUB_ROLE,
              ticked: true,
              pin,
            })
          ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(await strikes('owner')).toBe(before);
        expect(await overrides('cashier2')).toEqual([]);
        expect(await audits('cashier2')).toEqual([]);
      });

      it('never lets an owner be locked out: giving or removing it for an owner is refused', async () => {
        for (const ticked of [true, false])
          await expect(tick('owner', 'owner2', ticked)).rejects.toMatchObject({
            code: 'BAD_REQUEST',
          });
        expect(await overrides('owner2')).toEqual([]);
        expect(await audits('owner2')).toEqual([]);
        expect((await reach(orgA, 'owner2')).kind).toBe('all');
      });

      it('does not reach another organisation’s people', async () => {
        await expect(tick('owner', 'cashierb', true)).rejects.toMatchObject({
          code: expect.stringMatching(/NOT_FOUND|FORBIDDEN/),
        });
        expect(await overrides('cashierb')).toEqual([]);
        expect(await reach(orgB, 'cashierb')).toEqual({
          kind: 'assigned',
          branchIds: [`${orgB}_br1`],
        });
      });

      it('shows the owner the box and everyone else a read-only one', async () => {
        const asOwner = await admin('owner').memberAccess({ userId: id('cashier2') });
        expect(asOwner.ticking.viewerIsOwner).toBe(true);
        expect(asOwner.ticking.targetIsOwner).toBe(false);
        const box = asOwner.groups.flatMap((g) => g.subRoles).find((s) => s.key === SUB_ROLE)!;
        expect(box).toMatchObject({ label: 'All branches', sensitive: true, state: 'off' });
        expect(asOwner.ticking.weighty[SUB_ROLE]).toBeTruthy();
        const asManager = await admin('manager').memberAccess({ userId: id('cashier2') });
        expect(asManager.ticking.viewerIsOwner).toBe(false);
        expect(asManager.ticking.weighty[SUB_ROLE]).toBeTruthy();
        expect(asManager.ticking.viewerHolds).not.toContain(SUB_ROLE);
        const ownerView = await admin('owner').memberAccess({ userId: id('owner2') });
        expect(ownerView.ticking.targetIsOwner).toBe(true);
      });
    });

    describe('a grant that is withdrawn by a refusal', () => {
      it('gives no reach to a holder who also carries a DENY', async () => {
        await rows(
          `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"updatedAt") VALUES ($1,$2,$3,$4,'ALLOW','fixture',now())`,
          [id('denied_allow'), orgA, id('denied'), ACTION]
        );
        expect(await reach(orgA, 'denied')).toEqual({
          kind: 'assigned',
          branchIds: [`${orgA}_br1`],
        });
      });

      it('gives no reach through an expired grant', async () => {
        await rows(
          `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"expiresAt","updatedAt") VALUES ($1,$2,$3,$4,'ALLOW','fixture',now() - interval '1 day',now())`,
          [id('cashier2_old'), orgA, id('cashier2'), ACTION]
        );
        expect(await reach(orgA, 'cashier2')).toEqual({ kind: 'assigned', branchIds: [] });
      });

      it('gives no reach to an inactive holder', async () => {
        await rows(
          `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"updatedAt") VALUES ($1,$2,$3,$4,'ALLOW','fixture',now())`,
          [id('gone_allow'), orgA, id('gone'), ACTION]
        );
        expect(await reach(orgA, 'gone')).toEqual({ kind: 'assigned', branchIds: [] });
      });
    });

    describe('OW2: only the owner (definition A) gives or takes it, and never on a role', () => {
      it('lets a holder who is not the owner neither give nor take it, for anyone, themselves included', async () => {
        expect((await reach(orgA, 'holder')).kind).toBe('all');
        // Someone who already holds it, and someone who does not.
        await rows(
          `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"updatedAt") VALUES ($1,$2,$3,$4,'ALLOW','fixture',now()) ON CONFLICT ("userId",capability) DO UPDATE SET effect='ALLOW', "expiresAt"=NULL`,
          [id('cashier2_held'), orgA, id('cashier2'), ACTION]
        );
        const state = async () => ({
          cashier: await overrides('cashier'),
          cashier2: await overrides('cashier2'),
          holder: await overrides('holder'),
          owner2: await overrides('owner2'),
          audits: (await audits('cashier2')).length + (await audits('cashier')).length,
        });
        const before = await state();
        for (const [target, ticked] of [
          ['cashier', true],
          ['holder', true],
          ['holder', false],
          ['cashier2', false],
          ['owner2', false],
        ] as const)
          await expect(tick('holder', target, ticked)).rejects.toMatchObject({
            code: 'FORBIDDEN',
          });
        expect(await state()).toEqual(before);
        expect(await overrides('holder')).toEqual([{ capability: ACTION, effect: 'ALLOW' }]);
        expect((await reach(orgA, 'holder')).kind).toBe('all');
        await rows(`DELETE FROM user_permission_overrides WHERE "userId"=$1 AND capability=$2`, [
          id('cashier2'),
          ACTION,
        ]);
      });

      it('refuses to tick it on a role, and to create or edit a role carrying it', async () => {
        const roleId = id('custom_role');
        await rows(
          `INSERT INTO organization_departments (id,"organizationId",key,name,"updatedAt") VALUES ($1,$2,'PHARMACY','Pharmacy OW2',now()) ON CONFLICT DO NOTHING`,
          [id('dept_upper'), orgA]
        );
        await rows(
          `INSERT INTO organization_roles (id,"organizationId",key,name,"isSystem","updatedAt") VALUES ($1,$2,'custom_ow2','Custom OW2',false,now())`,
          [roleId, orgA]
        );
        await expect(
          admin('owner').setRoleSubRole({ roleId, subRoleKey: SUB_ROLE, ticked: true, pin: PIN })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(
          admin('owner').upsertRole({
            id: roleId,
            key: 'custom_ow2',
            name: 'Custom OW2',
            description: null,
            permissions: [{ capability: ACTION, effect: 'ALLOW' }],
            pin: PIN,
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(
          admin('owner').upsertRole({
            key: 'brand_new_ow2',
            name: 'Brand new OW2',
            description: null,
            permissions: [{ capability: ACTION, effect: 'ALLOW' }],
            pin: PIN,
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(
          await rows(
            `SELECT 1 FROM organization_role_permissions WHERE capability=$1 AND "organizationId"=$2`,
            [ACTION, orgA]
          )
        ).toEqual([]);
        expect(
          await rows(
            `SELECT 1 FROM organization_roles WHERE key='brand_new_ow2' AND "organizationId"=$1`,
            [orgA]
          )
        ).toEqual([]);
      });

      it('refuses to move a person onto a role that already carries it, and the resolver ignores it', async () => {
        const roleId = id('custom_role');
        await rows(
          `INSERT INTO organization_role_permissions (id,"organizationId","organizationRoleId",capability,effect) VALUES ($1,$2,$3,$4,'ALLOW')`,
          [id('custom_role_perm'), orgA, roleId, ACTION]
        );
        await expect(
          admin('owner').updateMember({
            id: id('cashier2'),
            role: 'EMPLOYEE',
            status: 'ACTIVE',
            organizationRoleId: roleId,
            title: 'Staff',
            department: 'PHARMACY',
            pin: PIN,
          })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        // Even if it got there some other way, the role gives no reach.
        await rows(`UPDATE users SET "organizationRoleId"=$1 WHERE id=$2`, [
          roleId,
          id('cashier2'),
        ]);
        expect(await reach(orgA, 'cashier2')).toEqual({ kind: 'assigned', branchIds: [] });
        const { branchReach } = await import('@/lib/pharmacy/branch-admission');
        const { createTenantDb } = await import('@/lib/tenancy/scoped-db');
        expect(
          await branchReach(createTenantDb(orgA, id('cashier2')), {
            organizationId: orgA,
            actorId: id('cashier2'),
          })
        ).toMatchObject({ organisationWide: false });
        await rows(`UPDATE users SET "organizationRoleId"=$1 WHERE id=$2`, [
          `${orgA}_role_cashier`,
          id('cashier2'),
        ]);
      });
    });
  }
);
