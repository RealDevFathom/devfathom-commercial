import { beforeEach, describe, expect, it, vi } from 'vitest';

import { can } from '@/lib/abac';
import type { TRPCContext } from '@/server/trpc';
import { readPharmacyAdviceAccess } from './advice-access';

vi.mock('@/lib/abac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/abac')>()),
  can: vi.fn(),
}));

const check = vi.mocked(can);
const none = { reorder: false, expiry: false };
const reorderOnly = { reorder: true, expiry: false };
const db = {} as TRPCContext['db'];

function context({
  role = 'ADMIN',
  enabledModules = ['pharmacy-reports'],
  ip = '192.0.2.10',
}: { role?: string; enabledModules?: string[]; ip?: string | null } = {}): TRPCContext {
  return {
    db,
    entitlements: {
      organizationId: 'synthetic-org',
      enabledModules,
      modules: [],
      limits: {},
      seatLimit: 1,
      activeSeats: 1,
    },
    session: {
      expires: '2030-01-01T00:00:00.000Z',
      user: {
        id: 'synthetic-user',
        name: 'Synthetic User',
        email: 'synthetic@example.test',
        organizationId: 'synthetic-org',
        organizationSlug: 'synthetic-org',
        organizationStatus: 'ACTIVE',
        role,
        department: 'Pharmacy',
        title: 'Synthetic staff',
        status: 'ACTIVE',
      },
    },
    organization: null,
    support: null,
    audit: { detail: {} },
    requestMeta: { ip, userAgent: null },
  };
}

describe('readPharmacyAdviceAccess', () => {
  beforeEach(() => check.mockReset());

  it.each([null, undefined, { ...context(), session: null }])(
    'hides both links without a signed-in user',
    async (ctx) => {
      await expect(readPharmacyAdviceAccess(ctx)).resolves.toEqual(none);
      expect(check).not.toHaveBeenCalled();
    }
  );

  it.each([{ enabledModules: [] }, { enabledModules: ['pharmacy-crm'] }])(
    'hides both links without Reports enabled (%j)',
    async ({ enabledModules }) => {
      await expect(readPharmacyAdviceAccess(context({ enabledModules }))).resolves.toEqual(none);
      expect(check).not.toHaveBeenCalled();
    }
  );

  it('offers both links to an owner with both permissions, using the request scope', async () => {
    check.mockResolvedValue(true);
    await expect(readPharmacyAdviceAccess(context())).resolves.toEqual({
      reorder: true,
      expiry: true,
    });
    const subject = {
      id: 'synthetic-user',
      role: 'ADMIN',
      department: 'Pharmacy',
      status: 'ACTIVE',
    };
    const env = { db, source: 'TRPC', ip: '192.0.2.10' };
    expect(check).toHaveBeenCalledTimes(2);
    expect(check).toHaveBeenNthCalledWith(1, subject, 'reports:operational', undefined, env);
    expect(check).toHaveBeenNthCalledWith(2, subject, 'reports:financial', undefined, env);
  });

  it('offers neither link if operational permission is denied, without checking finances', async () => {
    check.mockResolvedValueOnce(false);
    await expect(readPharmacyAdviceAccess(context())).resolves.toEqual(none);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('offers reorder advice to an owner denied financial reports', async () => {
    check.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(readPharmacyAdviceAccess(context())).resolves.toEqual(reorderOnly);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('offers only reorder advice to a non-owner and forwards a missing IP as null', async () => {
    check.mockResolvedValue(true);
    await expect(
      readPharmacyAdviceAccess(context({ role: 'EMPLOYEE', ip: null }))
    ).resolves.toEqual(reorderOnly);
    expect(check).toHaveBeenCalledExactlyOnceWith(
      { id: 'synthetic-user', role: 'EMPLOYEE', department: 'Pharmacy', status: 'ACTIVE' },
      'reports:operational',
      undefined,
      { db, source: 'TRPC', ip: null }
    );
  });

  it.each([1, 2])('hides both links when permission check %i rejects', async (failure) => {
    if (failure === 2) check.mockResolvedValueOnce(true);
    check.mockRejectedValueOnce(new Error('Synthetic permission lookup failure'));
    await expect(readPharmacyAdviceAccess(context())).resolves.toEqual(none);
    expect(check).toHaveBeenCalledTimes(failure);
  });
});
