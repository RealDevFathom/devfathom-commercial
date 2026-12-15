// @vitest-environment node
/**
 * OW2: `branchReach` and `assertBranchReach`, on real tables, as the restricted runtime role
 * with forced row-level security. Each kind of person, and a support session acting as each.
 * Skipped (never silently passed) without the database URLs.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { assertDisposableRlsDatabase } from './disposable-rls-database';

vi.mock('server-only', () => ({}));

const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL ?? '';
const runtimeUrl = process.env.TEST_DATABASE_URL ?? '';
if (runtimeUrl) process.env.DATABASE_URL = runtimeUrl;

const prefix = `br_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
const id = (key: string) => (key === 'platform_support' ? SUPPORT_ACTOR : `${prefix}_${key}`);
const orgA = id('a');
const orgB = id('b');
const ACTION = 'pharmacy:all-branches';
const SUPPORT_ACTOR = `${prefix}_platform_support`;

type Person = {
  key: string;
  org?: string;
  role?: 'ADMIN' | 'EMPLOYEE';
  roleKey?: string;
  status?: string;
  overrides?: [string, 'ALLOW' | 'DENY', ('expired' | 'live')?][];
  assigned?: string[];
};
const PEOPLE: Person[] = [
  { key: 'owner', role: 'ADMIN', roleKey: 'owner', assigned: ['br1'] },
  { key: 'holder', roleKey: 'plain', overrides: [[ACTION, 'ALLOW']], assigned: ['br1'] },
  {
    key: 'holderDeny',
    roleKey: 'plain',
    overrides: [
      [ACTION, 'ALLOW'],
      ['pharmacy:*', 'DENY'],
    ],
    assigned: ['br1'],
  },
  { key: 'holderRoleDeny', roleKey: 'denyRole', overrides: [[ACTION, 'ALLOW']], assigned: ['br1'] },
  {
    key: 'expiredHolder',
    roleKey: 'plain',
    overrides: [[ACTION, 'ALLOW', 'expired']],
    assigned: ['br2'],
  },
  {
    key: 'inactiveHolder',
    roleKey: 'plain',
    status: 'INACTIVE',
    overrides: [[ACTION, 'ALLOW']],
    assigned: ['br1'],
  },
  { key: 'inactiveOwner', role: 'ADMIN', roleKey: 'owner', status: 'INACTIVE' },
  { key: 'plainAdmin', role: 'ADMIN', roleKey: 'plain', assigned: ['br1'] },
  {
    key: 'accessHolder',
    roleKey: 'plain',
    overrides: [['admin:access', 'ALLOW']],
    assigned: ['br2'],
  },
  { key: 'employee', roleKey: 'plain', assigned: ['br1', 'brOff'] },
  { key: 'roleCarrier', roleKey: 'carrier', assigned: ['br2'] },
  { key: 'ownerB', org: orgB, role: 'ADMIN', roleKey: 'owner', assigned: ['br1'] },
];
const ROLES: Record<string, [string, 'ALLOW' | 'DENY'][]> = {
  owner: [['*', 'ALLOW']],
  plain: [],
  denyRole: [[ACTION, 'DENY']],
  carrier: [[ACTION, 'ALLOW']],
};

(ownerUrl && runtimeUrl ? describe : describe.skip)(
  'OW2 branchReach under the restricted PostgreSQL runtime role',
  () => {
    const c = new pg.Client({ connectionString: ownerUrl });
    const A = (branch: string) => `${orgA}_${branch}`;
    const ALL_A = [A('br1'), A('br2')].sort();

    async function reachOf(who: string, as = who) {
      const { branchReach } = await import('@/lib/pharmacy/branch-admission');
      const { createTenantDb } = await import('@/lib/tenancy/scoped-db');
      const org = PEOPLE.find((p) => p.key === who)?.org ?? orgA;
      return branchReach(createTenantDb(org, id(as)), { organizationId: org, actorId: id(who) });
    }
    async function assertFor(who: string, branchId: string, as = who) {
      const { assertBranchReach } = await import('@/lib/pharmacy/branch-admission');
      const { createTenantDb } = await import('@/lib/tenancy/scoped-db');
      const org = PEOPLE.find((p) => p.key === who)?.org ?? orgA;
      return assertBranchReach(
        createTenantDb(org, id(as)),
        { organizationId: org, actorId: id(who) },
        branchId
      );
    }

    beforeAll(async () => {
      assertDisposableRlsDatabase(ownerUrl);
      assertDisposableRlsDatabase(runtimeUrl);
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
        for (const [key, rules] of Object.entries(ROLES)) {
          await c.query(
            `INSERT INTO organization_roles (id,"organizationId",key,name,"isSystem","updatedAt") VALUES ($1,$2,$3,$3,$4,now())`,
            [`${org}_role_${key}`, org, key, key === 'owner']
          );
          for (const [index, [capability, effect]] of rules.entries())
            await c.query(
              `INSERT INTO organization_role_permissions (id,"organizationId","organizationRoleId",capability,effect) VALUES ($1,$2,$3,$4,$5::"PermissionEffect")`,
              [`${org}_role_${key}_${index}`, org, `${org}_role_${key}`, capability, effect]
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
      for (const p of PEOPLE) {
        const org = p.org ?? orgA;
        await c.query(
          `INSERT INTO users (id,"organizationId","organizationRoleId",name,email,department,title,role,status,"updatedAt") VALUES ($1,$2,$3,$1,lower($1) || '@example.test','Pharmacy','Staff',$4::"Role",$5::"UserStatus",now())`,
          [id(p.key), org, `${org}_role_${p.roleKey}`, p.role ?? 'EMPLOYEE', p.status ?? 'ACTIVE']
        );
        for (const [index, [capability, effect, when]] of (p.overrides ?? []).entries())
          await c.query(
            `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"expiresAt","updatedAt") VALUES ($1,$2,$3,$4,$5::"PermissionEffect",'fixture',$6,now())`,
            [
              `${id(p.key)}_o${index}`,
              org,
              id(p.key),
              capability,
              effect,
              when === 'expired' ? new Date(Date.now() - 86_400_000) : null,
            ]
          );
        for (const branch of p.assigned ?? [])
          await c.query(
            `INSERT INTO pharmacy_branch_assignments (id,"organizationId","branchId","userId",active,"updatedAt") VALUES ($1,$2,$3,$4,true,now())`,
            [`${id(p.key)}_${branch}`, org, `${org}_${branch}`, id(p.key)]
          );
      }
      // An inactive assignment to a live branch never counts.
      await c.query(
        `INSERT INTO pharmacy_branch_assignments (id,"organizationId","branchId","userId",active,"updatedAt") VALUES ($1,$2,$3,$4,false,now())`,
        [id('employee_off'), orgA, A('br2'), id('employee')]
      );
      await c.query("SELECT set_config('app.is_platform_admin','false',false)");
    }, 60_000);

    afterAll(async () => {
      await c.query("SELECT set_config('app.is_platform_admin','true',false)");
      for (const org of [orgA, orgB])
        await c.query(`DELETE FROM organizations WHERE id=$1`, [org]).catch(() => {});
      await c.end();
    });

    it('runs as a role that cannot bypass row-level security', async () => {
      const { createTenantDb } = await import('@/lib/tenancy/scoped-db');
      const flags = await createTenantDb(orgA, id('owner')).$queryRawUnsafe<
        { rolsuper: boolean; rolbypassrls: boolean }[]
      >('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user');
      expect(flags).toEqual([{ rolsuper: false, rolbypassrls: false }]);
    });

    const WIDE = (reason: 'owner' | 'all-branches-holder') => ({
      organisationWide: true,
      reason,
      branchIds: ALL_A,
    });
    const NARROW = (...branches: string[]) => ({
      organisationWide: false,
      reason: null,
      branchIds: branches.map(A).sort(),
    });
    const CASES: [string, unknown][] = [
      ['owner', WIDE('owner')],
      ['holder', WIDE('all-branches-holder')],
      ['holderDeny', NARROW('br1')],
      ['holderRoleDeny', NARROW('br1')],
      ['expiredHolder', NARROW('br2')],
      ['inactiveHolder', NARROW()],
      ['inactiveOwner', NARROW()],
      ['plainAdmin', NARROW('br1')],
      ['accessHolder', NARROW('br2')],
      ['employee', NARROW('br1')],
      ['roleCarrier', NARROW('br2')],
    ];

    it.each(CASES)('%s', async (who, expected) => {
      expect(await reachOf(who)).toEqual(expected);
    });

    it.each(CASES)(
      'a support session acting as %s reaches exactly what they reach',
      async (who, expected) => {
        expect(await reachOf(who, 'platform_support')).toEqual(expected);
      }
    );

    it('never lists an inactive branch or another organisation’s branch, even for the owner', async () => {
      const owner = await reachOf('owner');
      expect(owner.branchIds).not.toContain(A('brOff'));
      expect(owner.branchIds.every((branch) => branch.startsWith(orgA))).toBe(true);
      expect((await reachOf('ownerB')).branchIds).toEqual([`${orgB}_br1`, `${orgB}_br2`]);
      // Organisation A's database cannot see a person of organisation B.
      const { branchReach } = await import('@/lib/pharmacy/branch-admission');
      const { createTenantDb } = await import('@/lib/tenancy/scoped-db');
      expect(
        await branchReach(createTenantDb(orgA, id('owner')), {
          organizationId: orgA,
          actorId: id('ownerB'),
        })
      ).toEqual(NARROW());
    });

    it('covers a branch created later with no further change, and loses one deactivated', async () => {
      await c.query("SELECT set_config('app.is_platform_admin','true',false)");
      await c.query(
        `INSERT INTO pharmacy_branches (id,"organizationId",code,name,"addressLine",city,"provinceCode","updatedAt") VALUES ($1,$2,$1,$1,'Synthetic','Lahore','PB',now())`,
        [A('brNew'), orgA]
      );
      for (const who of ['owner', 'holder'])
        expect((await reachOf(who)).branchIds).toContain(A('brNew'));
      expect((await reachOf('employee')).branchIds).not.toContain(A('brNew'));
      await c.query(`UPDATE pharmacy_branches SET active=false WHERE id=$1`, [A('brNew')]);
      expect((await reachOf('holder')).branchIds).not.toContain(A('brNew'));
    });

    it('refuses with one uniform error that does not reveal whether the branch exists', async () => {
      const messages = new Set<string>();
      const attempts: [string, string][] = [
        ['employee', A('br2')], // exists, active, not assigned
        ['employee', A('brOff')], // assigned but inactive
        ['employee', `${orgB}_br1`], // another organisation's branch
        ['employee', id('missing')], // does not exist
        ['plainAdmin', A('br2')], // an administrator without the grant
        ['owner', A('brOff')], // even the owner, for an inactive branch
        ['owner', `${orgB}_br1`],
        ['inactiveHolder', A('br1')],
      ];
      for (const [who, branch] of attempts) {
        const error = await assertFor(who, branch).catch((e: unknown) => e as Error);
        expect(error).toMatchObject({ code: 'FORBIDDEN' });
        messages.add((error as Error).message);
      }
      expect(messages.size).toBe(1);
      await expect(assertFor('holder', A('br2'))).resolves.toMatchObject({
        reason: 'all-branches-holder',
      });
      await expect(assertFor('employee', A('br1'))).resolves.toMatchObject({ reason: null });
      await expect(assertFor('owner', A('br2'), 'platform_support')).resolves.toMatchObject({
        reason: 'owner',
      });
    });

    it('annotates holder use only, with the org-wide-holder reason', async () => {
      const { branchReachAuditAnnotation } = await import('@/lib/pharmacy/branch-admission');
      expect(branchReachAuditAnnotation(await reachOf('holder'), A('br2'))).toMatchObject({
        metadata: { branchId: A('br2'), reason: 'org-wide-holder' },
      });
      expect(branchReachAuditAnnotation(await reachOf('owner'), A('br2'))).toBeNull();
      expect(branchReachAuditAnnotation(await reachOf('employee'), A('br1'))).toBeNull();
    });
  }
);
