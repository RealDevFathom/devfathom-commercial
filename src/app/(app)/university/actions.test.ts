// @vitest-environment node
import { universityTestDatabase } from '../../../../tests/helpers/university-database';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { visibleNavigation } from '@/components/layout/sidebar';
import type { EntitlementView } from '@/lib/module-catalog';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { universityStaffContext } from '@/lib/university/access';
import { universityOffices } from '@/lib/university/offices';
import { performOfficeAction } from './actions';

const mocks = vi.hoisted(() => ({
  tenant: vi.fn(),
  actor: vi.fn(),
  entitlements: vi.fn(),
  recordAudit: vi.fn(),
}));
vi.mock('@/lib/tenancy/scoped-db', async (original) => ({
  ...(await original<object>()),
  withTenantDb: mocks.tenant,
}));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: mocks.actor }));
vi.mock('@/lib/entitlements', async (original) => ({
  ...(await original<object>()),
  resolveCurrentOrganizationEntitlements: mocks.entitlements,
}));
vi.mock('@/server/audit', async (original) => ({
  ...(await original<object>()),
  recordAudit: mocks.recordAudit,
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const pg = universityTestDatabase();
const grants = {
  enabledModules: [
    'university-core',
    'university-academics',
    'university-services',
    'university-finance',
  ],
  vertical: 'UNIVERSITY',
} as EntitlementView;
beforeAll(async () => {
  await pg.exec(`
    CREATE TABLE members (org text, id text, role text, key text);
    CREATE TABLE university_staff_scopes (organization_id text,user_id text,level text);
    INSERT INTO members VALUES ('uni','admin','ADMIN','university-admin'),('uni','finance','EMPLOYEE','university-bursar'),('uni','campus','EMPLOYEE','university-bursar');
    INSERT INTO university_staff_scopes VALUES ('uni','finance','INSTITUTION'),('uni','campus','CAMPUS');
    CREATE TABLE refusal_audit (org text, actor text, action text, outcome text);
    CREATE ROLE office_staff_test NOSUPERUSER NOBYPASSRLS;
    GRANT SELECT ON members, university_staff_scopes TO office_staff_test;
    GRANT INSERT,SELECT ON refusal_audit TO office_staff_test;
    SET ROLE office_staff_test;
  `);
});
afterAll(() => pg.close());
beforeEach(() => {
  vi.clearAllMocks();
  mocks.entitlements.mockResolvedValue(grants);
  mocks.tenant.mockImplementation((_org, run) =>
    pg.transaction(async (tx) => {
      const db = {
        auditLog: {
          create: ({
            data,
          }: {
            data: { organizationId: string; actorId: string; action: string; outcome: string };
          }) =>
            tx.query('INSERT INTO refusal_audit VALUES($1,$2,$3,$4)', [
              data.organizationId,
              data.actorId,
              data.action,
              data.outcome,
            ]),
        },
        user: {
          findFirst: async ({ where }: { where: { id: string; organizationId: string } }) => {
            const [member] = (
              await tx.query<{ role: string; key: string }>(
                'SELECT role,key FROM members WHERE org=$1 AND id=$2',
                [where.organizationId, where.id]
              )
            ).rows;
            return (
              member && {
                role: member.role,
                permissionOverrides: [],
                organizationRole: {
                  organizationId: where.organizationId,
                  key: member.key,
                  isSystem: true,
                  permissions: [{ capability: '*', effect: 'ALLOW' }],
                },
              }
            );
          },
        },
        $queryRaw: async (parts: TemplateStringsArray, ...values: unknown[]) =>
          (
            await tx.query(
              parts.reduce((s, p, i) => s + (i ? '$' + i : '') + p, ''),
              values
            )
          ).rows,
      } as unknown as ScopedDb;
      return run(db);
    })
  );
});
describe('university staff boundaries', () => {
  it.each(['PHARMACY', 'RESTAURANT'] as const)(
    'refuses a %s member holding university-core',
    async (vertical) => {
      await expect(
        mocks.tenant('uni', (db: ScopedDb) =>
          universityStaffContext(db, 'uni', 'admin', { ...grants, vertical })
        )
      ).rejects.toThrow('access');
    }
  );
  it('hides the university link from a pharmacy holding university-core', () => {
    expect(visibleNavigation(grants, 'ADMIN').some((i) => i.href === '/university')).toBe(true);
    expect(
      visibleNavigation({ ...grants, vertical: 'PHARMACY' }, 'ADMIN').some(
        (i) => i.href === '/university'
      )
    ).toBe(false);
  });
  it.each([
    ['finance', 'academics', 'submit-grade', 'access'],
    ['campus', 'services', 'payroll-export', 'access'],
    ['admin', 'retention', 'purge', 'Confirm'],
    ['admin', 'finance', 'statement', 'Preview this statement'],
    ['admin', 'academics', 'withdraw-program', 'Confirm'],
  ])(
    'refuses %s posting %s/%s before running or recording success',
    async (user, office, key, message) => {
      mocks.actor.mockResolvedValue({
        organization: { id: 'uni' },
        session: { user: { id: user } },
      });
      const action = universityOffices.get(office)!.actions.find((a) => a.key === key)!;
      const run = vi.spyOn(action, 'run').mockResolvedValue({});
      const form = new FormData();
      for (const field of action.fields) form.set(field.name, field.options?.[0] ?? '1');
      try {
        const result = await performOfficeAction(office, key, { ok: true, message: '' }, form);
        expect(result).toMatchObject({ ok: false, message: expect.stringContaining(message) });
        expect(run).not.toHaveBeenCalled();
        expect(mocks.recordAudit).not.toHaveBeenCalled();
        expect(
          (
            await pg.query('SELECT org, actor, outcome FROM refusal_audit WHERE action=$1', [
              `university.${office}.${key}`,
            ])
          ).rows
        ).toEqual([{ org: 'uni', actor: user, outcome: 'FAILURE' }]);
      } finally {
        run.mockRestore();
      }
    }
  );
});
