// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { db } from '@/lib/db';
import { withTenantDb } from '@/lib/tenancy/scoped-db';

import { lintWhatsAppMessage } from './compliance-linter';
import { recordWhatsAppComplianceBlock } from './compliance-log';

const url = process.env.TEST_DATABASE_URL;
const describeDatabase = url ? describe : describe.skip;

describeDatabase('WhatsApp compliance audit persistence under PostgreSQL RLS', () => {
  const organizationId = `compliance_test_${randomUUID()}`;
  const otherOrganizationId = `compliance_test_${randomUUID()}`;
  const result = lintWhatsAppMessage({
    purpose: 'UTILITY',
    variables: ['synthetic private text Testformin'],
    catalogNames: ['Testformin'],
  });

  beforeAll(async () => {
    vi.stubEnv('DATABASE_URL', url);
    const roles = await db.$queryRaw<Array<{ rolsuper: boolean; rolbypassrls: boolean }>>`
      SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user
    `;
    expect(roles).toEqual([{ rolsuper: false, rolbypassrls: false }]);
  });

  afterAll(async () => {
    await db.$disconnect();
    vi.unstubAllEnvs();
  });

  it('persists branch attribution without raw text, and hides both rows from a different business', async () => {
    expect(result.outcome).toBe('BLOCK');
    // Branch is attribution metadata, not a separate RLS scope on audit_logs.
    const branches = ['synthetic-branch-a', 'synthetic-branch-b'];
    const ids = await withTenantDb(organizationId, async (tx) => {
      const ids = [];
      for (const branchId of branches) {
        const row = await recordWhatsAppComplianceBlock(tx, {
          organizationId,
          branchId,
          subject: 'KHATA_REMINDER',
          subjectId: 'synthetic-account',
          result,
        });
        ids.push(row.id);
      }
      return ids;
    });
    await withTenantDb(organizationId, async (tx) => {
      for (const [index, id] of ids.entries()) {
        expect(await tx.auditLog.findUnique({ where: { id } })).toMatchObject({
          organizationId,
          actorId: null,
          source: 'SYSTEM',
          action: 'pharmacy.whatsappCompliance.blocked',
          targetType: 'KHATA_REMINDER',
          targetId: 'synthetic-account',
          outcome: 'FAILURE',
          errorCode: 'WHATSAPP_COMPLIANCE_BLOCKED',
          metadata: {
            branchId: branches[index],
            linterVersion: result.linterVersion,
            outcome: 'BLOCK',
            reasons: [
              {
                code: 'CATALOG_MEDICINE_NAME',
                outcome: 'BLOCK',
                source: 'VARIABLE',
                index: 0,
                term: 'testformin',
                match: 'EXACT',
              },
            ],
          },
          input: null,
          changes: null,
          description: null,
        });
      }
    });
    await withTenantDb(otherOrganizationId, async (tx) => {
      expect(await tx.auditLog.findMany({ where: { id: { in: ids } } })).toEqual([]);
    });
  });

  it('refuses a write scoped to the wrong business and leaves no audit row', async () => {
    const subjectId = `synthetic-account-${randomUUID()}`;
    await expect(
      withTenantDb(otherOrganizationId, (tx) =>
        recordWhatsAppComplianceBlock(tx, {
          organizationId,
          subject: 'KHATA_REMINDER',
          subjectId,
          result,
        })
      )
    ).rejects.toThrow(/row.level security/i);
    await withTenantDb(organizationId, async (tx) => {
      expect(await tx.auditLog.findMany({ where: { targetId: subjectId } })).toEqual([]);
    });
  });
});
