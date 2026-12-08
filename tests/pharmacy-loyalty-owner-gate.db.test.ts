// @vitest-environment node
/**
 * OW6: the loyalty router's owner gates, on real tables, as the restricted runtime role with
 * forced row-level security.
 *
 * - `setMembership` with `active: false` is the organisation-wide deactivation: the owner's alone
 *   (`isOrganisationOwner`: branch reach reason `owner` = all-capability access AND role ADMIN,
 *   plus `admin:access`). A holder of the all-branches grant is NOT the owner for it.
 * - `history` lets "owner-level" authority (`isOwner`: reaches every branch AND holds
 *   `admin:access`) read any branch; everyone else needs the drawer-manager gate at a branch
 *   they reach. This path counts a grant the administrator conversion wrote and the owner has
 *   not kept yet (SWITCHED_PATH_REACH), as the code does today.
 *
 * Refusals are the gate's own FORBIDDEN. "Allowed" is a gate that passed: the next thing the
 * router does is look the customer up, and the fixture has none, so it answers that the customer
 * is unavailable (NOT_FOUND on history, "Customer unavailable" on the membership write); nothing
 * is written either way.
 * Skipped (never silently passed) without the database URLs.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { assertDisposableRlsDatabase } from './disposable-rls-database';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/entitlements', () => ({
  hasModule: vi.fn(() => true),
  resolveOrganizationEntitlements: vi.fn(),
}));
vi.mock('@/server/audit', () => ({
  annotateAudit: vi.fn(),
  ipFromHeaders: vi.fn(() => null),
  isAuditExcludedPath: vi.fn(() => true),
  recordTrpcAudit: vi.fn(),
}));

const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL ?? '';
const runtimeUrl = process.env.TEST_DATABASE_URL ?? '';
if (runtimeUrl) process.env.DATABASE_URL = runtimeUrl;

const prefix = `lo_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
const org = `${prefix}_org`;
const id = (key: string) => `${prefix}_${key}`;
const br = (key: string) => `${org}_${key}`;
const ALL_BRANCHES = 'pharmacy:all-branches';
const CONVERSION_REASON_PREFIX = 'Converted from administrator branch exception';

type Person = {
  key: string;
  role: 'ADMIN' | 'EMPLOYEE';
  roleKey?: string;
  overrides?: { capability: string; kind?: 'kept' | 'converted' }[];
  assigned?: string[];
};
const PEOPLE: Person[] = [
  { key: 'owner', role: 'ADMIN', roleKey: 'owner', assigned: ['br1'] },
  { key: 'employeeOnOwnerTemplate', role: 'EMPLOYEE', roleKey: 'owner', assigned: ['br1'] },
  { key: 'adminNoRole', role: 'ADMIN', assigned: ['br1'] },
  { key: 'adminPlain', role: 'ADMIN', roleKey: 'plain', assigned: ['br1'] },
  {
    key: 'keptHolderWithAdminAccess',
    role: 'ADMIN',
    roleKey: 'plain',
    overrides: [{ capability: ALL_BRANCHES, kind: 'kept' }, { capability: 'admin:access' }],
    assigned: ['br1'],
  },
  {
    key: 'convertedHolderWithAdminAccess',
    role: 'ADMIN',
    roleKey: 'plain',
    overrides: [{ capability: ALL_BRANCHES, kind: 'converted' }, { capability: 'admin:access' }],
    assigned: ['br1'],
  },
  {
    key: 'keptHolderNoAdminAccess',
    role: 'EMPLOYEE',
    roleKey: 'plain',
    overrides: [{ capability: ALL_BRANCHES, kind: 'kept' }],
    assigned: ['br1'],
  },
  { key: 'manager', role: 'EMPLOYEE', roleKey: 'manager', assigned: ['br1'] },
];
const ROLES: Record<string, [string, 'ALLOW' | 'DENY'][]> = {
  owner: [['*', 'ALLOW']],
  plain: [],
  manager: [['pharmacy:manage', 'ALLOW']],
};

const OWNER_REFUSAL = 'Only the owner may deactivate a member for the whole organisation.';
const GATE_PASSED = { code: 'NOT_FOUND', message: 'Branch or customer unavailable.' };

(ownerUrl && runtimeUrl ? describe : describe.skip)(
  'OW6 loyalty owner gates under the restricted PostgreSQL runtime role',
  () => {
    const c = new pg.Client({ connectionString: ownerUrl });

    async function api(who: string) {
      const { pharmacyLoyaltyRouter } = await import('@/app/(app)/pharmacy/loyalty/loyalty-router');
      const { createTenantDb } = await import('@/lib/tenancy/scoped-db');
      const person = PEOPLE.find((p) => p.key === who)!;
      return pharmacyLoyaltyRouter.createCaller({
        db: createTenantDb(org, id(who)),
        session: {
          expires: 'later',
          user: {
            id: id(who),
            organizationId: org,
            role: person.role,
            status: 'ACTIVE',
            department: 'Pharmacy',
          },
        },
        entitlements: { organizationId: org, modules: [], enabledModules: ['pharmacy-crm'] },
        organization: { id: org },
        support: null,
        requestMeta: { ip: null, userAgent: null },
        audit: { detail: {} },
      } as never);
    }
    const deactivate = async (who: string, branch = 'br1') =>
      (await api(who)).setMembership({
        branchId: br(branch),
        customerId: 'no-such-customer',
        active: false,
        reason: 'owner gate test',
      });
    const history = async (who: string, branch: string) =>
      (await api(who)).history({ branchId: br(branch), customerId: 'no-such-customer' });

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
      for (const key of ['br1', 'br2'])
        await c.query(
          `INSERT INTO pharmacy_branches (id,"organizationId",code,name,"addressLine",city,"provinceCode",active,"updatedAt") VALUES ($1,$2,$1,$1,'Synthetic','Lahore','PB',true,now())`,
          [br(key), org]
        );
      for (const p of PEOPLE) {
        await c.query(
          `INSERT INTO users (id,"organizationId","organizationRoleId",name,email,department,title,role,status,"updatedAt") VALUES ($1,$2,$3,$1,lower($1) || '@example.test','Pharmacy','Staff',$4::"Role",'ACTIVE',now())`,
          [id(p.key), org, p.roleKey ? `${org}_role_${p.roleKey}` : null, p.role]
        );
        for (const [index, o] of (p.overrides ?? []).entries())
          await c.query(
            `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"createdById","updatedAt") VALUES ($1,$2,$3,$4,'ALLOW'::"PermissionEffect",$5,$6,now())`,
            [
              `${id(p.key)}_o${index}`,
              org,
              id(p.key),
              o.capability,
              o.kind === 'converted' ? `${CONVERSION_REASON_PREFIX}: fixture` : 'fixture',
              // A kept grant records who kept it; a conversion grant has no creator.
              o.kind === 'converted' ? null : id('owner'),
            ]
          );
        for (const branch of p.assigned ?? [])
          await c.query(
            `INSERT INTO pharmacy_branch_assignments (id,"organizationId","branchId","userId",active,"updatedAt") VALUES ($1,$2,$3,$4,true,now())`,
            [`${id(p.key)}_${branch}`, org, br(branch), id(p.key)]
          );
      }
      await c.query("SELECT set_config('app.is_platform_admin','false',false)");
    }, 60_000);

    // Everything beforeAll inserts, children first. `pharmacy_branches` has no foreign key to
    // organizations, so deleting the organization alone leaves its branches behind.
    const WRITTEN_TABLES = [
      'pharmacy_branch_assignments',
      'user_permission_overrides',
      'users',
      'pharmacy_branches',
      'organization_role_permissions',
      'organization_roles',
      'organization_departments',
    ] as const;

    afterAll(async () => {
      try {
        await c.query("SELECT set_config('app.is_platform_admin','true',false)");
        for (const table of WRITTEN_TABLES)
          await c.query(`DELETE FROM ${table} WHERE "organizationId"=$1`, [org]);
        await c.query(`DELETE FROM organizations WHERE id=$1`, [org]);
        // Final check, by the organization id alone: no row of this run may remain in any table
        // that carries an organizationId column, nor the organization itself.
        const leftovers: string[] = [];
        const tables = await c.query<{ table_name: string }>(
          `SELECT c.table_name FROM information_schema.columns c
             JOIN information_schema.tables t
               ON t.table_schema = c.table_schema AND t.table_name = c.table_name
            WHERE c.table_schema = 'public' AND c.column_name = 'organizationId'
              AND t.table_type = 'BASE TABLE'`
        );
        const names = new Set([...tables.rows.map((r) => r.table_name), ...WRITTEN_TABLES]);
        for (const table of names) {
          const { rows } = await c.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM "${table}" WHERE "organizationId"=$1`,
            [org]
          );
          if (rows[0].n > 0) leftovers.push(`${table}=${rows[0].n}`);
        }
        const { rows } = await c.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM organizations WHERE id=$1`,
          [org]
        );
        if (rows[0].n > 0) leftovers.push(`organizations=${rows[0].n}`);
        console.info(
          `OW6 cleanup: ${leftovers.length === 0 ? 0 : leftovers.join(', ')} leftover rows for ${org}`
        );
        if (leftovers.length > 0)
          throw new Error(`Cleanup left rows for ${org}: ${leftovers.join(', ')}`);
      } finally {
        await c.end();
      }
    }, 60_000);

    it('runs as a role that cannot bypass row-level security', async () => {
      const { createTenantDb } = await import('@/lib/tenancy/scoped-db');
      const flags = await createTenantDb(org, id('owner')).$queryRawUnsafe<
        { rolsuper: boolean; rolbypassrls: boolean }[]
      >('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user');
      expect(flags).toEqual([{ rolsuper: false, rolbypassrls: false }]);
    });

    describe('organisation-wide deactivation (setMembership active:false): the owner alone', () => {
      it('lets the real owner (all-capability access and role ADMIN) through the gate', async () => {
        // The gate passed: the membership write itself then finds no such customer.
        await expect(deactivate('owner')).rejects.toThrow('Customer unavailable in this workspace');
      });

      it.each([
        ['an EMPLOYEE on the Owner role template', 'employeeOnOwnerTemplate'],
        ['an ADMIN with no role', 'adminNoRole'],
        ['an ADMIN on a plain role', 'adminPlain'],
        ['a holder of a kept all-branches grant with admin:access', 'keptHolderWithAdminAccess'],
        [
          'a holder of a not-yet-kept converted grant with admin:access',
          'convertedHolderWithAdminAccess',
        ],
        ['a holder of a kept all-branches grant without admin:access', 'keptHolderNoAdminAccess'],
        ['a branch manager of the branch', 'manager'],
      ])('refuses %s', async (_label, who) => {
        await expect(deactivate(who)).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: OWNER_REFUSAL,
        });
      });
    });

    describe('history (owner-level authority, or a manager at a branch they reach)', () => {
      it('lets the real owner read any branch', async () => {
        await expect(history('owner', 'br2')).rejects.toMatchObject(GATE_PASSED);
      });

      it.each([
        ['an EMPLOYEE on the Owner role template', 'employeeOnOwnerTemplate'],
        ['an ADMIN with no role', 'adminNoRole'],
        ['an ADMIN on a plain role', 'adminPlain'],
        ['a branch manager, at a branch they are not assigned to', 'manager'],
      ])('refuses %s at the other branch (br2)', async (_label, who) => {
        await expect(history(who, 'br2')).rejects.toMatchObject({ code: 'FORBIDDEN' });
      });

      it('lets a branch manager read the branch they are assigned to', async () => {
        await expect(history('manager', 'br1')).rejects.toMatchObject(GATE_PASSED);
      });

      // Follows the code: this path reads reach with SWITCHED_PATH_REACH, so a person with
      // `admin:access` who holds the all-branches grant (kept, or a conversion the owner has not
      // kept yet) is owner-level here and reads a branch they are not assigned to.
      it.each([
        ['a kept all-branches holder with admin:access', 'keptHolderWithAdminAccess'],
        ['a converted, not-yet-kept holder with admin:access', 'convertedHolderWithAdminAccess'],
      ])('lets %s read a branch they are not assigned to', async (_label, who) => {
        await expect(history(who, 'br2')).rejects.toMatchObject(GATE_PASSED);
      });

      it('refuses a kept all-branches holder without admin:access at a branch they are not assigned to', async () => {
        await expect(history('keptHolderNoAdminAccess', 'br2')).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
      });
    });
  }
);
