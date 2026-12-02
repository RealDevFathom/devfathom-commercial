import { describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { lintWhatsAppMessage, type WhatsAppLintResult } from './compliance-linter';
import { recordWhatsAppComplianceBlock, WHATSAPP_COMPLIANCE_BLOCK_ACTION } from './compliance-log';

const organizationId = 'synthetic-pharmacy';
const emptyReasons: WhatsAppLintResult = {
  linterVersion: 'synthetic-v1',
  outcome: 'BLOCK',
  reasons: [],
};

function fixture() {
  const row = { id: 'synthetic-audit-id' };
  const create = vi.fn().mockResolvedValue(row);
  const db = { auditLog: { create } } as unknown as ScopedDb;
  return { db, create, row };
}

describe('recordWhatsAppComplianceBlock', () => {
  it('writes one attributed audit row with only allowlisted linter evidence', async () => {
    const { db, create, row } = fixture();
    const result = lintWhatsAppMessage({
      purpose: 'UTILITY',
      template: 'synthetic-private-template',
      variables: ['synthetic-private-variable: Testformin'],
      catalogNames: ['Testformin'],
      intent: { category: 'MARKETING' },
    });
    expect(result.outcome).toBe('BLOCK');
    // An unexpected property on a lint reason must not persist with evidence.
    const reasons = result.reasons.map((reason) => ({ ...reason, raw: 'synthetic-extra-copy' }));
    await expect(
      recordWhatsAppComplianceBlock(db, {
        organizationId,
        branchId: 'branch-a',
        actorId: 'staff-user-a',
        subject: 'MARKETING_CAMPAIGN',
        subjectId: 'campaign-a',
        result: { ...result, reasons },
      })
    ).resolves.toBe(row);
    expect(WHATSAPP_COMPLIANCE_BLOCK_ACTION).toBe('pharmacy.whatsappCompliance.blocked');
    expect(create).toHaveBeenCalledExactlyOnceWith({
      data: {
        organizationId,
        actorId: 'staff-user-a',
        actorType: 'USER',
        source: 'TRPC',
        category: 'PHARMACY_MARKETING',
        operation: 'OTHER',
        action: 'pharmacy.whatsappCompliance.blocked',
        targetType: 'MARKETING_CAMPAIGN',
        targetId: 'campaign-a',
        outcome: 'FAILURE',
        errorCode: 'WHATSAPP_COMPLIANCE_BLOCKED',
        metadata: {
          branchId: 'branch-a',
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
            {
              code: 'INTENT_MISMATCH',
              outcome: 'WARN',
              source: 'INTENT',
              index: null,
              term: null,
              match: null,
            },
          ],
        },
      },
    });
  });

  it.each([
    { subject: 'MARKETING_TEMPLATE', optional: {} },
    { subject: 'KHATA_REMINDER', optional: { actorId: null, branchId: null, subjectId: null } },
  ] as const)(
    'records system attribution and null optional fields for $subject',
    async ({ subject, optional }) => {
      const { db, create } = fixture();
      await recordWhatsAppComplianceBlock(db, {
        organizationId,
        subject,
        result: emptyReasons,
        ...optional,
      });
      expect(create).toHaveBeenCalledExactlyOnceWith({
        data: expect.objectContaining({
          organizationId,
          actorId: null,
          actorType: 'SYSTEM',
          source: 'SYSTEM',
          targetType: subject,
          targetId: null,
          metadata: {
            branchId: null,
            linterVersion: 'synthetic-v1',
            outcome: 'BLOCK',
            reasons: [],
          },
        }),
      });
    }
  );

  it('propagates a persistence refusal for the caller to handle without retrying', async () => {
    const { db, create } = fixture();
    const failure = new Error('synthetic audit write refusal');
    create.mockRejectedValue(failure);
    await expect(
      recordWhatsAppComplianceBlock(db, {
        organizationId,
        subject: 'KHATA_REMINDER',
        result: emptyReasons,
      })
    ).rejects.toBe(failure);
    expect(create).toHaveBeenCalledTimes(1);
  });
});
