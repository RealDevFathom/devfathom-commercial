/** Use a disposable, migrated PostgreSQL 16 database with restricted owner and runtime URLs. */
import { randomUUID } from 'node:crypto';
import { cleanup, render, screen } from '@testing-library/react';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import { assertDisposableRlsDatabase } from '../../../../../../tests/disposable-rls-database';

const runtime = process.env.TEST_DATABASE_URL;
const owner = process.env.OWNER_DATABASE_URL;
const suite = runtime && owner ? describe : describe.skip;
const organizationId = `q10_${randomUUID()}`;
const main = `${organizationId}_main`;
const inactive = `${organizationId}_inactive`;
const otherOrganizationId = `${organizationId}_other`;
const otherBranch = `${otherOrganizationId}_branch`;
const admin = { id: `${organizationId}_owner`, role: 'ADMIN' } as const;
const employee = { id: `${organizationId}_employee`, role: 'EMPLOYEE' } as const;
let actor: typeof admin | typeof employee = admin;

vi.mock('@/lib/abac', () => ({
  can: async () => true, // Exercise branch admission under a synthetic, otherwise admitted owner.
  subjectFromSession: (user: unknown) => user,
}));
vi.mock('@/server/trpc', () => ({
  async createTRPCContext() {
    const { createTenantDb } = await import('@/lib/tenancy/scoped-db');
    return {
      session: { user: { ...actor, organizationId, status: 'ACTIVE' } },
      organization: {
        id: organizationId,
        status: 'ACTIVE',
        vertical: 'PHARMACY',
        timezone: 'Asia/Karachi',
      },
      entitlements: { organizationId, enabledModules: ['pharmacy-reports'] },
      requestMeta: { ip: null },
      db: createTenantDb(organizationId),
    };
  },
}));

afterEach(cleanup);

suite('fiscal evidence with real PostgreSQL branch and date predicates', () => {
  const originalDatabaseUrl = process.env.DATABASE_URL;

  afterAll(() => {
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  });

  afterEach(async () => {
    actor = admin;
    const { flushAuditWritesForTest } = await import('@/server/audit');
    await flushAuditWritesForTest();
  });

  beforeAll(async () => {
    assertDisposableRlsDatabase(runtime!);
    assertDisposableRlsDatabase(owner!);
    process.env.DATABASE_URL = runtime;
    const client = new Client({ connectionString: owner });
    await client.connect();
    try {
      const attrs = await client.query(
        `SELECT current_setting('server_version_num')::int / 10000 AS major, rolsuper, rolbypassrls
         FROM pg_roles WHERE rolname = current_user`
      );
      expect(attrs.rows).toEqual([{ major: 16, rolsuper: false, rolbypassrls: false }]);
    } finally {
      await client.end();
    }
    const { withPlatformDb, withTenantDb } = await import('@/lib/tenancy/scoped-db');
    await assertRlsEnforcingRole(withPlatformDb);
    await withPlatformDb(
      (db) => db.$executeRaw`
      INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status,
        "deploymentMode", timezone, "createdAt", "updatedAt")
      VALUES
        (${organizationId}, ${organizationId}, 'Q10 Pharmacy', 'Q10 Pharmacy', 'PHARMACY',
          'ACTIVE', 'SHARED', 'Asia/Karachi', now(), now()),
        (${otherOrganizationId}, ${otherOrganizationId}, 'Q10 Other Pharmacy',
          'Q10 Other Pharmacy', 'PHARMACY', 'ACTIVE', 'SHARED', 'Asia/Karachi', now(), now())
    `
    );
    await withTenantDb(otherOrganizationId, (db) =>
      db.pharmacyBranch.create({
        data: {
          id: otherBranch,
          organizationId: otherOrganizationId,
          code: 'OTHER',
          name: 'Other dispensary',
          active: true,
          addressLine: '2 Test Road',
          city: 'Karachi',
          provinceCode: 'SD',
        },
      })
    );
    await withTenantDb(organizationId, async (db) => {
      await db.organizationDepartment.create({
        data: { organizationId, key: 'LEADERSHIP', name: 'Leadership' },
      });
      for (const member of [admin, employee]) {
        await db.user.create({
          data: {
            ...member,
            organizationId,
            name: 'Synthetic fiscal actor',
            email: `${member.id}@example.invalid`,
            department: 'LEADERSHIP',
            title: 'Synthetic fiscal actor',
          },
        });
      }
      for (const [id, code, name, active] of [
        [main, 'MAIN', 'Main dispensary', true],
        [inactive, 'OLD', 'Old dispensary', false],
      ] as const) {
        await db.pharmacyBranch.create({
          data: {
            id,
            organizationId,
            code,
            name,
            active,
            addressLine: '1 Test Road',
            city: 'Karachi',
            provinceCode: 'SD',
          },
        });
      }
      // OW4: the register offers and reads only the branches the person reaches; a role ADMIN
      // works at the active branch they are assigned to.
      await db.pharmacyBranchAssignment.create({
        data: { organizationId, branchId: main, userId: admin.id },
      });
      for (const [localReference, createdAt] of [
        ['Q10-LATE-DOCUMENT', new Date('2026-11-30T18:30:00Z')],
        ['Q10-NEXT-DAY', new Date('2026-11-30T19:00:00Z')],
      ] as const) {
        await db.pharmacyFiscalDocument.create({
          data: {
            organizationId,
            branchId: main,
            localReference,
            createdAt,
            kind: 'INVOICE',
            integratorMode: 'SANDBOX',
            payload: {},
            payloadHash: 'synthetic',
            maxAttempts: 3,
            retentionUntil: new Date('2033-01-01T00:00:00Z'),
            createdByActorId: admin.id,
          },
        });
      }
    });
  }, 30_000);

  const window = { from: '2026-11-01', to: '2026-11-30' };
  it('accepts the active branch and counts its selected last day without the next midnight', async () => {
    const { default: Page } = await import('./page');
    render(await Page({ searchParams: Promise.resolve({ ...window, branchId: main }) }));
    expect(screen.getByRole('rowheader', { name: /Q10-LATE-DOCUMENT/ })).toBeVisible();
    expect(screen.queryByText('Q10-NEXT-DAY')).not.toBeInTheDocument();
    const exportLink = screen.getByRole('link', { name: 'Download page CSV' });
    expect(exportLink).toBeVisible();
    const csvUrl = new URL(exportLink.getAttribute('href')!, 'http://localhost');
    expect(csvUrl.searchParams.get('to')).toBe('2026-12-01');
    const { GET } = await import('./csv/route');
    const csv = await GET(new Request(csvUrl));
    expect(csv.status).toBe(200);
    const contents = await csv.text();
    expect(contents).toContain('Q10-LATE-DOCUMENT');
    expect(contents).not.toContain('Q10-NEXT-DAY');
  });

  it('refuses an inactive branch and does not offer its name or any evidence', async () => {
    const { default: Page } = await import('./page');
    render(await Page({ searchParams: Promise.resolve({ ...window, branchId: inactive }) }));
    expect(screen.getByRole('alert')).toHaveTextContent('Choose one of your branches');
    const form = screen.getByRole('combobox', { name: 'Branch' }).closest('form')!;
    const select = form.elements.namedItem('branchId') as HTMLSelectElement;
    expect([...select.options].map((option) => option.text)).toEqual([
      'Choose a branch',
      'Main dispensary',
    ]);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Download page CSV' })).not.toBeInTheDocument();
  });
  it('refuses a distinct organization branch and offers only the active local branch', async () => {
    const { default: Page } = await import('./page');
    render(await Page({ searchParams: Promise.resolve({ ...window, branchId: otherBranch }) }));
    expect(screen.getByRole('alert')).toHaveTextContent('Choose one of your branches');
    const form = screen.getByRole('combobox', { name: 'Branch' }).closest('form')!;
    const select = form.elements.namedItem('branchId') as HTMLSelectElement;
    expect([...select.options].map(({ value, text }) => [value, text])).toEqual([
      ['', 'Choose a branch'],
      [main, 'Main dispensary'],
    ]);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Download page CSV' })).not.toBeInTheDocument();
  });

  it('persists one sanitized refusal audit for a denied visit without a branchId', async () => {
    actor = employee;
    const { default: Page } = await import('./page');
    const { flushAuditWritesForTest } = await import('@/server/audit');
    const { withTenantDb } = await import('@/lib/tenancy/scoped-db');
    render(await Page({ searchParams: Promise.resolve(window) }));
    await flushAuditWritesForTest();

    expect(screen.getByRole('alert')).toHaveTextContent('Access denied');
    const form = screen.getByRole('combobox', { name: 'Branch' }).closest('form')!;
    const select = form.elements.namedItem('branchId') as HTMLSelectElement;
    expect([...select.options].map((option) => option.text)).toEqual(['Choose a branch']);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Download page CSV' })).not.toBeInTheDocument();

    const audits = await withTenantDb(organizationId, (db) =>
      db.auditLog.findMany({ where: { organizationId, actorId: employee.id } })
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: 'pharmacyAccounts.fiscalExceptions',
      category: 'PHARMACY_ACCOUNTS',
      operation: 'READ',
      outcome: 'FAILURE',
      source: 'TRPC',
      errorCode: 'FORBIDDEN',
      errorMessage: 'Fiscal evidence is unavailable.',
      input: '[skipped]',
      changes: null,
      result: null,
      metadata: {},
      targetId: null,
      targetLabel: null,
      targetType: null,
    });
    expect(Object.keys(audits[0]!.metadata as Record<string, unknown>)).toEqual([]);
    expect(JSON.stringify(audits)).not.toContain(window.from);
    expect(JSON.stringify(audits)).not.toContain(otherBranch);
  });
});
