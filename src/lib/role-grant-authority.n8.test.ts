import { describe, expect, it } from 'vitest';
import { canGrantRole } from './role-grant-authority';

const issuer = {
  role: 'ADMIN',
  status: 'ACTIVE',
  organizationRole: { key: 'owner', isSystem: true, permissions: [] },
  permissionOverrides: [],
  can: async () => true,
};

describe('canGrantRole', () => {
  it.each(['*', 'team:*', 'pharmacy:*'])('honors an applicable %s deny', async (capability) => {
    expect(
      await canGrantRole(
        { ...issuer, permissionOverrides: [{ capability, effect: 'DENY' }] },
        { role: 'HR', permissions: [{ capability: 'pharmacy:dispense', effect: 'ALLOW' }] }
      )
    ).toBe(false);
  });

  it('preserves the owners authority to delegate clinical duties subject to the pharmacy guard', async () => {
    expect(
      await canGrantRole(issuer, {
        role: 'EMPLOYEE',
        permissions: [{ capability: 'pharmacy:dispense', effect: 'ALLOW' }],
      })
    ).toBe(true);
  });

  it('requires a non-owner to hold the delegated grant', async () => {
    expect(
      await canGrantRole(
        {
          ...issuer,
          organizationRole: null,
          can: async (action) => action !== 'reports:financial',
        },
        { role: 'EMPLOYEE', permissions: [{ capability: 'reports:financial', effect: 'ALLOW' }] }
      )
    ).toBe(false);
  });
});
