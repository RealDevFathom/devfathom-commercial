// @vitest-environment node
/**
 * OW3: the migration that converts ON_LEAVE administrators by the same rule as the first
 * conversion, on real tables with forced row-level security. Applied twice (re-runnable); the
 * test asserts exactly who got the personal all-branches override. Skipped (never silently
 * passed) without the owner database URL.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertDisposableRlsDatabase } from './disposable-rls-database';

const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL ?? '';
const SQL = readFileSync(
  'prisma/migrations/20261207000400_pharmacy_all_branches_on_leave_admin_conversion/migration.sql',
  'utf8'
);
const prefix = `ol_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
const id = (key: string) => `${prefix}_${key}`;
const pharmacy = id('p');
const restaurant = id('rest');
const ACTION = 'pharmacy:all-branches';
const REASON = 'Converted from administrator branch exception on 2026-12-07; owner to review';
const day = 86_400_000;

type Fixture = {
  key: string;
  org?: string;
  role: 'ADMIN' | 'EMPLOYEE';
  status: string;
  roleKey: string;
  overrides?: [string, 'ALLOW' | 'DENY', ('expired' | 'live')?][];
  converted: boolean;
};
const FIXTURES: Fixture[] = [
  { key: 'onLeaveAdmin', role: 'ADMIN', status: 'ON_LEAVE', roleKey: 'plain', converted: true },
  {
    key: 'onLeaveExpiredDenyStar',
    role: 'ADMIN',
    status: 'ON_LEAVE',
    roleKey: 'plain',
    overrides: [['*', 'DENY', 'expired']],
    converted: true,
  },
  // Owners by definition A stay owners and are never given the grant.
  { key: 'onLeaveOwner', role: 'ADMIN', status: 'ON_LEAVE', roleKey: 'owner', converted: false },
  {
    key: 'onLeaveWildcardAdmin',
    role: 'ADMIN',
    status: 'ON_LEAVE',
    roleKey: 'plain',
    overrides: [['*', 'ALLOW']],
    converted: false,
  },
  // A live DENY of the capability, its wildcard or the global wildcard: the grant would be dead.
  {
    key: 'onLeaveDenyStar',
    role: 'ADMIN',
    status: 'ON_LEAVE',
    roleKey: 'plain',
    overrides: [['*', 'DENY', 'live']],
    converted: false,
  },
  {
    key: 'onLeaveDenyPharmacyStar',
    role: 'ADMIN',
    status: 'ON_LEAVE',
    roleKey: 'denyPharmacy',
    converted: false,
  },
  {
    key: 'onLeaveDenyGrant',
    role: 'ADMIN',
    status: 'ON_LEAVE',
    roleKey: 'plain',
    overrides: [[ACTION, 'DENY']],
    converted: false,
  },
  // An override row in any state means the owner already decided.
  {
    key: 'onLeaveExpiredRow',
    role: 'ADMIN',
    status: 'ON_LEAVE',
    roleKey: 'plain',
    overrides: [[ACTION, 'ALLOW', 'expired']],
    converted: false,
  },
  // Not administrators on leave: the first conversion handled active ones, nobody else is covered.
  {
    key: 'onLeaveEmployee',
    role: 'EMPLOYEE',
    status: 'ON_LEAVE',
    roleKey: 'plain',
    converted: false,
  },
  { key: 'activeAdmin', role: 'ADMIN', status: 'ACTIVE', roleKey: 'plain', converted: false },
  { key: 'inactiveAdmin', role: 'ADMIN', status: 'INACTIVE', roleKey: 'plain', converted: false },
  { key: 'invitedAdmin', role: 'ADMIN', status: 'INVITED', roleKey: 'plain', converted: false },
  {
    key: 'restaurantOnLeaveAdmin',
    org: restaurant,
    role: 'ADMIN',
    status: 'ON_LEAVE',
    roleKey: 'plain',
    converted: false,
  },
];
const ROLE_RULES: Record<string, [string, 'ALLOW' | 'DENY'][]> = {
  owner: [],
  plain: [],
  denyPharmacy: [['pharmacy:*', 'DENY']],
};

(ownerUrl ? describe : describe.skip)('OW3 on-leave administrator conversion migration', () => {
  const c = new pg.Client({ connectionString: ownerUrl });
  const rows = async (sql: string, values: unknown[] = []) => {
    await c.query("SELECT set_config('app.is_platform_admin','true',false)");
    return (await c.query(sql, values)).rows;
  };
  const grants = () =>
    rows(
      `SELECT "userId", effect, reason, "expiresAt", "createdById" FROM user_permission_overrides WHERE capability=$1 AND "organizationId" = ANY($2)`,
      [ACTION, [pharmacy, restaurant]]
    );

  beforeAll(async () => {
    assertDisposableRlsDatabase(ownerUrl);
    await c.connect();
    await c.query("SELECT set_config('app.is_platform_admin','true',false)");
    for (const [org, vertical] of [
      [pharmacy, 'PHARMACY'],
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
      const org = f.org ?? pharmacy;
      await c.query(
        `INSERT INTO users (id,"organizationId","organizationRoleId",name,email,department,title,role,status,"updatedAt") VALUES ($1,$2,$3,$1,lower($1) || '@example.test','Pharmacy','Staff',$4::"Role",$5::"UserStatus",now())`,
        [id(f.key), org, `${org}_role_${f.roleKey}`, f.role, f.status]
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
              ? new Date(Date.now() - day)
              : when === 'live'
                ? new Date(Date.now() + 30 * day)
                : null,
          ]
        );
    }
  }, 60_000);

  afterAll(async () => {
    await c.query("SELECT set_config('app.is_platform_admin','true',false)");
    for (const org of [pharmacy, restaurant])
      await c.query(`DELETE FROM organizations WHERE id=$1`, [org]).catch(() => {});
    await c.end();
  });

  it('wraps in a transaction with a lock timeout', () => {
    expect(SQL).toMatch(/^BEGIN;/);
    expect(SQL.trim()).toMatch(/COMMIT;$/);
    expect(SQL).toMatch(/SET LOCAL lock_timeout/);
  });

  it('converts exactly the on-leave administrators the first conversion could not, and a second run changes nothing', async () => {
    await c.query(SQL);
    const first = await grants();
    await c.query(SQL);
    const second = await grants();
    expect(second).toEqual(first);

    const converted = first
      .filter((row) => row.reason === REASON)
      .map((row) => row.userId as string);
    expect(converted.sort()).toEqual(
      FIXTURES.filter((f) => f.converted)
        .map((f) => id(f.key))
        .sort()
    );
    for (const row of first.filter((r) => r.reason === REASON))
      expect(row).toMatchObject({ effect: 'ALLOW', expiresAt: null, createdById: null });
  });

  it('never overwrites a decision, grants ownership, or touches anyone else', async () => {
    const all = await grants();
    expect(all.find((r) => r.userId === id('onLeaveDenyGrant'))).toMatchObject({
      effect: 'DENY',
      reason: 'fixture',
    });
    expect(all.find((r) => r.userId === id('onLeaveExpiredRow'))).toMatchObject({
      effect: 'ALLOW',
      reason: 'fixture',
    });
    for (const key of [
      'onLeaveOwner',
      'onLeaveWildcardAdmin',
      'onLeaveDenyStar',
      'onLeaveDenyPharmacyStar',
      'onLeaveEmployee',
      'activeAdmin',
      'inactiveAdmin',
      'invitedAdmin',
      'restaurantOnLeaveAdmin',
    ])
      expect(all.some((r) => r.userId === id(key))).toBe(false);
    const wildcard = await rows(
      `SELECT count(*)::int AS n FROM user_permission_overrides WHERE capability='*' AND effect='ALLOW' AND "organizationId" = ANY($1)`,
      [[pharmacy, restaurant]]
    );
    expect(wildcard[0].n).toBe(1);
    const users = await rows(
      `SELECT id, role, status FROM users WHERE "organizationId" = ANY($1)`,
      [[pharmacy, restaurant]]
    );
    for (const f of FIXTURES) {
      const user = users.find((u) => u.id === id(f.key))!;
      expect([user.role, user.status]).toEqual([f.role, f.status]);
    }
  });

  it('adds no audit rows and no role-level permission: role-level grants cannot exist any more', async () => {
    const roleRows = await rows(
      `SELECT count(*)::int AS n FROM organization_role_permissions WHERE capability=$1 AND effect='ALLOW' AND "organizationId" = ANY($2)`,
      [ACTION, [pharmacy, restaurant]]
    );
    expect(roleRows[0].n).toBe(0);
    expect(SQL).not.toMatch(/DELETE\s+FROM/i);
  });
});
