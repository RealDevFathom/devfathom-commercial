import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';

import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';

import { enqueueFiscalDocument } from './fiscal-store';

const url = process.env.TEST_DATABASE_URL;
const organizationId = `fiscal-test-${randomUUID()}`;
const actorId = 'synthetic-fiscal-actor';
let branchId: string;
let withTenantDb: (typeof import('@/lib/tenancy/scoped-db'))['withTenantDb'];

describe.skipIf(!url)('fiscal original linkage on PostgreSQL', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    const scoped = await import('@/lib/tenancy/scoped-db');
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    withTenantDb = scoped.withTenantDb;
    await scoped.withPlatformDb((db) =>
      db.organization.create({
        data: {
          id: organizationId,
          slug: organizationId,
          legalName: 'Synthetic fiscal linkage',
          displayName: 'Synthetic fiscal linkage',
          vertical: 'PHARMACY',
          status: 'ACTIVE',
          deploymentMode: 'SHARED',
        },
      })
    );
    branchId = await withTenantDb(organizationId, async (db) => {
      await db.pharmacyFiscalConfiguration.create({
        data: { organizationId, integratorMode: 'SANDBOX', updatedByActorId: actorId },
      });
      const branch = await db.pharmacyBranch.create({
        data: {
          organizationId,
          code: 'TEST',
          name: 'Synthetic branch',
          addressLine: '1 Test Way',
          city: 'Test City',
          provinceCode: 'PB',
        },
      });
      return branch.id;
    });
  });

  function document(localReference: string) {
    return {
      organizationId,
      branchId,
      localReference,
      actorId,
      kind: 'INVOICE' as const,
      payload: { lines: [], netMinor: 0 },
      payloadHash: 'synthetic-hash',
    };
  }

  it.each([
    ['empty', ''],
    ['whitespace', ' \t\u00a0 '],
  ])('stores an %s invoice original as absent', async (label, originalDocumentId) => {
    await withTenantDb(organizationId, async (db) => {
      const result = await enqueueFiscalDocument(db, {
        ...document(`SYN-${label}`),
        originalDocumentId,
      });

      if (!result.enabled) throw new Error('Expected a queued sandbox invoice');
      expect(
        await db.pharmacyFiscalDocument.findFirstOrThrow({ where: { id: result.documentId } })
      ).toMatchObject({ kind: 'INVOICE', originalDocumentId: null, status: 'QUEUED' });
    });
  });

  it('still refuses a credit note without an original invoice', async () => {
    await withTenantDb(organizationId, async (db) => {
      const note = { ...document('SYN-credit-note'), kind: 'CREDIT_NOTE' as const };

      await expect(
        enqueueFiscalDocument(db, { ...note, originalDocumentId: '  ' })
      ).rejects.toThrow('CREDIT_NOTE must link to its original fiscal invoice.');
      expect(
        await db.pharmacyFiscalDocument.count({ where: { localReference: note.localReference } })
      ).toBe(0);
    });
  });
});
