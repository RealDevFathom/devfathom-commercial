// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { describe, it, expect, vi, afterAll } from 'vitest';
import { assertDisposableRlsDatabase } from '../../../tests/disposable-rls-database';
import { recordSource } from './record-fields';
import { universityOffices } from './offices';
import { findRecordOptions } from './record-options';
const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)('University record selection on PostgreSQL', () => {
  afterAll(() => vi.unstubAllEnvs());
  it('resolves the declared form pickers and searches only the current university', async () => {
    assertDisposableRlsDatabase(url!);
    vi.stubEnv('DATABASE_URL', url!);
    const { withPlatformDb, withOrganizationDefaults } = await import('@/lib/tenancy/scoped-db');
    const rollback = new Error('Roll back synthetic picker records');
    await expect(
      withPlatformDb(async (tx) => {
        const [role] = await tx.$queryRaw<
          { bypass: boolean }[]
        >`SELECT rolsuper OR rolbypassrls AS bypass FROM pg_roles WHERE rolname=current_user`;
        expect(role.bypass).toBe(false);
        const orgs = [randomUUID(), randomUUID()];
        for (const id of orgs) {
          await tx.organization.create({
            data: {
              id,
              slug: id,
              legalName: id,
              displayName: 'Example University',
              vertical: 'UNIVERSITY',
              deploymentMode: 'SHARED',
              status: 'ACTIVE',
            },
          });
          await withOrganizationDefaults(
            tx,
            id,
            (db) =>
              db.$executeRaw`INSERT INTO university_campuses(organization_id,id,name,recognition_ref) VALUES(${id},${id},'Shared campus name','Fixture')`
          );
        }
        await withOrganizationDefaults(tx, orgs[0], async (db) => {
          const ctx = {
            db,
            organizationId: orgs[0],
            userId: 'registrar',
            roleKey: 'university-registrar',
            admin: false,
          };
          const sources = new Set<string>();
          for (const [office, definition] of universityOffices)
            for (const action of definition.actions)
              for (const f of action.fields) {
                const source = recordSource(office, action.key, f.name, 'PERSON');
                if (/\bID\b/.test(f.label))
                  expect(source, office + '/' + action.key + '/' + f.name).toBeTruthy();
                if (source) sources.add(source);
              }
          for (const source of [...sources, 'candidate', 'document'])
            await findRecordOptions(ctx, source, 'Shared');
          expect(await findRecordOptions(ctx, 'campus', 'Shared')).toEqual([
            { value: orgs[0], label: 'Shared campus name' },
          ]);
        });
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });
});
