// @vitest-environment node
/**
 * OW5: the migration that gives the personal all-branches grant, as a converted grant for the
 * owner to review, to each ACTIVE administrator the old 'legacy-owner' / 'system-owner' kinds
 * admitted at every branch but who is not the owner by the one owner rule. Real tables with
 * forced row-level security. Applied twice (re-runnable); the test asserts exactly who got the
 * grant. Skipped (never silently passed) without the owner database URL.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertDisposableRlsDatabase } from './disposable-rls-database';

const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL ?? '';
const SQL = readFileSync(
  'prisma/migrations/20261207000500_pharmacy_all_branches_legacy_owner_conversion/migration.sql',
  'utf8'
);
const prefix = `lo_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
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
  /** null: no organisation role (the account that set the pharmacy up). */
  roleKey: string | null;
  overrides?: [string, 'ALLOW' | 'DENY', ('expired' | 'live')?, string?][];
  converted: boolean;
};
const FIXTURES: Fixture[] = [
  // The old kinds, not an owner by the rule: they get the converted grant.
  { key: 'noRoleAdmin', role: 'ADMIN', status: 'ACTIVE', roleKey: null, converted: true },
  { key: 'systemAdminRole', role: 'ADMIN', status: 'ACTIVE', roleKey: 'admin', converted: true },
  {
    key: 'ownerOperatorAdmin',
    role: 'ADMIN',
    status: 'ACTIVE',
    roleKey: 'owner-operator',
    converted: true,
  },
  // A live DENY on something else takes all-capability access away: no longer an owner.
  {
    key: 'ownerWithOtherDeny',
    role: 'ADMIN',
    status: 'ACTIVE',
    roleKey: 'owner',
    overrides: [['reports:financial', 'DENY']],
    converted: true,
  },
  // An expired DENY does not count (the earlier rule's reading of "live").
  {
    key: 'noRoleExpiredDenyStar',
    role: 'ADMIN',
    status: 'ACTIVE',
    roleKey: null,
    overrides: [['*', 'DENY', 'expired']],
    converted: true,
  },
  // Owners by the rule: never given the grant.
  { key: 'trueOwner', role: 'ADMIN', status: 'ACTIVE', roleKey: 'owner', converted: false },
  {
    key: 'noRoleWildcardAdmin',
    role: 'ADMIN',
    status: 'ACTIVE',
    roleKey: null,
    overrides: [['*', 'ALLOW']],
    converted: false,
  },
  // Not one of the old kinds: the earlier conversion's business, not this one's.
  { key: 'plainAdmin', role: 'ADMIN', status: 'ACTIVE', roleKey: 'plain', converted: false },
  // A live DENY of the capability, its wildcard or the global wildcard: the grant would be dead.
  {
    key: 'noRoleDenyStar',
    role: 'ADMIN',
    status: 'ACTIVE',
    roleKey: null,
    overrides: [['*', 'DENY', 'live']],
    converted: false,
  },
  {
    key: 'noRoleDenyGrant',
    role: 'ADMIN',
    status: 'ACTIVE',
    roleKey: null,
    overrides: [[ACTION, 'DENY']],
    converted: false,
  },
  // An override row in any state means the owner already decided.
  {
    key: 'noRoleExpiredRow',
    role: 'ADMIN',
    status: 'ACTIVE',
    roleKey: null,
    overrides: [[ACTION, 'ALLOW', 'expired']],
    converted: false,
  },
  // Already converted by an earlier migration: left exactly as it is, not written twice.
  {
    key: 'noRoleAlreadyConverted',
    role: 'ADMIN',
    status: 'ACTIVE',
    roleKey: null,
    overrides: [[ACTION, 'ALLOW', undefined, REASON]],
    converted: false,
  },
  // Only ACTIVE people: the old kinds required it.
  { key: 'noRoleOnLeave', role: 'ADMIN', status: 'ON_LEAVE', roleKey: null, converted: false },
  { key: 'noRoleInactive', role: 'ADMIN', status: 'INACTIVE', roleKey: null, converted: false },
  { key: 'noRoleEmployee', role: 'EMPLOYEE', status: 'ACTIVE', roleKey: null, converted: false },
  {
    key: 'restaurantNoRoleAdmin',
    org: restaurant,
    role: 'ADMIN',
    status: 'ACTIVE',
    roleKey: null,
    converted: false,
  },
];
const SYSTEM_ROLES = new Set(['owner', 'admin', 'owner-operator']);
const ROLE_KEYS = ['owner', 'admin', 'owner-operator', 'plain'];

(ownerUrl ? describe : describe.skip)('OW5 legacy owner conversion migration', () => {
  const c = new pg.Client({ connectionString: ownerUrl });
  const rows = async (sql: string, values: unknown[] = []) => {
    await c.query("SELECT set_config('app.is_platform_admin','true',false)");
    return (await c.query(sql, values)).rows;
  };
  const grants = () =>
    rows(
      `SELECT "userId", effect, reason, "expiresAt", "createdById", id FROM user_permission_overrides WHERE capability=$1 AND "organizationId" = ANY($2) ORDER BY "userId", id`,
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
      for (const key of ROLE_KEYS)
        await c.query(
          `INSERT INTO organization_roles (id,"organizationId",key,name,"isSystem","updatedAt") VALUES ($1,$2,$3,$3,$4,now())`,
          [`${org}_role_${key}`, org, key, SYSTEM_ROLES.has(key)]
        );
    }
    for (const f of FIXTURES) {
      const org = f.org ?? pharmacy;
      await c.query(
        `INSERT INTO users (id,"organizationId","organizationRoleId",name,email,department,title,role,status,"updatedAt") VALUES ($1,$2,$3,$1,lower($1) || '@example.test','Pharmacy','Staff',$4::"Role",$5::"UserStatus",now())`,
        [id(f.key), org, f.roleKey ? `${org}_role_${f.roleKey}` : null, f.role, f.status]
      );
      for (const [index, [capability, effect, when, reason]] of (f.overrides ?? []).entries())
        await c.query(
          `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"expiresAt","updatedAt") VALUES ($1,$2,$3,$4,$5::"PermissionEffect",$6,$7,now())`,
          [
            `${id(f.key)}_o${index}`,
            org,
            id(f.key),
            capability,
            effect,
            reason ?? 'fixture',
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

  it('gives the converted grant to exactly the old legacy owners who are not owners by the rule, and a second run changes nothing', async () => {
    await c.query(SQL);
    const first = await grants();
    await c.query(SQL);
    const second = await grants();
    expect(second).toEqual(first);

    const created = first
      .filter((row) => row.reason === REASON && row.id !== `${id('noRoleAlreadyConverted')}_o0`)
      .map((row) => row.userId as string);
    expect(created.sort()).toEqual(
      FIXTURES.filter((f) => f.converted)
        .map((f) => id(f.key))
        .sort()
    );
    // The same marker the owner review, "Keep access" and the demotion cleanup read.
    for (const row of first.filter((r) => created.includes(r.userId as string)))
      expect(row).toMatchObject({
        effect: 'ALLOW',
        reason: REASON,
        expiresAt: null,
        createdById: null,
      });
  });

  it('never overwrites a decision, grants ownership, or touches anyone else', async () => {
    const all = await grants();
    expect(all.find((r) => r.userId === id('noRoleDenyGrant'))).toMatchObject({
      effect: 'DENY',
      reason: 'fixture',
    });
    expect(all.find((r) => r.userId === id('noRoleExpiredRow'))).toMatchObject({
      effect: 'ALLOW',
      reason: 'fixture',
    });
    // The earlier conversion's row stays the only row for that person.
    expect(all.filter((r) => r.userId === id('noRoleAlreadyConverted'))).toHaveLength(1);
    for (const key of [
      'trueOwner',
      'noRoleWildcardAdmin',
      'plainAdmin',
      'noRoleDenyStar',
      'noRoleOnLeave',
      'noRoleInactive',
      'noRoleEmployee',
      'restaurantNoRoleAdmin',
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

  it('writes no audit rows and deletes nothing', () => {
    expect(SQL).not.toMatch(/DELETE\s+FROM/i);
    expect(SQL).not.toMatch(/audit_logs/i);
  });
});
