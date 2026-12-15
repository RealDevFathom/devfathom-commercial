import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  can: vi.fn(),
  resolveTenantActor: vi.fn(),
  createTRPCContext: vi.fn(),
}));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/abac', () => ({
  can: mocks.can,
  subjectFromSession: (user: unknown) => ({ user }),
}));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: mocks.resolveTenantActor }));
vi.mock('@/server/trpc', () => ({ createTRPCContext: mocks.createTRPCContext }));

import { pageCapabilityAllowed } from './page-capability';

const signedIn = () => {
  mocks.resolveTenantActor.mockResolvedValue({
    session: { user: { id: 'user_1' } },
    organization: { id: 'org_a' },
    support: null,
  });
  mocks.createTRPCContext.mockResolvedValue({
    session: { user: { id: 'user_1' } },
    db: {},
    requestMeta: { ip: '127.0.0.1' },
  });
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.can.mockResolvedValue(true);
});

describe('pageCapabilityAllowed', () => {
  it('refuses a procedure that is not in the enforced-gates catalogue, without resolving anyone', async () => {
    await expect(pageCapabilityAllowed('pharmacyInventory.noSuchProcedure')).resolves.toBe(false);
    expect(mocks.resolveTenantActor).not.toHaveBeenCalled();
  });

  it('refuses a person who is not signed in', async () => {
    mocks.resolveTenantActor.mockResolvedValue(null);
    await expect(pageCapabilityAllowed('pharmacyInventory.drapRecallQueue')).resolves.toBe(false);
    expect(mocks.can).not.toHaveBeenCalled();
  });

  it('refuses when the request context carries no signed-in user', async () => {
    signedIn();
    mocks.createTRPCContext.mockResolvedValue({ session: null });
    await expect(pageCapabilityAllowed('pharmacyInventory.drapRecallQueue')).resolves.toBe(false);
  });

  it('admits a person who holds the capability the procedure requires, checked as the procedure does', async () => {
    signedIn();
    await expect(pageCapabilityAllowed('pharmacyInventory.drapRecallQueue')).resolves.toBe(true);
    expect(mocks.can).toHaveBeenCalledWith(
      expect.anything(),
      'pharmacy:safety',
      undefined,
      expect.objectContaining({ source: 'TRPC', ip: '127.0.0.1' })
    );
  });

  it('refuses a person the capability check refuses', async () => {
    signedIn();
    mocks.can.mockResolvedValue(false);
    await expect(pageCapabilityAllowed('pharmacyInventory.drapRecallQueue')).resolves.toBe(false);
  });

  it('refuses when the lookup fails, never admitting by default', async () => {
    mocks.resolveTenantActor.mockRejectedValue(new Error('boom'));
    await expect(pageCapabilityAllowed('pharmacyInventory.drapRecallQueue')).resolves.toBe(false);
    signedIn();
    mocks.can.mockRejectedValue(new Error('boom'));
    await expect(pageCapabilityAllowed('pharmacyInventory.drapRecallQueue')).resolves.toBe(false);
  });
});
