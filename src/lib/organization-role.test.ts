import { describe, expect, it, vi } from 'vitest';
import { replaceRolePermissions } from './organization-role';

function dbMock() {
  const organizationRolePermission = {
    createMany: vi.fn(async () => ({ count: 0 })),
    updateMany: vi.fn(async () => ({ count: 0 })),
    deleteMany: vi.fn(async () => ({ count: 0 })),
  };
  return { db: { organizationRolePermission } as never, organizationRolePermission };
}

describe('OW2: replaceRolePermissions and the all-branches ability', () => {
  it('refuses to add it to a role and writes nothing', async () => {
    const { db, organizationRolePermission } = dbMock();
    await expect(
      replaceRolePermissions(
        db,
        'org',
        'role',
        [],
        [
          { capability: 'pharmacy:counter', effect: 'ALLOW' },
          { capability: 'pharmacy:all-branches', effect: 'ALLOW' },
        ]
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(organizationRolePermission.createMany).not.toHaveBeenCalled();
  });
  it('allows a DENY on it, and leaves a role that already carries it alone', async () => {
    const { db } = dbMock();
    await expect(
      replaceRolePermissions(
        db,
        'org',
        'role',
        [],
        [{ capability: 'pharmacy:all-branches', effect: 'DENY' }]
      )
    ).resolves.toBeUndefined();
    await expect(
      replaceRolePermissions(
        db,
        'org',
        'role',
        [{ capability: 'pharmacy:all-branches', effect: 'ALLOW' }],
        [{ capability: 'pharmacy:all-branches', effect: 'ALLOW' }]
      )
    ).resolves.toBeUndefined();
  });
});
