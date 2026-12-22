import { expect, it, vi } from 'vitest';
import {
  readFiscalExceptionBranches,
  type FiscalExceptionContext,
} from './fiscal-exceptions.reader';

vi.mock('@/lib/abac', () => ({
  can: async () => true,
  subjectFromSession: (user: unknown) => user,
}));

it('refuses an unsupported configured fiscal mode before listing any branches', async () => {
  const findMany = vi.fn();
  const findConfiguration = vi.fn().mockResolvedValue({ integratorMode: 'UNSUPPORTED' });
  const organizationId = 'synthetic-fiscal-org';
  const ctx = {
    session: { user: { id: 'synthetic-admin', organizationId, role: 'ADMIN', status: 'ACTIVE' } },
    organization: { id: organizationId, status: 'ACTIVE', vertical: 'PHARMACY' },
    entitlements: { organizationId, enabledModules: ['pharmacy-reports'] },
    requestMeta: { ip: null },
    db: {
      organization: { findFirst: vi.fn().mockResolvedValue({ id: organizationId }) },
      pharmacyFiscalConfiguration: { findFirst: findConfiguration },
      pharmacyBranch: { findMany },
    },
  } as unknown as FiscalExceptionContext;

  await expect(readFiscalExceptionBranches(ctx)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(findConfiguration).toHaveBeenCalledWith({
    where: { organizationId },
    select: { integratorMode: true },
  });
  expect(findMany).not.toHaveBeenCalled();
});
