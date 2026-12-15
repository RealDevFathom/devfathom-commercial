import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/tenancy/scoped-db', () => ({
  withTenantDb: vi.fn(),
  withPlatformDb: vi.fn(),
  createTenantDb: vi.fn(),
}));

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { recordTrpcAudit } from './audit';

/**
 * DEV-961: the request audit records a call's input even when it is refused before its
 * resolver runs (a rate limit, the set-up gate, input validation). A recovery code or an
 * authenticator code sits under a key (`code`) the general redaction does not cover, so the
 * approval-authenticator procedures that carry a secret never record their input at all.
 */
async function record(
  path: string,
  input: unknown,
  outcome: 'SUCCESS' | 'FAILURE' = 'FAILURE',
  error: unknown = Object.assign(
    new Error('Too many attempts. Wait a few minutes and try again.'),
    {
      code: 'TOO_MANY_REQUESTS',
    }
  )
) {
  const create = vi.fn(async () => ({ id: 'audit_1' }));
  const db = { auditLog: { create } } as unknown as ScopedDb;
  await recordTrpcAudit({
    ctx: {
      session: { user: { id: 'owner_1', organizationId: 'org_p', role: 'ADMIN', name: 'Owner' } },
      audit: { detail: {}, db },
    },
    path,
    type: 'mutation',
    input,
    outcome,
    error: outcome === 'FAILURE' ? error : undefined,
  });
  return (create.mock.calls[0] as unknown as [{ data: Record<string, unknown> }])[0].data;
}

describe('DEV-961 approval secrets never reach the request audit', () => {
  it.each([
    ['approvalAuthenticator.useRecoveryCode', { code: 'K7Q2-9WXM-4TPA' }, 'K7Q2-9WXM-4TPA'],
    ['approvalAuthenticator.setRequired', { required: false, code: '482913' }, '482913'],
    ['approvalAuthenticator.confirmEnrollment', { token: '615204' }, '615204'],
    ['approvalAuthenticator.regenerateRecoveryCodes', { code: '730518' }, '730518'],
  ])('records %s refused before its resolver without its input', async (path, input, secret) => {
    const data = await record(path, input);
    expect(data).toMatchObject({ action: path, outcome: 'FAILURE', input: '[skipped]' });
    expect(JSON.stringify(data)).not.toContain(secret);
  });

  it.each(['beginEnrollment', 'confirmEnrollment', 'disable'])(
    'omits all inputs from a refused sign-in two-factor %s request',
    async (operation) => {
      const path = `twoFactor.${operation}`;
      const input = { password: 'synthetic-password', token: '591482' };
      const row = await record(path, input);
      expect(row).toMatchObject({ action: path, input: '[skipped]', outcome: 'FAILURE' });
      for (const value of Object.values(input)) expect(JSON.stringify(row)).not.toContain(value);
    }
  );

  describe('approvalAuthenticator.regenerateRecoveryCodes', () => {
    const path = 'approvalAuthenticator.regenerateRecoveryCodes';
    const input = { currentPassword: 'synthetic-account-password', code: '730518' };
    const expectClean = (row: Record<string, unknown>) => {
      expect(row).toMatchObject({ action: path, input: '[skipped]' });
      for (const secret of [input.code, input.currentPassword])
        expect(JSON.stringify(row)).not.toContain(secret);
    };

    it('records a successful call without the code or the password', async () => {
      expectClean(await record(path, input, 'SUCCESS'));
    });

    it('records a refused call without the code or the password', async () => {
      const refused = Object.assign(new Error('That code was not accepted.'), {
        code: 'FORBIDDEN',
      });
      expectClean(await record(path, input, 'FAILURE', refused));
    });

    it('records a validation failure without the code or the password', async () => {
      const invalid = Object.assign(new Error('Invalid input'), { code: 'BAD_REQUEST' });
      expectClean(await record(path, { ...input, currentPassword: '' }, 'FAILURE', invalid));
    });
  });

  it('still records the input of other procedures, with the general redaction', async () => {
    const data = await record('pharmacyMarketing.createVoucher', { code: 'EID-SALE' });
    expect(data.input).toEqual({ code: 'EID-SALE' });
  });
});
