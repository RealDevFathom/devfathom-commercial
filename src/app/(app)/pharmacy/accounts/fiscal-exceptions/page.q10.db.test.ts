/** Use a disposable, migrated PostgreSQL 16 database with restricted owner and runtime URLs. */
import { randomUUID } from 'node:crypto';
import { cleanup, render, screen } from '@testing-library/react';
import { Client } from 'pg';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import { assertDisposableRlsDatabase } from '../../../../../../tests/disposable-rls-database';

const runtime = process.env.TEST_DATABASE_URL;
const owner = process.env.OWNER_DATABASE_URL;
const suite = runtime && owner ? describe : describe.skip;
const organizationId = `q10_${randomUUID()}`;
const main = `${organizationId}_main`;
const inactive = `${organizationId}_inactive`;

vi.mock('@/lib/abac', () => ({
  can: async () => true, // Exercise branch admission under a synthetic, otherwise admitted owner.
  subjectFromSession: (user: unknown) => user,
}));
vi.mock('@/server/audit', () => ({ recordTrpcAudit: vi.fn() }));
vi.mock('@/server/trpc', () => ({
  async createTRPCContext() {
    const { createTenantDb } = await import('@/lib/tenancy/scoped-db');
    return {
      session: { user: { id: 'owner-q10', organizationId, role: 'ADMIN', status: 'ACTIVE' } },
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
      VALUES (${organizationId}, ${organizationId}, 'Q10 Pharmacy', 'Q10 Pharmacy', 'PHARMACY',
        'ACTIVE', 'SHARED', 'Asia/Karachi', now(), now())
    `
    );
    await withTenantDb(organizationId, async (db) => {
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
            createdByActorId: 'owner-q10',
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
});
