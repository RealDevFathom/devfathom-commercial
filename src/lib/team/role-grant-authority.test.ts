import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  can: vi.fn<(...args: unknown[]) => Promise<boolean>>(),
  owner: false,
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/abac', async () => {
  const actual = await vi.importActual<typeof import('@/lib/abac')>('@/lib/abac');
  return { ...actual, can: mocks.can };
});
vi.mock('@/lib/team/pharmacy-access-guard', () => ({
  loadAccessParty: vi.fn(async () => ({})),
  isAccessOwner: vi.fn(async () => mocks.owner),
}));

import { assertHoldsCapabilities, expandGrantedActions } from './role-grant-authority';

const user = {
  id: 'u1',
  organizationId: 'org_a',
  role: 'ADMIN',
  department: 'LEADERSHIP',
  status: 'ACTIVE',
} as never;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.owner = false;
  // The actor holds finance:read and nothing else.
  mocks.can.mockImplementation(async (_s, action) => action === 'finance:read');
});

describe('assertHoldsCapabilities with wildcard grants', () => {
  it('expands `*` and `ns:*` to the actions they match', () => {
    expect(expandGrantedActions(['*']).length).toBeGreaterThan(10);
    const finance = expandGrantedActions(['finance:*']);
    expect(finance).toContain('finance:read');
    expect(finance.every((a) => a.startsWith('finance:'))).toBe(true);
    expect(expandGrantedActions(['nope:*'])).toEqual([]);
  });

  it.each(['*', 'finance:*'])(
    'refuses %s for a non-owner who lacks some matched action',
    async (grant) => {
      await expect(assertHoldsCapabilities(user, {} as never, [grant])).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    }
  );

  it.each(['*', 'finance:*'])('accepts %s for the owner', async (grant) => {
    mocks.owner = true;
    await expect(assertHoldsCapabilities(user, {} as never, [grant])).resolves.toBeUndefined();
    expect(mocks.can).not.toHaveBeenCalled();
  });

  it('accepts a wildcard the actor fully holds', async () => {
    mocks.can.mockImplementation(async () => true);
    await expect(
      assertHoldsCapabilities(user, {} as never, ['finance:*'])
    ).resolves.toBeUndefined();
  });
});

describe('OW2: the all-branches ability is never put on a role', () => {
  it.each([true, false])('refuses it for any editor, owner or not (owner: %s)', async (owner) => {
    mocks.owner = owner;
    await expect(
      assertHoldsCapabilities(user, {} as never, ['pharmacy:all-branches'])
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: expect.stringContaining('never to a role'),
    });
  });
  it('refuses it among other capabilities, and does not affect a wildcard', async () => {
    mocks.owner = true;
    await expect(
      assertHoldsCapabilities(user, {} as never, ['finance:read', 'pharmacy:all-branches'])
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(assertHoldsCapabilities(user, {} as never, ['*'])).resolves.toBeUndefined();
  });
});
