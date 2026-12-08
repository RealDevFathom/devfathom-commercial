// @vitest-environment node
/**
 * OW2: the one-time conversion migration, on real tables with forced row-level security. It is
 * applied twice (it must be re-runnable) and the test asserts exactly who got the personal
 * all-branches override. Skipped (never silently passed) without the owner database URL.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertDisposableRlsDatabase } from './disposable-rls-database';

const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL ?? '';
const SQL = readFileSync(
  'prisma/migrations/20261207000100_pharmacy_all_branches_admin_conversion/migration.sql',
  'utf8'
);
const prefix = `cv_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
const id = (key: string) => `${prefix}_${key}`;
const pharmacyA = id('pa');
const pharmacyB = id('pb');
const restaurant = id('rest');
const ACTION = 'pharmacy:all-branches';
const REASON = 'Converted from administrator branch exception on 2026-12-07; owner to review';

type Fixture = {
  key: string;
  org?: string;
  role?: 'ADMIN' | 'EMPLOYEE';
  status?: string;
  roleKey?: string;
  rolePermissions?: [string, 'ALLOW' | 'DENY'][];
  overrides?: [string, 'ALLOW' | 'DENY', ('expired' | 'live')?][];
  converted: boolean;
};
const FIXTURES: Fixture[] = [
  // Owners by definition A: never converted, never granted ownership.
  { key: 'systemOwner', role: 'ADMIN', roleKey: 'owner', converted: false },
  { key: 'systemOwnerEmployee', role: 'EMPLOYEE', roleKey: 'owner', converted: false },
  {
    key: 'wildcardAdmin',
    role: 'ADMIN',
    roleKey: 'plain',
    overrides: [['*', 'ALLOW']],
    converted: false,
  },
  { key: 'wildcardRoleAdmin', role: 'ADMIN', roleKey: 'wild', converted: false },
  // Administrators who are not owners.
  { key: 'plainAdmin', role: 'ADMIN', roleKey: 'plain', converted: true },
  { key: 'noRoleAdmin', role: 'ADMIN', converted: true },
  // Any DENY removes definition A, so this system owner is converted like an administrator.
  {
    key: 'ownerWithDeny',
    role: 'ADMIN',
    roleKey: 'owner',
    overrides: [['reports:x', 'DENY']],
    converted: true,
  },
  {
    key: 'wildcardWithDeny',
    role: 'ADMIN',
    roleKey: 'plain',
    overrides: [
      ['*', 'ALLOW'],
      ['x:y', 'DENY'],
    ],
    converted: true,
  },
  { key: 'otherPharmacyAdmin', org: pharmacyB, role: 'ADMIN', roleKey: 'plain', converted: true },
  // Non-admin holders of admin:access are NOT converted (the owner reviews them separately).
  { key: 'accessByRole', role: 'EMPLOYEE', roleKey: 'access', converted: false },
  {
    key: 'accessByOverride',
    role: 'EMPLOYEE',
    roleKey: 'plain',
    overrides: [['admin:access', 'ALLOW']],
    converted: false,
  },
  {
    key: 'accessByLiveExceptionWithExpiry',
    role: 'EMPLOYEE',
    roleKey: 'plain',
    overrides: [['admin:access', 'ALLOW', 'live']],
    converted: false,
  },
  // Live DENY of the capability, its wildcard or the global wildcard: the grant would be dead.
  {
    key: 'adminDenyStar',
    role: 'ADMIN',
    roleKey: 'plain',
    overrides: [['*', 'DENY']],
    converted: false,
  },
  {
    key: 'adminDenyPharmacyStar',
    role: 'ADMIN',
    roleKey: 'plain',
    overrides: [['pharmacy:*', 'DENY']],
    converted: false,
  },
  { key: 'adminRoleDenyStar', role: 'ADMIN', roleKey: 'roleDenyStar', converted: false },
  {
    key: 'adminRoleDenyPharmacyStar',
    role: 'ADMIN',
    roleKey: 'roleDenyPharmacy',
    converted: false,
  },
  // An existing override row in any state, expired included, is left exactly as it is.
  {
    key: 'adminExpiredRow',
    role: 'ADMIN',
    roleKey: 'plain',
    overrides: [[ACTION, 'ALLOW', 'expired']],
    converted: false,
  },
  // An expired DENY of the wildcard is not live, so this administrator is converted.
  {
    key: 'adminExpiredDenyStar',
    role: 'ADMIN',
    roleKey: 'plain',
    overrides: [['*', 'DENY', 'expired']],
    converted: true,
  },
  // A role carrying the grant: the person is not converted, the role row is deleted.
  { key: 'employeeOnGrantRole', role: 'EMPLOYEE', roleKey: 'grantRole', converted: false },
  // Everyone else.
  { key: 'employee', role: 'EMPLOYEE', roleKey: 'plain', converted: false },
  { key: 'inactiveAdmin', role: 'ADMIN', roleKey: 'plain', status: 'INACTIVE', converted: false },
  { key: 'onLeaveAdmin', role: 'ADMIN', roleKey: 'plain', status: 'ON_LEAVE', converted: false },
  { key: 'restaurantAdmin', org: restaurant, role: 'ADMIN', roleKey: 'plain', converted: false },
  // Already decided by the owner: a DENY is never overwritten, an existing ALLOW is kept as is.
  {
    key: 'adminWithDeny',
    role: 'ADMIN',
    roleKey: 'plain',
    overrides: [[ACTION, 'DENY']],
    converted: false,
  },
  {
    key: 'adminAlreadyHas',
    role: 'ADMIN',
    roleKey: 'plain',
    overrides: [[ACTION, 'ALLOW']],
    converted: false,
  },
  { key: 'adminRoleDeny', role: 'ADMIN', roleKey: 'roleDeny', converted: false },
];
const ROLE_RULES: Record<string, [string, 'ALLOW' | 'DENY'][]> = {
  owner: [],
  plain: [],
  wild: [['*', 'ALLOW']],
  access: [['admin:access', 'ALLOW']],
  accessDenied: [['admin:access', 'DENY']],
  roleDeny: [[ACTION, 'DENY']],
  roleDenyStar: [['*', 'DENY']],
  roleDenyPharmacy: [['pharmacy:*', 'DENY']],
  grantRole: [[ACTION, 'ALLOW']],
};

(ownerUrl ? describe : describe.skip)('OW2 administrator conversion migration', () => {
  const c = new pg.Client({ connectionString: ownerUrl });
  const rows = async (sql: string, values: unknown[] = []) => {
    await c.query("SELECT set_config('app.is_platform_admin','true',false)");
    return (await c.query(sql, values)).rows;
  };
  const grants = () =>
    rows(
      `SELECT "userId", effect, reason, "expiresAt", "createdById" FROM user_permission_overrides WHERE capability=$1 AND "organizationId" = ANY($2)`,
      [ACTION, [pharmacyA, pharmacyB, restaurant]]
    );

  beforeAll(async () => {
    assertDisposableRlsDatabase(ownerUrl);
    await c.connect();
    await c.query("SELECT set_config('app.is_platform_admin','true',false)");
    for (const [org, vertical] of [
      [pharmacyA, 'PHARMACY'],
      [pharmacyB, 'PHARMACY'],
      [restaurant, 'RESTAURANT'],
    ] as const) {
      await c.query(
        `INSERT INTO organizations (id,slug,"legalName","displayName",status,"deploymentMode",vertical,"seatLimit","requireApprovalAuthenticator","createdAt","updatedAt") VALUES ($1,$1,$1,$1,'ACTIVE','SHARED',$2::"OrganizationVertical",50,false,now(),now())`,
        [org, vertical]
      );
      await c.query(
        `INSERT INTO organization_departments (id,"organizationId",key,name,"updatedAt") VALUES ($1,$2,'Pharmacy','Pharmacy',now())`,
        [`${org}_dep`, org]
      );
      for (const [key, rules] of Object.entries(ROLE_RULES)) {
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
    }
    for (const f of FIXTURES) {
      const org = f.org ?? pharmacyA;
      await c.query(
        `INSERT INTO users (id,"organizationId","organizationRoleId",name,email,department,title,role,status,"updatedAt") VALUES ($1,$2,$3,$1,lower($1) || '@example.test','Pharmacy','Staff',$4::"Role",$5::"UserStatus",now())`,
        [
          id(f.key),
          org,
          f.roleKey ? `${org}_role_${f.roleKey}` : null,
          f.role,
          f.status ?? 'ACTIVE',
        ]
      );
      for (const [index, [capability, effect, when]] of (f.overrides ?? []).entries())
        await c.query(
          `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"expiresAt","updatedAt") VALUES ($1,$2,$3,$4,$5::"PermissionEffect",'fixture',$6,now())`,
          [
            `${id(f.key)}_o${index}`,
            org,
            id(f.key),
            capability,
            effect,
            when === 'expired'
              ? new Date(Date.now() - 86_400_000)
              : when === 'live'
                ? new Date(Date.now() + 30 * 86_400_000)
                : null,
          ]
        );
    }
  }, 60_000);

  afterAll(async () => {
    await c.query("SELECT set_config('app.is_platform_admin','true',false)");
    for (const org of [pharmacyA, pharmacyB, restaurant])
      await c.query(`DELETE FROM organizations WHERE id=$1`, [org]).catch(() => {});
    await c.end();
  });

  it('wraps in a transaction with a lock timeout', () => {
    expect(SQL).toMatch(/^BEGIN;/);
    expect(SQL.trim()).toMatch(/COMMIT;$/);
    expect(SQL).toMatch(/SET LOCAL lock_timeout/);
  });

  it('converts exactly the intended people, and a second run changes nothing', async () => {
    await c.query(SQL);
    const first = await grants();
    await c.query(SQL);
    const second = await grants();
    expect(second).toEqual(first);

    const expected = FIXTURES.filter((f) => f.converted).map((f) => id(f.key));
    const converted = first
      .filter((row) => row.reason === REASON)
      .map((row) => row.userId as string);
    expect(converted.sort()).toEqual(expected.sort());
    for (const row of first.filter((r) => r.reason === REASON))
      expect(row).toMatchObject({ effect: 'ALLOW', expiresAt: null, createdById: null });
  });

  it('never overwrites a DENY, never rewrites an existing grant, and never grants ownership', async () => {
    const all = await grants();
    expect(all.find((r) => r.userId === id('adminWithDeny'))).toMatchObject({
      effect: 'DENY',
      reason: 'fixture',
    });
    expect(all.find((r) => r.userId === id('adminAlreadyHas'))).toMatchObject({
      effect: 'ALLOW',
      reason: 'fixture',
    });
    expect(all.some((r) => r.userId === id('adminRoleDeny'))).toBe(false);
    // Nobody's role, status or wildcard changed: only the one override row per person was added.
    const users = await rows(
      `SELECT id, role, status, "organizationRoleId" FROM users WHERE "organizationId" = ANY($1)`,
      [[pharmacyA, pharmacyB, restaurant]]
    );
    for (const f of FIXTURES) {
      const user = users.find((u) => u.id === id(f.key))!;
      expect(user.role).toBe(f.role);
      expect(user.status).toBe(f.status ?? 'ACTIVE');
    }
    const wildcard = await rows(
      `SELECT count(*)::int AS n FROM user_permission_overrides WHERE capability='*' AND effect='ALLOW' AND "organizationId" = ANY($1)`,
      [[pharmacyA, pharmacyB, restaurant]]
    );
    expect(wildcard[0].n).toBe(2);
  });

  it('keeps every existing override row as it was, expired ones included, without error', async () => {
    const all = await grants();
    expect(all.filter((r) => r.userId === id('adminExpiredRow'))).toHaveLength(1);
    expect(all.find((r) => r.userId === id('adminExpiredRow'))).toMatchObject({
      effect: 'ALLOW',
      reason: 'fixture',
    });
    for (const key of [
      'accessByRole',
      'accessByOverride',
      'accessByLiveExceptionWithExpiry',
      'adminDenyStar',
      'adminDenyPharmacyStar',
      'adminRoleDenyStar',
      'adminRoleDenyPharmacy',
      'employeeOnGrantRole',
      'inactiveAdmin',
      'onLeaveAdmin',
      'restaurantAdmin',
    ])
      expect(all.some((r) => r.userId === id(key))).toBe(false);
  });

  it('deletes role-level grants of the capability in pharmacies only, and keeps a role DENY', async () => {
    const roleRows = await rows(
      `SELECT "organizationId", "organizationRoleId", effect FROM organization_role_permissions WHERE capability=$1 AND "organizationId" = ANY($2)`,
      [ACTION, [pharmacyA, pharmacyB, restaurant]]
    );
    expect(roleRows.filter((r) => r.effect === 'ALLOW' && r.organizationId !== restaurant)).toEqual(
      []
    );
    expect(roleRows.filter((r) => r.effect === 'DENY')).toHaveLength(3);
    // The non-pharmacy organisation is untouched.
    expect(
      roleRows.filter((r) => r.organizationId === restaurant && r.effect === 'ALLOW')
    ).toHaveLength(1);
  });

  it('records the number of deleted role rows in a NOTICE', () => {
    expect(SQL).toMatch(/RAISE NOTICE[^;]*role-level pharmacy:all-branches/);
  });

  it('leaves people in other organisations and other verticals alone', async () => {
    const all = await grants();
    expect(all.some((r) => r.userId === id('restaurantAdmin'))).toBe(false);
    expect(all.find((r) => r.userId === id('otherPharmacyAdmin'))?.reason).toBe(REASON);
  });
});
